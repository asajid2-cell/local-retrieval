"""Structured live event stream for a Gateway session mirrored through muxd.

The terminal screen is a paint canvas, not a log: a full-screen TUI (Gateway / Claude Code) repaints in
place and the xterm screen model holds only the visible rows. Chat mode therefore cannot be built by
segmenting screen snapshots. The true ordered event stream already exists on this PC: the Gateway
session transcript JSONL under <config>/projects/<project>/<sessionId>.jsonl, updated live and holding
user, assistant (thinking / text / tool_use), tool_result, system and compaction records with stable
UUIDs.

This module resolves a registered local-tab (muxtee `tab-<pid hex>` or a child session) to the
transcript currently shown by its Gateway UI, and serves bounded pages of normalized events by byte
cursor:

  * no request ever supplies a filesystem path - the tab/session identity is resolved to a gateway
    session through the PC's own process tree and gateway state files, and the transcript path must
    live inside <config>/projects;
  * only complete JSONL lines are parsed (torn trailing bytes stay unread for the next poll);
  * initial tail, forward `after=<offset>` and backward `before=<offset>` pages are bounded in bytes and
    events, with offsets that page exactly like a cursor;
  * the stream key is root session + viewed leaf, and a leaf switch / file shrink / truncation makes
    the next request return `reset: true` with a fresh tail headed by the new leaf's label.
"""

import ctypes
import datetime
import hashlib
import json
import os
import re
import time

MAX_PAGE_BYTES = 256 * 1024
MAX_PAGE_EVENTS = 120
MAX_RECORD_BYTES = 8 * 1024 * 1024
MAX_EVENT_TEXT = 12000
MAX_TOOL_INPUT = 4000
MAX_JSON_FIELD = 800

SAFE_SID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")
TAB_NAME_RE = re.compile(r"^tab-([0-9a-fA-F]{2,16})$")

def _parse_iso_epoch(value):
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        return datetime.datetime.fromisoformat(text).timestamp()
    except Exception:
        return None


def _process_start_epoch(pid):
    """Windows process creation time as epoch seconds, or None when unreadable."""
    if os.name != "nt":
        return None
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.restype = ctypes.c_void_p
        kernel32.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
        kernel32.GetProcessTimes.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_ulonglong), ctypes.POINTER(ctypes.c_ulonglong),
            ctypes.POINTER(ctypes.c_ulonglong), ctypes.POINTER(ctypes.c_ulonglong),
        ]
        kernel32.GetProcessTimes.restype = ctypes.c_int
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        kernel32.CloseHandle.restype = ctypes.c_int
        handle = kernel32.OpenProcess(0x1000, 0, int(pid))
        if not handle:
            return None
        try:
            created = ctypes.c_ulonglong()
            exited = ctypes.c_ulonglong()
            kernel = ctypes.c_ulonglong()
            user = ctypes.c_ulonglong()
            if not kernel32.GetProcessTimes(handle, ctypes.byref(created), ctypes.byref(exited),
                                            ctypes.byref(kernel), ctypes.byref(user)):
                return None
            return created.value / 10_000_000.0 - 11644473600.0
        finally:
            kernel32.CloseHandle(handle)
    except Exception:
        return None


def _process_identity_matches(peer, pid):
    """Reject a stale gateway-sessions file whose pid was reused by another process."""
    expected = _parse_iso_epoch(peer.get("processStartedAt"))
    if expected is None:
        return True  # older gateway state without a process timestamp: nothing to verify against
    actual = _process_start_epoch(pid)
    if actual is None:
        return False
    return abs(actual - expected) <= 5.0


PEER_HEADER_RE = re.compile(r'^Gateway peer ([^\n]+?) from "(.+?)"\s*\(([^)\s]+)\)\s*$')
PEER_FIELD_RE = re.compile(r"^(Kind|Message ID|Reply-to|Summary):\s*(.*)$")
PEER_FOOTER_RE = re.compile(r"\n?Reply expected\. To reply:[\s\S]*$")
ZERO_WIDTH = "\u200b\u200c\u200d\ufeff"

# Secret shapes that must not travel from a transcript over the relay/browser. Mirrors Gateway's own
# redactSecrets patterns (best-effort scrub of well-known credential shapes).
_REDACT_AUTH_HEADERS = re.compile(r"\b(Authorization|Proxy-Authorization)\s*:\s*[^\r\n\"']+", re.I)
_REDACT_BEARER = re.compile(r"\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=\-]{8,}", re.I)
_REDACT_FLAGS = re.compile(r"(--(?:password|passwd|token|api-key|apikey|secret))(\s+|=)(?:\"[^\"]*\"|'[^']*'|[^\s\"']+)", re.I)
_REDACT_ASSIGN = re.compile(r"\b(api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|client[_-]?secret|password|passwd|pwd|key)\b(\s*[:=]\s*)(?:\"[^\"]*\"|'[^']*'|[^\s\"'&;]+)", re.I)
_REDACT_PREFIX = re.compile(r"\b(sk-ant-?|sk-|rk-|ghp_|gho_|ghu_|ghs_|xoxb-|xoxp-|AKIA|ASIA|AIza)[A-Za-z0-9_\-]{8,}\b")

_TOOL_NAMES = {}  # streamKey -> { tool_use id -> name } bounded


def _config_home(config_home=None):
    if config_home:
        return os.path.abspath(config_home)
    override = os.environ.get("MUX_LIVECHAT_CONFIG_HOME", "").strip()
    if override:
        return os.path.abspath(override)
    return os.path.join(os.path.expanduser("~"), ".claude")


def _read_json(path, limit=2 * 1024 * 1024):
    try:
        if os.path.getsize(path) > limit:
            return None
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return None


def _is_under(path, root):
    try:
        real = os.path.realpath(path)
        root_real = os.path.realpath(root)
        return os.path.commonpath([real, root_real]) == root_real
    except Exception:
        return False


def _valid_sid(value):
    return isinstance(value, str) and bool(SAFE_SID_RE.match(value))


def tab_pid_from_name(name):
    m = TAB_NAME_RE.match(str(name or ""))
    if not m:
        return 0
    try:
        return int(m.group(1), 16)
    except ValueError:
        return 0


# ---- Windows process-tree reading ----------------------------------------------------------------

class _PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", ctypes.c_ulong),
        ("cntUsage", ctypes.c_ulong),
        ("th32ProcessID", ctypes.c_ulong),
        ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", ctypes.c_ulong),
        ("cntThreads", ctypes.c_ulong),
        ("th32ParentProcessID", ctypes.c_ulong),
        ("pcPriClassBase", ctypes.c_long),
        ("dwFlags", ctypes.c_ulong),
        ("szExeFile", ctypes.c_wchar * 260),
    ]


def _process_table_windows():
    """pid -> parent pid, from one Toolhelp snapshot."""
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    except Exception:
        return {}
    snapshot = kernel32.CreateToolhelp32Snapshot(0x2, 0)
    invalid = ctypes.c_void_p(-1).value
    if snapshot == invalid:
        return {}
    table = {}
    try:
        entry = _PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(entry)
        first = kernel32.Process32FirstW
        nxt = kernel32.Process32NextW
        if first(snapshot, ctypes.byref(entry)):
            while True:
                table[int(entry.th32ProcessID)] = int(entry.th32ParentProcessID)
                if not nxt(snapshot, ctypes.byref(entry)):
                    break
    finally:
        try:
            kernel32.CloseHandle(snapshot)
        except Exception:
            pass
    return table


def descendant_pids(root_pid, table=None):
    """All living descendants of root_pid (not including root_pid) from a process table."""
    try:
        root_pid = int(root_pid)
    except Exception:
        return set()
    if root_pid <= 0:
        return set()
    if table is None:
        table = _process_table_windows()
    children = {}
    for pid, ppid in table.items():
        children.setdefault(ppid, []).append(pid)
    out = set()
    stack = list(children.get(root_pid, ()))
    while stack:
        pid = stack.pop()
        if pid in out:
            continue
        out.add(pid)
        stack.extend(children.get(pid, ()))
    return out


# ---- Gateway state resolution (tab -> transcript) ------------------------------------------------

def _gateway_session_root_candidates(descendants, config_home):
    """Gateway sessions whose peer.pid is one of the process-tree descendants.

    Reads <config>/gateway-sessions/<sessionId>.json (peer metadata written by the Gateway process).
    Returns [(pid, session_id, mtime_ns)] newest mtime first.
    """
    directory = os.path.join(config_home, "gateway-sessions")
    out = []
    if not os.path.isdir(directory):
        return out
    try:
        entries = list(os.scandir(directory))
    except Exception:
        return out
    for entry in entries:
        if not entry.name.endswith(".json") or entry.name.endswith(".inbox"):
            continue
        stem = entry.name[:-5]
        if not _valid_sid(stem):
            continue
        data = _read_json(entry.path)
        if not isinstance(data, dict):
            continue
        peer = data.get("peer") if isinstance(data.get("peer"), dict) else {}
        sid = str(peer.get("sessionId") or stem)
        if not _valid_sid(sid):
            continue
        try:
            pid = int(peer.get("pid") or 0)
        except Exception:
            pid = 0
        if pid <= 0 or pid not in descendants:
            continue
        if not _process_identity_matches(peer, pid):
            continue
        try:
            mtime = entry.stat().st_mtime_ns
        except Exception:
            mtime = 0
        live_status = str(data.get("status") or peer.get("status") or "")
        out.append((pid, sid, mtime, live_status))
    out.sort(key=lambda row: row[2], reverse=True)
    return out


def _family_members(family_root, config_home):
    by_sid = {}
    data = _read_json(os.path.join(config_home, "leaf-families", family_root + ".json"))
    if not isinstance(data, dict) or not isinstance(data.get("members"), list):
        return by_sid
    for member in data["members"]:
        if not isinstance(member, dict):
            continue
        sid = str(member.get("sessionId") or "")
        if _valid_sid(sid):
            by_sid[sid] = member
    return by_sid


def _index_entry(session_id, config_home):
    data = _read_json(os.path.join(config_home, "leaf-families", "index", session_id + ".json"))
    return data if isinstance(data, dict) else {}


def _viewer_selection(family_root, self_sid, gateway_pid, config_home):
    """The leaf currently selected by this window's Gateway UI, if it has a presence marker."""
    directory = os.path.join(config_home, "leaf-families", "index", "viewers", family_root)
    if not os.path.isdir(directory):
        return ""
    try:
        files = [f for f in os.listdir(directory) if f.endswith(".json")]
    except Exception:
        return ""
    best = None
    # Prefer the marker named for this process session; fall back to matching pid.
    ordered = sorted(files, key=lambda f: (f != self_sid + ".json", f))
    for fname in ordered:
        data = _read_json(os.path.join(directory, fname))
        if not isinstance(data, dict):
            continue
        if str(data.get("sessionId") or "") not in (self_sid, ""):
            if int(data.get("pid") or 0) != gateway_pid:
                continue
        else:
            try:
                if int(data.get("pid") or 0) not in (gateway_pid, 0):
                    continue
            except Exception:
                pass
        selected = str(data.get("selected") or "")
        if not _valid_sid(selected):
            continue
        updated = str(data.get("updatedAt") or "")
        candidate = (updated, selected)
        if best is None or candidate > best:
            best = candidate
        if fname == self_sid + ".json":
            break
    return best[1] if best else ""


def _find_transcript_path(session_id, family_root, members, config_home, projects_roots):
    """Resolve one session's transcript, only inside <config>/projects."""
    candidates = []
    member = members.get(session_id)
    if member and member.get("transcriptPath"):
        candidates.append(str(member["transcriptPath"]))
    if session_id == family_root:
        index = _index_entry(family_root, config_home)
        if index.get("rootTranscriptPath"):
            candidates.append(str(index["rootTranscriptPath"]))
    index = _index_entry(session_id, config_home)
    if index.get("rootTranscriptPath") and index.get("rootSessionId") == session_id:
        candidates.append(str(index["rootTranscriptPath"]))
    for root in projects_roots:
        try:
            if not os.path.isdir(root):
                continue
            for proj in os.listdir(root):
                candidate = os.path.join(root, proj, session_id + ".jsonl")
                if os.path.isfile(candidate):
                    candidates.append(candidate)
        except Exception:
            continue
    for candidate in candidates:
        if not candidate.lower().endswith(".jsonl"):
            continue
        for root in projects_roots:
            if _is_under(candidate, root) and os.path.isfile(candidate):
                return os.path.realpath(candidate)
    return ""


def resolve_transcript(root_pid, descendants=None, config_home=None, gateway_pid_hint=None):
    """Resolve a local tab's process tree to the Gateway transcript currently displayed.

    Returns a dict: ok, rootSessionId, viewedSessionId, streamKey, speaker, leaf {...}, transcriptPath.
    Only paths inside <config>/projects are accepted.
    """
    config_home = _config_home(config_home)
    projects_root = os.path.join(config_home, "projects")
    if descendants is None:
        descendants = descendant_pids(root_pid)
    descendants = set(int(p) for p in descendants if int(p) > 0) if descendants else set()
    # A tab whose own pid is the gateway process (no muxtee): direct match too.
    candidates = _gateway_session_root_candidates(descendants, config_home)

    # A muxtee tab wraps powershell -> cmd -> powershell -> bun gateway; the peers file's pid is a
    # descendant. If no gateway-sessions file matched, the process may itself be the gateway.
    if not candidates and root_pid:
        direct = _gateway_session_root_candidates({int(root_pid)}, config_home)
        candidates = direct
    if not candidates:
        return {"ok": False, "code": "no-gateway-session", "detail": "no Gateway session is running under this tab"}

    # Choose the newest candidate whose transcript can be resolved (multiple gateways may share a tree).
    last_error = {"ok": False, "code": "no-gateway-session", "detail": "no Gateway session is running under this tab"}
    for gw_pid, process_sid, _mtime, live_status in candidates:
        index_self = _index_entry(process_sid, config_home)
        family_root = str(index_self.get("rootSessionId") or "")
        if not _valid_sid(family_root):
            family_root = process_sid
        members = _family_members(family_root, config_home)
        selected = _viewer_selection(family_root, process_sid, gw_pid, config_home) or process_sid
        viewed_sid = selected if _valid_sid(selected) else process_sid
        projects_roots = [projects_root]
        transcript = _find_transcript_path(viewed_sid, family_root, members, config_home, projects_roots)
        if not transcript:
            # The selected leaf may be stale or not linked; fall back to the process's own session.
            if viewed_sid != process_sid:
                viewed_sid = process_sid
                transcript = _find_transcript_path(viewed_sid, family_root, members, config_home, projects_roots)
        if not transcript:
            last_error = {
                "ok": False,
                "code": "unresolved-transcript",
                "detail": "Gateway session " + process_sid[:8] + " has no readable transcript",
            }
            continue
        member = members.get(viewed_sid) or {}
        if viewed_sid == process_sid and not member:
            # The process's own session might be named in the index of its family root.
            root_index = _index_entry(family_root, config_home)
            root_name = str(root_index.get("rootName") or "")
            leaf = {
                "sessionId": viewed_sid,
                "number": None,
                "name": root_name or viewed_sid[:8],
                "label": root_name or ("session " + viewed_sid[:8]),
                "isRoot": viewed_sid == family_root,
            }
        else:
            number = member.get("number")
            name = str(member.get("name") or "")
            label = ("Leaf " + str(number) + ": " + name) if (number is not None and name) else (name or viewed_sid[:8])
            leaf = {"sessionId": viewed_sid, "number": number, "name": name or viewed_sid[:8],
                    "label": label, "isRoot": viewed_sid == family_root}
        return {
            "ok": True,
            "streamKey": family_root + "|" + viewed_sid,
            "rootSessionId": family_root,
            "processSessionId": process_sid,
            "viewedSessionId": viewed_sid,
            "speaker": leaf["label"],
            "leaf": leaf,
            "gatewayPid": gw_pid,
            "liveStatus": live_status,
            "transcriptPath": transcript,
        }
    return last_error


# ---- Transcript JSONL -> normalized events -------------------------------------------------------

def _redact_secrets(text):
    try:
        text = _REDACT_AUTH_HEADERS.sub(lambda m: m.group(1) + ": [redacted]", text)
        text = _REDACT_BEARER.sub(lambda m: m.group(1) + " [redacted]", text)
        text = _REDACT_FLAGS.sub(lambda m: m.group(1) + m.group(2) + "[redacted]", text)
        text = _REDACT_ASSIGN.sub(lambda m: m.group(1) + m.group(2) + "[redacted]", text)
        text = _REDACT_PREFIX.sub("[redacted-key]", text)
        return text
    except Exception:
        return text


def _clean_text(value, cap=MAX_EVENT_TEXT):
    text = str(value if value is not None else "")
    if text and any(ch in text for ch in ZERO_WIDTH):
        text = "".join(ch for ch in text if ch not in ZERO_WIDTH)
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = _redact_secrets(text)
    if len(text) > cap:
        return text[:cap].rstrip() + "\n… [" + str(len(text) - cap) + " more characters]"
    return text


def _one_line(value, cap=MAX_JSON_FIELD):
    text = re.sub(r"\s+", " ", str(value if value is not None else "")).strip()
    text = _redact_secrets(text)
    return text if len(text) <= cap else text[:cap - 1] + "…"


def _json_stringify(value, cap=MAX_TOOL_INPUT):
    try:
        raw = json.dumps(value, ensure_ascii=False)
    except Exception:
        raw = str(value)
    raw = _redact_secrets(raw)
    if len(raw) > cap:
        return raw[:cap] + "…"
    return raw


def _toolcall_summary(name, tool_input):
    """A compact human-readable preview of a tool call, preferring the primary argument."""
    if isinstance(tool_input, dict):
        for key in ("command", "cmd", "file_path", "path", "pattern", "query", "url", "description"):
            value = tool_input.get(key)
            if isinstance(value, (str, int, float)) and str(value).strip():
                primary = _one_line(value, MAX_JSON_FIELD)
                if len(tool_input) > 1:
                    return primary + "  " + _one_line(_json_stringify({k: v for k, v in tool_input.items() if k != key}, 400), 400)
                return primary
    return _one_line(_json_stringify(tool_input, MAX_TOOL_INPUT), MAX_TOOL_INPUT)


def _parse_peer_header(text):
    """Parse a Gateway peer message recorded as a user-role transcript string."""
    first, _, rest = text.partition("\n")
    m = PEER_HEADER_RE.match(first.strip())
    if not m:
        return None
    verb, sender_label, sender_session = m.groups()
    kind = "message"
    lower = verb.lower()
    if "reply" in lower:
        kind = "reply"
    elif "request" in lower or "collaboration" in lower:
        kind = "request"
    fields = {}
    body_lines = []
    in_body = False
    for line in rest.split("\n"):
        if not in_body:
            fm = PEER_FIELD_RE.match(line)
            if fm:
                fields[fm.group(1)] = fm.group(2).strip().strip('"')
                continue
            if line.strip() == "":
                in_body = True
                continue
            if "Reply expected" in line and "gateway-peers" in line:
                continue
            in_body = True
            body_lines.append(line)
        else:
            body_lines.append(line)
    body = "\n".join(body_lines)
    body = PEER_FOOTER_RE.sub("", body).rstrip()
    return {
        "verb": verb.strip(),
        "kind": kind,
        "sender": _one_line(sender_label, 300),
        "senderSession": sender_session,
        "messageId": fields.get("Message ID", ""),
        "replyTo": fields.get("Reply-to", ""),
        "summary": fields.get("Summary", ""),
        "text": body,
    }


def _parse_cross_session_message(text):
    """A transcript user-string injected by another session, NOT the operator.

    Format:
      [message from another session, not the user]
      [from session <sid> - answer that session directly (...); summary "<summary>"; ask <id>]
      <body>
    """
    if not text.startswith("[message from another session"):
        return None
    lines = text.split("\n")
    header = lines[1] if len(lines) > 1 and lines[1].startswith("[from session") else ""
    sid = ""
    summary = ""
    if header:
        m = re.search(r"\[from session ([0-9A-Za-z._-]+)", header)
        if m:
            sid = m.group(1)
        sm = re.search(r'summary "(.+?)"', header)
        if sm:
            summary = sm.group(1)
    body_lines = lines[2:] if header else lines[1:]
    return {
        "verb": "session message",
        "kind": "message",
        "sender": ("session " + sid[:8]) if sid else "another session",
        "senderSession": sid,
        "messageId": "",
        "replyTo": "",
        "summary": summary,
        "text": "\n".join(body_lines).rstrip(),
    }


def _parse_jsonl_line(raw, fallback_id, tool_names):
    """Turn one transcript record into normalized events. Returns a list."""
    try:
        text = raw.decode("utf-8", "replace") if isinstance(raw, (bytes, bytearray)) else str(raw)
        record = json.loads(text)
    except Exception:
        return []
    if not isinstance(record, dict):
        return []
    if record.get("isSidechain") is True:
        return []  # subagent sidechain records are not the main conversation
    rtype = str(record.get("type") or "")
    uuid = str(record.get("uuid") or "")
    base_id = uuid or fallback_id
    ts = str(record.get("timestamp") or "")
    message = record.get("message") if isinstance(record.get("message"), dict) else {}
    message_id = str(message.get("id") or "")
    is_meta = bool(record.get("isMeta"))
    events = []

    def assistant_event_id(btype, sig_source):
        # Assistant turns are written one content block per JSONL line, all sharing message.id, and
        # resumed/forked history replays those blocks with fresh record uuids. Key on message.id +
        # block type + content digest so every block is distinct and a replay is the SAME logical id.
        if not message_id:
            return ""
        digest = hashlib.sha1(str(sig_source).encode("utf-8", "replace")).hexdigest()[:16]
        return "msg:" + message_id + "#" + btype + ":" + digest

    def push(role, kind, body, event_id=None, **extra):
        event = {
            "id": event_id or (base_id + "#" + str(len(events))),
            "role": role,
            "text": _clean_text(body),
            "ts": ts,
        }
        if kind:
            event["kind"] = kind
        for key, value in extra.items():
            if value is not None and value != "" and value != {}:
                event[key] = value
        events.append(event)

    if rtype == "assistant":
        content = message.get("content")
        if isinstance(content, str):
            content = [{"type": "text", "text": content}]
        if isinstance(content, list):
            for block in content:
                if not isinstance(block, dict):
                    continue
                btype = str(block.get("type") or "")
                if btype == "thinking":
                    thinking = _clean_text(block.get("thinking") or block.get("text") or "")
                    if thinking.strip():
                        push("thought", "thought", thinking,
                             event_id=assistant_event_id("think", thinking))
                elif btype == "text":
                    body = _clean_text(block.get("text") or "")
                    if body.strip():
                        push("assistant", "text", body,
                             event_id=assistant_event_id("text", body))
                elif btype == "tool_use":
                    tid = str(block.get("id") or "")
                    name = str(block.get("name") or "tool")
                    if tid:
                        tool_names[tid] = name
                    sig = ("tool:" + tid) if tid else ("tool-" + name + "\x00" + _json_stringify(block.get("input"), MAX_TOOL_INPUT))
                    push("toolcall", "toolcall", _toolcall_summary(name, block.get("input")),
                         event_id=assistant_event_id("tool", sig),
                         toolName=name, toolId=tid, input=_json_stringify(block.get("input"), MAX_TOOL_INPUT))
        return events

    if rtype == "user":
        content = message.get("content")
        if isinstance(content, str):
            body = content.strip()
            if not body:
                return events
            if record.get("isCompactSummary") is True or body.startswith("<<<OPERATOR_WORDS>>>") \
                    or body.startswith("<<<COMPACT_BOUNDARY_POINTER>>>") \
                    or body.startswith("This session is being continued from a previous conversation"):
                push("compaction", "compaction_summary", _clean_text(body))
                return events
            body_class = body
            if body.startswith("Stop hook feedback:"):
                stop_rest = body[len("Stop hook feedback:"):].lstrip("\n ")
                if stop_rest.startswith("Gateway peer "):
                    blocks = re.split(r"\n(?=Gateway peer )", stop_rest)
                    parsed = False
                    leftovers = []
                    for chunk in blocks:
                        chunk = chunk.strip()
                        if not chunk:
                            continue
                        peer = _parse_peer_header(chunk)
                        if peer:
                            push("peer", peer["kind"], peer["text"], peer=peer)
                            parsed = True
                        else:
                            leftovers.append(chunk)
                    if parsed:
                        for chunk in leftovers:
                            push("system", "meta", _clean_text(_one_line(chunk, 2000)), systemKind="stop-hook")
                        return events
                body_class = stop_rest
            if body_class.startswith("Questions rail") or body_class.startswith("Question rail"):
                push("system", "rail", _clean_text(_one_line(body_class, 2000)), systemKind="rail")
                return events
            if body_class.startswith("[heartbeat]"):
                push("system", "heartbeat", _clean_text(_one_line(body_class, 2000)), systemKind="heartbeat")
                return events
            leaf_wire = re.match(r"^Message from Leaf\s*#?(\d+)\s*:?\s*(.*)$", body_class, re.S)
            if leaf_wire:
                leaf_text = re.sub(r"\nLEAF_REPORT_BACK_LINE[^\n]*$", "", leaf_wire.group(2)).rstrip()
                peer = {"verb": "leaf message", "kind": "leaf",
                        "sender": "Leaf " + leaf_wire.group(1), "senderSession": "",
                        "messageId": "", "replyTo": "", "summary": "", "text": leaf_text}
                push("peer", "leaf", leaf_text, peer=peer)
                return events
            if body.startswith("Stop hook feedback:"):
                push("system", "meta", _clean_text(_one_line(body, 2000)), systemKind="transcript-meta")
                return events
            cross = _parse_cross_session_message(body)
            if cross:
                push("peer", cross["kind"], cross["text"], peer=cross)
                return events
            peer = _parse_peer_header(body)
            if peer:
                push("peer", peer["kind"], peer["text"], peer=peer)
                return events
            if body.startswith("<local-command") or body.startswith("<command-") \
                    or body.startswith("<task-notification>") or body.startswith("<system-reminder>") \
                    or body.startswith("[Request interrupted") or is_meta:
                push("system", "meta", _clean_text(_one_line(body, 2000)), systemKind="transcript-meta")
                return events
            push("user", "text", _clean_text(body))
            return events
        if isinstance(content, list):
            for block in content:
                if not isinstance(block, dict):
                    continue
                btype = str(block.get("type") or "")
                if btype == "tool_result":
                    tid = str(block.get("tool_use_id") or "")
                    name = tool_names.get(tid, "")
                    raw_content = block.get("content")
                    if isinstance(raw_content, list):
                        parts = []
                        for part in raw_content:
                            if not isinstance(part, dict):
                                parts.append(str(part))
                                continue
                            ptype = part.get("type")
                            if ptype == "text":
                                parts.append(str(part.get("text") or ""))
                            elif ptype == "image":
                                src = part.get("source") if isinstance(part.get("source"), dict) else {}
                                media = str(src.get("media_type") or "image")
                                data = src.get("data")
                                approx = int(len(data) * 3 / 4) if isinstance(data, str) else 0
                                parts.append("[image %s ~%d bytes]" % (media, approx) if approx else "[image %s]" % media)
                            elif ptype == "tool_reference":
                                parts.append("[tool reference: " + str(part.get("tool_name") or "tool") + "]")
                            else:
                                parts.append(_json_stringify(part, 1000))
                        result_text = "\n".join(parts)
                    elif isinstance(raw_content, str):
                        result_text = raw_content
                    else:
                        result_text = _json_stringify(raw_content, MAX_EVENT_TEXT)
                    push("tool", "result", result_text, toolId=tid, toolName=name,
                         error=True if block.get("is_error") else None)
                elif btype == "text":
                    body = _clean_text(block.get("text") or "")
                    if not body.strip():
                        continue
                    cross = _parse_cross_session_message(body)
                    peer = cross or _parse_peer_header(body)
                    if peer:
                        push("peer", peer["kind"], peer["text"], peer=peer)
                    else:
                        push("user", "text", body)
                elif btype == "image":
                    src = block.get("source") if isinstance(block.get("source"), dict) else {}
                    media = str(src.get("media_type") or "image")
                    data = src.get("data")
                    approx = int(len(data) * 3 / 4) if isinstance(data, str) else 0
                    push("user", "attachment",
                         "[image %s ~%d bytes]" % (media, approx) if approx else "[image %s]" % media)
            return events

    if rtype == "system":
        subtype = str(record.get("subtype") or "")
        if subtype == "compact_boundary":
            meta = record.get("compactMetadata") if isinstance(record.get("compactMetadata"), dict) else {}
            label = str(record.get("content") or "Conversation compacted")
            push("compaction", "compaction_boundary", label, trigger=str(meta.get("trigger") or ""),
                 preTokens=int(meta.get("preTokens") or 0) or None)
            return events
        if subtype in ("stop_hook_summary", "turn_duration"):
            return events
        content = record.get("content")
        if isinstance(content, str):
            body = content.strip()
            if not body:
                return events
            if re.match(r"^Leaf #\d+ is asleep\b", body) or "is asleep and will wake" in body:
                return events
            push("system", subtype or "system", _clean_text(_one_line(body, 2000)), systemKind=subtype or "system")
        return events

    if rtype == "summary":
        summary = _clean_text(record.get("summary") or record.get("content") or "")
        if summary.strip():
            push("compaction", "compaction_summary", summary)
        return events

    # queue-operation / file-history-snapshot / attachment / custom-title / progress are transport or
    # side-channel records, not conversation events.
    return events


def _trim_events_by_line(entries, max_events, keep_tail=True):
    """Trim an event list to ~max_events WITHOUT splitting a transcript record.

    One JSONL record can emit several events (thinking + text + tool_use) that share one line start.
    Cutting between them would lose events at the page boundary with no cursor able to fetch them:
    `startOffset` is a line offset, so the next `before` page starts at the previous line. Always keep
    whole records at the trimmed edge.
    """
    if len(entries) <= max_events:
        return entries
    if keep_tail:
        cut = len(entries) - max_events
        while cut > 0 and entries[cut][1] == entries[cut - 1][1]:
            cut -= 1
        return entries[cut:]
    cut = max_events
    while cut < len(entries) and entries[cut][1] == entries[cut - 1][1]:
        cut += 1
    return entries[:cut]


def _normalize_lines(entries, stream_key):
    """entries: [(line_start_offset, raw_line_bytes)]. Returns [(event, start, end)]."""
    tool_names = _TOOL_NAMES.setdefault(stream_key, {})
    out = []
    seen_ids = set()
    for start, raw in entries:
        if not raw or not raw.strip():
            continue
        if len(raw) > MAX_RECORD_BYTES:
            continue  # explicit bound for a malformed/oversized single record
        fallback_id = "r" + str(start)
        events = _parse_jsonl_line(raw, fallback_id, tool_names)
        for idx, event in enumerate(events):
            # A record with multiple blocks already gets id base#i; raw offset fallback keeps #i too.
            if not event.get("id"):
                event["id"] = fallback_id + "#" + str(idx)
            # Real Gateway transcripts replay earlier history blocks on resume/fork (same record
            # uuid + timestamp repeated later in the file). One logical event is one stable id: emit
            # it once per page; the page's seen-set keeps that exact-once across pages too.
            if event["id"] in seen_ids:
                continue
            seen_ids.add(event["id"])
            out.append((event, start, start + len(raw) + 1))
    if len(tool_names) > 4000:
        trimmed = dict(list(tool_names.items())[-2000:])
        tool_names.clear()
        tool_names.update(trimmed)
    return out


def _split_complete_lines(chunk, base_offset):
    """Split bytes into complete lines ending in \n; leaves a torn trailing line unclaimed."""
    entries = []
    pos = 0
    while True:
        nl = chunk.find(b"\n", pos)
        if nl < 0:
            break
        line = chunk[pos:nl]
        entries.append((base_offset + pos, line))
        pos = nl + 1
    return entries, pos  # pos = bytes consumed (end of last complete line)


def _read_at(path, start, length):
    with open(path, "rb") as fh:
        fh.seek(start)
        return fh.read(length)


def _read_tail(path, stream_key, max_bytes=MAX_PAGE_BYTES, max_events=MAX_PAGE_EVENTS):
    size = os.path.getsize(path)
    if size <= 0:
        return {"events": [], "startOffset": 0, "endOffset": 0, "hasOlder": False, "reset": True}
    raw_start = max(0, size - max_bytes)
    # Grow back to the start of the line the byte window landed in: the newest record can be larger
    # than the byte budget, and skipping it would leave the newest event unreadable until another one
    # arrived. A chunk that begins at a line boundary needs no "discard first partial line" rule.
    start = _line_start_at_or_before(path, raw_start)
    chunk = _read_at(path, start, size - start)
    entries, consumed = _split_complete_lines(chunk, start)
    end_offset = start + consumed
    normalized = _normalize_lines(entries, stream_key)
    normalized = _trim_events_by_line(normalized, max_events, keep_tail=True)
    if not normalized:
        return {"events": [], "startOffset": start, "endOffset": end_offset,
                "hasOlder": start > 0, "reset": True}
    start_offset = normalized[0][1]
    return {"events": [e for e, _s, _e in normalized], "startOffset": start_offset,
            "endOffset": end_offset, "hasOlder": start_offset > 0, "reset": True}


def _read_after(path, stream_key, after, max_bytes=MAX_PAGE_BYTES, max_events=MAX_PAGE_EVENTS):
    size = os.path.getsize(path)
    if after < 0 or after > size:
        return None  # caller resets to a fresh tail
    pos = after
    entries = []
    while pos < size and (pos - after) < max_bytes and len(entries) < max_events * 4:
        want = min(65536, size - pos)
        # Ensure a single long record can be completed up to MAX_RECORD_BYTES.
        line_read = 0
        chunk_base = pos
        saw_nl = False
        while True:
            block = _read_at(path, chunk_base, min(want if line_read == 0 else 65536, size - chunk_base))
            if not block:
                break
            chunk_base += len(block)
            line_read += len(block)
            saw_nl = b"\n" in block
            if saw_nl or line_read >= MAX_RECORD_BYTES or chunk_base >= size:
                break
        # Parse complete lines from the original start over what we just read; advance to last newline.
        window_bytes = chunk_base - pos
        read_chunk = _read_at(path, pos, window_bytes)
        last_nl = read_chunk.rfind(b"\n")
        if last_nl < 0:
            if chunk_base >= size:
                # Only a torn trailing record exists: leave it unread for the next poll.
                return {"events": [], "startOffset": after, "endOffset": after, "hasNewer": False, "reset": False}
            # A single line larger than MAX_RECORD_BYTES: skip it entirely so the cursor cannot wedge.
            pos = chunk_base
            continue
        consumed_bytes = last_nl + 1
        sub = read_chunk[:consumed_bytes]
        ents, _ = _split_complete_lines(sub, pos)
        new_entries = _normalize_lines(ents, stream_key)
        entries.extend(new_entries)
        pos += consumed_bytes
        if len(entries) >= max_events or (pos - after) >= max_bytes:
            break
    if not entries:
        return {"events": [], "startOffset": after, "endOffset": pos, "hasNewer": pos < size, "reset": False}
    trimmed = _trim_events_by_line(entries, max_events, keep_tail=False)
    end_offset = trimmed[-1][2]  # end of last returned line (includes its newline)
    return {"events": [e for e, _s, _e in trimmed], "startOffset": after,
            "endOffset": min(end_offset, size), "hasNewer": (end_offset < size), "reset": False}


def _line_start_at_or_before(path, pos):
    """The start of the line containing byte `pos`, or `pos` itself when it is a line boundary."""
    if pos <= 0:
        return 0
    with open(path, "rb") as fh:
        fh.seek(pos - 1)
        if fh.read(1) == b"\n":
            return pos
    scan = pos
    while scan > 0:
        base = max(0, scan - 65536)
        data = _read_at(path, base, scan - base)
        idx = data.rfind(b"\n")
        if idx >= 0:
            return base + idx + 1
        scan = base
    return 0


def _read_before(path, stream_key, before, max_bytes=MAX_PAGE_BYTES, max_events=MAX_PAGE_EVENTS):
    size = os.path.getsize(path)
    if before <= 0:
        return {"events": [], "startOffset": 0, "endOffset": 0, "hasOlder": False, "reset": False}
    before = min(before, size)
    raw_start = max(0, before - max_bytes)
    # Back up to a line boundary so a chunk that lands inside a huge record still includes that
    # complete record instead of an unparseable tail with no cursor progress (the before=start loop).
    start = _line_start_at_or_before(path, raw_start)
    chunk = _read_at(path, start, before - start)
    entries, consumed = _split_complete_lines(chunk, start)
    normalized = _normalize_lines(entries, stream_key)
    normalized = _trim_events_by_line(normalized, max_events, keep_tail=True)
    if not normalized:
        # Every chunk starts at a line boundary strictly before `before` (start <= raw_start < before),
        # so this cursor always moves strictly backward even when the chunk holds only skipped records.
        return {"events": [], "startOffset": start, "endOffset": before,
                "hasOlder": start > 0, "reset": False}
    start_offset = normalized[0][1]
    return {"events": [e for e, _s, _e in normalized], "startOffset": start_offset,
            "endOffset": start + consumed, "hasOlder": start_offset > 0, "reset": False}


def _file_identity(st):
    """Identity of the transcript file itself: replacement (new inode/creation) invalidates cursors."""
    return "%s:%s:%s" % (getattr(st, "st_dev", 0), getattr(st, "st_ino", 0), getattr(st, "st_ctime_ns", 0))


def _cursor_anchor(path, offset, size=None):
    """Digest of the file head and the 64 bytes ending at a byte cursor.

    Detects in-place rewrites/replacements behind the cursor without hashing the whole transcript on
    every poll: the head catches a rewritten beginning, the window catches rewrites near the cursor.
    """
    try:
        offset = int(offset or 0)
        if offset <= 0:
            return ""
        if size is None:
            size = os.path.getsize(path)
        offset = min(offset, size)
        if offset <= 0:
            return ""
        start = max(0, offset - 64)
        head = _read_at(path, 0, min(64, size))
        tail = _read_at(path, start, offset - start)
        return hashlib.sha1(head + b"\x00" + tail).hexdigest()[:16]
    except Exception:
        return ""


_STREAM_SEEN = {}  # streamKey -> {fileId, size, mtime_ns} for same-size in-place rewrite detection


def _parse_cursor(value, name):
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        raise ValueError(name + " must be a non-negative integer")
    try:
        number = int(value)
    except Exception:
        raise ValueError(name + " must be a non-negative integer")
    if number < 0 or number > 10 ** 12:
        raise ValueError(name + " out of range")
    return number


def handle_request(name, root_pid, options=None, config_home=None, descendants=None):
    """Entry point for the muxd `livechat` host command. Pure read-only; never raises on bad input."""
    options = options if isinstance(options, dict) else {}
    try:
        after = _parse_cursor(options.get("after"), "after")
        before = _parse_cursor(options.get("before"), "before")
    except ValueError as error:
        return {"ok": False, "code": "bad-cursor", "detail": str(error)}
    if after is not None and before is not None:
        return {"ok": False, "code": "bad-cursor", "detail": "after and before are mutually exclusive"}
    client_key = _one_line(options.get("key") or "", 200)
    client_gen = _one_line(options.get("gen") or "", 200)
    client_sig = _one_line(options.get("sig") or "", 100)
    try:
        resolved = resolve_transcript(root_pid, descendants=descendants, config_home=config_home)
    except Exception as error:
        return {"ok": False, "code": "resolve-error", "detail": str(error)[:200]}
    if not resolved.get("ok"):
        return resolved
    stream_key = resolved["streamKey"]
    path = resolved["transcriptPath"]
    try:
        st = os.stat(path)
        size = st.st_size
    except Exception as error:
        return {"ok": False, "code": "read-error", "detail": str(error)[:200]}
    file_id = _file_identity(st)
    mtime_ns = getattr(st, "st_mtime_ns", 0)
    prev_seen = _STREAM_SEEN.get(stream_key)
    rewrite_suspected = bool(prev_seen and prev_seen.get("fileId") == file_id
                             and prev_seen.get("size") == size and prev_seen.get("mtime_ns") != mtime_ns
                             and size > 0)
    if len(_STREAM_SEEN) > 256:
        _STREAM_SEEN.clear()
    _STREAM_SEEN[stream_key] = {"fileId": file_id, "size": size, "mtime_ns": mtime_ns}
    base = {
        "ok": True,
        "tab": name,
        "streamKey": stream_key,
        "rootSessionId": resolved["rootSessionId"],
        "processSessionId": resolved["processSessionId"],
        "viewedSessionId": resolved["viewedSessionId"],
        "speaker": resolved["speaker"],
        "leaf": resolved["leaf"],
        "liveStatus": resolved.get("liveStatus") or "",
        "fileSize": size,
        "fileId": file_id,
    }

    def finish(page, reset, reason=""):
        base.update(page)
        base["reset"] = bool(reset)
        if reset:
            base["resetReason"] = reason or "initial"
            base["hasNewer"] = False
        start_off = int(base.get("startOffset") or 0)
        end_off = int(base.get("endOffset") or 0)
        base["startAnchor"] = _cursor_anchor(path, start_off, size)
        base["endAnchor"] = _cursor_anchor(path, end_off, size)
        return base

    key_matches = (not client_key) or (client_key == stream_key)
    gen_matches = (not client_gen) or (client_gen == file_id)
    cursor = before if before is not None else after
    try:
        if client_key and not key_matches:
            return finish(_read_tail(path, stream_key), True, "leaf-changed")
        if client_gen and not gen_matches:
            return finish(_read_tail(path, stream_key), True, "file-changed")
        if after is not None and after > size:
            return finish(_read_tail(path, stream_key), True, "truncated")
        if before is not None and before > size:
            return finish(_read_tail(path, stream_key), True, "truncated")
        if cursor is not None and key_matches and gen_matches and client_key:
            expected_anchor = _cursor_anchor(path, cursor, size)
            if rewrite_suspected or client_sig != expected_anchor:
                return finish(_read_tail(path, stream_key), True, "rewritten")
            if before is not None:
                page = _read_before(path, stream_key, before)
                result = finish(page, False)
                result["hasNewer"] = result.get("endOffset", 0) < size
                return result
            if after is not None:
                page = _read_after(path, stream_key, after)
                if page is not None:
                    result = finish(page, False)
                    result["hasOlder"] = after > 0
                    return result
                return finish(_read_tail(path, stream_key), True, "truncated")
        reason = "rewritten" if cursor is not None else "initial"
        return finish(_read_tail(path, stream_key), True, reason)
    except Exception as error:
        return {"ok": False, "code": "read-error", "detail": str(error)[:200]}


# ---- test aid ------------------------------------------------------------------------------------

def reset_caches():
    _TOOL_NAMES.clear()
    _STREAM_SEEN.clear()
