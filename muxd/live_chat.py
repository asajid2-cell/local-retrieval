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

import copy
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
MAX_LINE_SCAN_BYTES = MAX_RECORD_BYTES + 65536
MAX_RUN_BACK_BYTES = MAX_PAGE_BYTES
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
_REDACT_AUTH_HEADERS = re.compile(r"\b(Authorization|Proxy-Authorization)\s*:[^\r\n]*", re.I)
_REDACT_BEARER = re.compile(r"\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=\-]{8,}", re.I)
_REDACT_FLAGS = re.compile(r"(--(?:password|passwd|token|api-key|apikey|secret))(\s+|=)(?:\"[^\"]*\"|'[^']*'|[^\s\"']+)", re.I)
_REDACT_ASSIGN = re.compile(r"\b(api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|client[_-]?secret|password|passwd|pwd|key)\b(\s*[:=]\s*)(?:\"[^\"]*\"|'[^']*'|[^\s\"'&;]+)", re.I)
_REDACT_JSON_ASSIGN = re.compile(
    r'("(?:[^"\\]|\\.)*?(?:\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|pwd|secret|token|key)\b)(?:[^"\\]|\\.)*?"\s*:\s*)'
    r'(?:"(?:[^"\\]|\\.)*"|\'[^\']*\'|[^\s,}\]]+)', re.I)
_REDACT_PREFIX = re.compile(r"\b(sk-ant-?|sk-|rk-|ghp_|gho_|ghu_|ghs_|xoxb-|xoxp-|AKIA|ASIA|AIza)[A-Za-z0-9_\-]{8,}\b")

_TOOL_NAMES = {}  # streamKey -> { tool_use id -> name } bounded


def _config_home(config_home=None):
    if config_home:
        return os.path.abspath(config_home)
    override = os.environ.get("MUX_LIVECHAT_CONFIG_HOME", "").strip() \
        or os.environ.get("CLAUDE_CONFIG_DIR", "").strip()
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


def _process_identity_token_matches(pid, expected_start_token):
    if os.name != "nt":
        return False
    expected = str(expected_start_token or "")
    if not expected:
        return False
    try:
        return _process_start_token(pid) == expected
    except Exception:
        return False


def _process_start_token(pid):
    """Windows FILETIME creation token (hex) matching muxd's session child_start_token."""
    if os.name != "nt":
        return ""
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
            return ""
        try:
            created = ctypes.c_ulonglong()
            exited = ctypes.c_ulonglong()
            kernel = ctypes.c_ulonglong()
            user = ctypes.c_ulonglong()
            if not kernel32.GetProcessTimes(handle, ctypes.byref(created), ctypes.byref(exited),
                                            ctypes.byref(kernel), ctypes.byref(user)):
                return ""
            return "%016x" % created.value
        finally:
            kernel32.CloseHandle(handle)
    except Exception:
        return ""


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
        kernel32.CreateToolhelp32Snapshot.argtypes = [ctypes.c_ulong, ctypes.c_ulong]
        kernel32.CreateToolhelp32Snapshot.restype = ctypes.c_void_p
        kernel32.Process32FirstW.argtypes = [ctypes.c_void_p, ctypes.POINTER(_PROCESSENTRY32W)]
        kernel32.Process32FirstW.restype = ctypes.c_int
        kernel32.Process32NextW.argtypes = [ctypes.c_void_p, ctypes.POINTER(_PROCESSENTRY32W)]
        kernel32.Process32NextW.restype = ctypes.c_int
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        kernel32.CloseHandle.restype = ctypes.c_int
    except Exception:
        return {}
    snapshot = kernel32.CreateToolhelp32Snapshot(0x2, 0)
    invalid = ctypes.c_void_p(-1).value
    if not snapshot or snapshot == invalid or snapshot == 0xFFFFFFFFFFFFFFFF:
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


def _gateway_session_live_status(session_id, config_home):
    data = _read_json(os.path.join(config_home, "gateway-sessions", session_id + ".json"))
    if not isinstance(data, dict):
        return ""
    peer = data.get("peer") if isinstance(data.get("peer"), dict) else {}
    return str(data.get("status") or peer.get("status") or "")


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
        try:
            marker_pid = int(data.get("pid") or 0)
        except Exception:
            marker_pid = 0
        if str(data.get("sessionId") or "") not in (self_sid, ""):
            if marker_pid != gateway_pid:
                continue
        else:
            if marker_pid not in (gateway_pid, 0):
                continue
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
    distinct_pids = sorted({int(row[0]) for row in candidates})
    if len(distinct_pids) > 1:
        return {"ok": False, "code": "ambiguous-gateway",
                "detail": "multiple Gateway sessions are running under this tab"}
    candidates = [row for row in candidates if int(row[0]) == distinct_pids[0]]

    # Single authoritative Gateway process under this tab. Fail closed if the viewer-selected leaf cannot
    # be resolved instead of substituting another conversation (e.g. the root transcript).
    last_error = {"ok": False, "code": "no-gateway-session", "detail": "no Gateway session is running under this tab"}
    for gw_pid, process_sid, _mtime, live_status in candidates:
        index_self = _index_entry(process_sid, config_home)
        family_root = str(index_self.get("rootSessionId") or "")
        if not _valid_sid(family_root):
            family_root = process_sid
        members = _family_members(family_root, config_home)
        selected_marker = _viewer_selection(family_root, process_sid, gw_pid, config_home)
        if selected_marker and _valid_sid(selected_marker) and selected_marker != process_sid:
            viewed_sid = selected_marker
            projects_roots = [projects_root]
            transcript = _find_transcript_path(viewed_sid, family_root, members, config_home, projects_roots)
            if not transcript:
                last_error = {
                    "ok": False,
                    "code": "unresolved-leaf",
                    "detail": "selected leaf " + viewed_sid[:8] + " has no readable transcript",
                }
                continue
        else:
            viewed_sid = process_sid
            projects_roots = [projects_root]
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
        viewed_status = _gateway_session_live_status(viewed_sid, config_home) or live_status
        return {
            "ok": True,
            "streamKey": family_root + "|" + viewed_sid,
            "rootSessionId": family_root,
            "processSessionId": process_sid,
            "viewedSessionId": viewed_sid,
            "speaker": leaf["label"],
            "leaf": leaf,
            "gatewayPid": gw_pid,
            "liveStatus": viewed_status,
            "transcriptPath": transcript,
        }
    return last_error


def fence_matches(resolved, fence_key, fence_leaf):
    """True when a host-resolved stream still matches the composer's leaf fence."""
    if not isinstance(resolved, dict) or not resolved.get("ok"):
        return False
    return (str(resolved.get("streamKey") or "") == str(fence_key or "")
            and str(resolved.get("viewedSessionId") or "") == str(fence_leaf or ""))


# ---- Transcript JSONL -> normalized events -------------------------------------------------------

def _redact_secrets(text):
    try:
        text = _REDACT_FLAGS.sub(lambda m: m.group(1) + m.group(2) + "[redacted]", text)
        text = _REDACT_JSON_ASSIGN.sub(lambda m: m.group(1) + '"[redacted]"', text)
        text = _REDACT_ASSIGN.sub(lambda m: m.group(1) + m.group(2) + "[redacted]", text)
        text = _REDACT_BEARER.sub(lambda m: m.group(1) + " [redacted]", text)
        text = _REDACT_AUTH_HEADERS.sub(lambda m: m.group(1) + ": [redacted]", text)
        text = _REDACT_PREFIX.sub("[redacted-key]", text)
        return text
    except Exception:
        return text


def _sanitize_peer(peer):
    """Allowlist and bound peer metadata; never forward the raw nested body/summary payload."""
    if not isinstance(peer, dict):
        return {}
    out = {}
    for key, cap in (("kind", 40), ("sender", 300), ("senderSession", 120),
                     ("messageId", 120), ("replyTo", 120), ("summary", 300)):
        if key in peer and peer.get(key) not in (None, ""):
            out[key] = _one_line(peer.get(key), cap)
    return out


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
    if record.get("isPreservedTailCopy") is True:
        return []  # compaction tail-preserved copy already emitted before the boundary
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
            if key == "peer" and isinstance(value, dict):
                value = _sanitize_peer(value)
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
        def classify_user_text(body, meta_flag=False):
            text = str(body or "").strip()
            if not text:
                return
            if record.get("isCompactSummary") is True or text.startswith("<<<OPERATOR_WORDS>>>") \
                    or text.startswith("<<<COMPACT_BOUNDARY_POINTER>>>") \
                    or text.startswith("This session is being continued from a previous conversation"):
                push("compaction", "compaction_summary", _clean_text(text))
                return
            body_class = text
            if body_class.startswith("Stop hook feedback:"):
                stop_rest = body_class[len("Stop hook feedback:"):].lstrip("\n ")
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
                        return
                body_class = stop_rest
            if body_class.startswith("Questions rail") or body_class.startswith("Question rail"):
                push("system", "rail", _clean_text(_one_line(body_class, 2000)), systemKind="rail")
                return
            if body_class.startswith("[heartbeat]"):
                push("system", "heartbeat", _clean_text(_one_line(body_class, 2000)), systemKind="heartbeat")
                return
            leaf_wire = re.match(r"^Message from Leaf\s*#?(\d+)\s*:?\s*(.*)$", body_class, re.S)
            if leaf_wire:
                leaf_text = re.sub(r"\nLEAF_REPORT_BACK_LINE[^\n]*$", "", leaf_wire.group(2)).rstrip()
                peer = {"verb": "leaf message", "kind": "leaf",
                        "sender": "Leaf " + leaf_wire.group(1), "senderSession": "",
                        "messageId": "", "replyTo": "", "summary": "", "text": leaf_text}
                push("peer", "leaf", leaf_text, peer=peer)
                return
            if body_class.startswith("Stop hook feedback:"):
                push("system", "meta", _clean_text(_one_line(body_class, 2000)), systemKind="transcript-meta")
                return
            cross = _parse_cross_session_message(body_class)
            if cross:
                push("peer", cross["kind"], cross["text"], peer=cross)
                return
            peer = _parse_peer_header(body_class)
            if peer:
                push("peer", peer["kind"], peer["text"], peer=peer)
                return
            if body_class.startswith("<local-command") or body_class.startswith("<command-") \
                    or body_class.startswith("<task-notification>") or body_class.startswith("<system-reminder>") \
                    or body_class.startswith("[Request interrupted") or meta_flag or is_meta:
                push("system", "meta", _clean_text(_one_line(body_class, 2000)), systemKind="transcript-meta")
                return
            push("user", "text", _clean_text(body_class))

        content = message.get("content")
        if isinstance(content, str):
            classify_user_text(content)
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
                    classify_user_text(block.get("text") or "")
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


def _assistant_record_info(raw):
    """Return (record, message_id) for a mainline assistant record, else None."""
    if not raw or len(raw) > MAX_RECORD_BYTES:
        return None
    try:
        text = raw.decode("utf-8", "replace") if isinstance(raw, (bytes, bytearray)) else str(raw)
        record = json.loads(text)
    except Exception:
        return None
    if not isinstance(record, dict) or record.get("type") != "assistant":
        return None
    if record.get("isSidechain") is True:
        return None
    if record.get("isPreservedTailCopy") is True:
        return None
    message = record.get("message") if isinstance(record.get("message"), dict) else {}
    message_id = str(message.get("id") or "")
    if not message_id:
        return None
    return record, message_id


def _gap_event(start, length, reason="oversized"):
    return {
        "id": "gap:" + str(start) + ":" + str(start + int(length)),
        "role": "system",
        "kind": "gap",
        "systemKind": "gap",
        "text": "Skipped " + reason + " transcript record (" + str(int(length)) + " bytes)",
        "ts": "",
    }


def _capped_events(events, start, end):
    """Keep one record/run page within the shared event budget, reporting omitted events explicitly."""
    if len(events) <= MAX_PAGE_EVENTS:
        return events
    keep = MAX_PAGE_EVENTS - 1
    omitted = len(events) - keep
    return events[:keep] + [{
        "id": "gap:overflow:" + str(start) + ":" + str(end),
        "role": "system", "kind": "gap", "systemKind": "gap",
        "text": "Omitted " + str(omitted) + " events from oversized record",
        "ts": "",
    }]


def _new_assistant_builder(first_record):
    first_msg = first_record.get("message") if isinstance(first_record.get("message"), dict) else {}
    return {
        "message_id": str(first_msg.get("id") or ""),
        "ts": str(first_record.get("timestamp") or ""),
        "think_segments": [],
        "text_segments": [],
        "items": [],
        "tool_ordinal": 0,
    }


def _assistant_builder_add_record(builder, record):
    if not builder.get("ts") and record.get("timestamp"):
        builder["ts"] = str(record.get("timestamp"))
    message = record.get("message") if isinstance(record.get("message"), dict) else {}
    content = message.get("content")
    if isinstance(content, str):
        content = [{"type": "text", "text": content}]
    if not isinstance(content, list):
        return
    type_counts = {}
    for block in content:
        if isinstance(block, dict):
            btype = str(block.get("type") or "")
            type_counts[btype] = type_counts.get(btype, 0) + 1
    think_segments = builder["think_segments"]
    text_segments = builder["text_segments"]
    items = builder["items"]
    tool_names = builder.get("tool_names")
    for block in content:
        if not isinstance(block, dict):
            continue
        btype = str(block.get("type") or "")
        if btype == "thinking":
            raw_value = block.get("thinking") or block.get("text") or ""
            if not str(raw_value).strip():
                continue
            if type_counts.get(btype, 0) > 1:
                think_segments.append(str(raw_value))
                items.append({"kind": "think", "idx": len(think_segments) - 1})
            elif think_segments:
                think_segments[-1] += str(raw_value)
            else:
                think_segments.append(str(raw_value))
                items.append({"kind": "think", "idx": 0})
        elif btype == "text":
            raw_value = block.get("text") or ""
            if not str(raw_value).strip():
                continue
            if type_counts.get(btype, 0) > 1:
                text_segments.append(str(raw_value))
                items.append({"kind": "text", "idx": len(text_segments) - 1})
            elif text_segments:
                text_segments[-1] += str(raw_value)
            else:
                text_segments.append(str(raw_value))
                items.append({"kind": "text", "idx": 0})
        elif btype == "tool_use":
            tid = str(block.get("id") or "")
            name = str(block.get("name") or "tool")
            if tid and isinstance(tool_names, dict):
                tool_names[tid] = name
            builder["tool_ordinal"] += 1
            items.append({
                "kind": "tool", "tid": tid, "name": name,
                "input": block.get("input"), "ord": builder["tool_ordinal"],
            })


def _assistant_builder_events(builder, tool_names):
    message_id = str(builder.get("message_id") or "")
    ts = str(builder.get("ts") or "")
    think_segments = builder["think_segments"]
    text_segments = builder["text_segments"]
    events = []
    seen_tools = set()
    for item in builder["items"]:
        if item["kind"] == "think":
            body = _clean_text(think_segments[item["idx"]])
            if not body.strip():
                continue
            events.append({
                "id": "msg:" + message_id + "#think:" + str(item["idx"]),
                "role": "thought", "kind": "thought", "text": body, "ts": ts,
            })
        elif item["kind"] == "text":
            body = _clean_text(text_segments[item["idx"]])
            if not body.strip():
                continue
            events.append({
                "id": "msg:" + message_id + "#text:" + str(item["idx"]),
                "role": "assistant", "kind": "text", "text": body, "ts": ts,
            })
        else:
            tid = item["tid"]
            if tid:
                if tid in seen_tools:
                    continue
                seen_tools.add(tid)
                tool_key = tid
            else:
                digest = hashlib.sha1(
                    (item["name"] + "\x00" + str(item["ord"])).encode("utf-8", "replace")
                ).hexdigest()[:16]
                tool_key = "noid-" + digest
            event = {
                "id": "msg:" + message_id + "#tool:" + tool_key,
                "role": "toolcall", "kind": "toolcall",
                "text": _clean_text(_toolcall_summary(item["name"], item["input"])),
                "ts": ts,
                "toolName": item["name"],
                "input": _json_stringify(item["input"], MAX_TOOL_INPUT),
            }
            if tid:
                event["toolId"] = tid
            events.append(event)
    return events


def _parse_assistant_run(run_records, tool_names):
    """Reconstruct one assistant turn from streamed/duplicated message.id records.

    Real Gateway transcripts write streaming deltas as one content block per line (all sharing
    message.id, stop_reason null until the final chunk), and replay earlier turns later in the file.
    Coalesce consecutive records with the same message.id into one thinking segment, one text segment
    and one event per tool_use (by stable tool id). A record that itself carries multiple blocks of the
    same type starts distinct numbered segments, so repeated identical blocks are never collapsed.
    """
    if not run_records:
        return []
    first_rec = run_records[0][2]
    builder = _new_assistant_builder(first_rec)
    builder["tool_names"] = tool_names
    for _start, _raw, record in run_records:
        _assistant_builder_add_record(builder, record)
    return _assistant_builder_events(builder, tool_names)


def _normalize_lines(entries, stream_key):
    """entries: [(line_start_offset, raw_line_bytes)]. Returns [(event, start, end)]."""
    if stream_key not in _TOOL_NAMES and len(_TOOL_NAMES) >= 256:
        try:
            _TOOL_NAMES.pop(next(iter(_TOOL_NAMES)))
        except Exception:
            pass
    tool_names = _TOOL_NAMES.setdefault(stream_key, {})
    out = []
    seen_ids = set()
    i = 0
    total_entries = len(entries)
    while i < total_entries:
        start, raw = entries[i]
        if not raw or not raw.strip():
            i += 1
            continue
        if len(raw) > MAX_RECORD_BYTES:
            gap = _gap_event(start, len(raw), "oversized")
            if gap["id"] not in seen_ids:
                seen_ids.add(gap["id"])
                out.append((gap, start, start + len(raw) + 1))
            i += 1
            continue
        info = _assistant_record_info(raw)
        if info:
            run = [(start, raw, info[0])]
            j = i + 1
            while j < total_entries:
                st2, raw2 = entries[j]
                info2 = _assistant_record_info(raw2)
                if not info2 or info2[1] != info[1]:
                    break
                run.append((st2, raw2, info2[0]))
                j += 1
                msg2 = info2[0].get("message") if isinstance(info2[0].get("message"), dict) else {}
                if msg2.get("stop_reason"):
                    break  # message complete; any later same message.id record is a replay, not a chunk
            run_end = run[-1][0] + len(run[-1][1]) + 1
            run_events = _capped_events(_parse_assistant_run(run, tool_names), start, run_end)
            for event in run_events:
                if event["id"] in seen_ids:
                    continue
                seen_ids.add(event["id"])
                out.append((event, start, run_end))
            i = j
            continue
        fallback_id = "r" + str(start)
        events = _capped_events(_parse_jsonl_line(raw, fallback_id, tool_names),
                                start, start + len(raw) + 1)
        for idx, event in enumerate(events):
            if not event.get("id"):
                event["id"] = fallback_id + "#" + str(idx)
            if event["id"] in seen_ids:
                continue
            seen_ids.add(event["id"])
            out.append((event, start, start + len(raw) + 1))
        i += 1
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


def _read_tail(path, stream_key, max_bytes=MAX_PAGE_BYTES, max_events=MAX_PAGE_EVENTS, size=None):
    if size is None:
        size = os.path.getsize(path)
    size = int(size)
    if size <= 0:
        return {"events": [], "startOffset": 0, "endOffset": 0, "hasOlder": False, "reset": True}
    raw_start = max(0, size - max_bytes)
    skipped = None
    partial_gap = None
    partial_msg = None
    start = _line_start_at_or_before(path, raw_start)
    if start is None:
        # The line containing raw_start is larger than the bounded backward scan. Start at raw_start,
        # discard the partial leading line (explicit gap), and keep every complete line after it.
        start = raw_start
        chunk = _read_at(path, start, size - start)
        first_nl = chunk.find(b"\n")
        if first_nl < 0:
            return {"events": [ _gap_event(start, len(chunk), "oversized/partial") ],
                    "startOffset": start, "endOffset": size, "hasOlder": start > 0, "reset": True}
        skipped_len = first_nl + 1
        skipped = (start, start + skipped_len)
        start = start + skipped_len
        chunk = chunk[skipped_len:]
        entries, consumed = _split_complete_lines(chunk, start)
        end_offset = start + consumed
    else:
        # Grow back to the start of an assistant streaming message run so coalescing never sees only
        # a suffix of one message at a page edge. If the run start is beyond the bounded walk-back,
        # drop the unverifiable leading suffix and show an explicit gap: never present it as a full message.
        partial_start = start
        if start > 0:
            run_start = _validated_assistant_run_start(path, start, size=size)
            if run_start is not None and run_start < start:
                start = run_start
            elif run_start is None:
                first_line, _n = _read_line_at(path, partial_start, size)
                info = _assistant_record_info(first_line) if first_line is not None else None
                if info:
                    partial_msg = info[1]
        chunk = _read_at(path, start, size - start)
        entries, consumed = _split_complete_lines(chunk, start)
        end_offset = start + consumed
        if partial_msg:
            drop = 0
            while drop < len(entries):
                info = _assistant_record_info(entries[drop][1])
                if not info or info[1] != partial_msg:
                    break
                drop += 1
            if drop:
                drop_to = entries[drop][0] if drop < len(entries) else end_offset
                partial_gap = (_gap_event(partial_start, drop_to - partial_start, "partial/message"),
                               partial_start, drop_to)
                entries = entries[drop:]
    deferred_start = _should_defer_trailing_run(entries)
    progressive = []
    if deferred_start is not None:
        run_entries = [(s, raw) for s, raw in entries if s >= deferred_start]
        if run_entries:
            tool_names = _TOOL_NAMES.setdefault(stream_key, {})
            info0 = _assistant_record_info(run_entries[0][1])
            builder = _new_assistant_builder(info0[0])
            builder["tool_names"] = tool_names
            for _s, raw in run_entries:
                info_r = _assistant_record_info(raw)
                if info_r and info_r[1] == builder["message_id"]:
                    _assistant_builder_add_record(builder, info_r[0])
            events = _capped_events(
                _assistant_builder_events(builder, tool_names), deferred_start, end_offset
            )
            progressive = [(ev, deferred_start, end_offset) for ev in events]
        entries = [(s, raw) for s, raw in entries if s < deferred_start]
        end_offset = deferred_start
    normalized = _normalize_lines(entries, stream_key)
    if skipped:
        normalized.insert(0, (_gap_event(skipped[0], skipped[1] - skipped[0], "partial/oversized"),
                              skipped[0], skipped[1]))
    if partial_gap:
        normalized.insert(0, partial_gap)
    all_entries = normalized + progressive
    all_entries.sort(key=lambda row: (row[1], row[2]))
    all_entries = _trim_events_by_line(all_entries, max_events, keep_tail=True)
    if not all_entries:
        return {"events": [], "startOffset": start, "endOffset": end_offset,
                "hasOlder": start > 0, "reset": True}
    start_offset = all_entries[0][1]
    return {"events": [e for e, _s, _e in all_entries], "startOffset": start_offset,
            "endOffset": end_offset, "hasOlder": start_offset > 0, "reset": True}


def _should_defer_trailing_run(raw_entries):
    """Start offset of a trailing incomplete assistant message run, or None.

    A page must never end in the middle of a streamed assistant message: the next poll would read
    only its continuation under the same stable event id and lose the prefix. Deferring the whole
    trailing run keeps the cursor at its start until stop_reason arrives, then one poll emits the
    reconstructed full revision.
    """
    if not raw_entries:
        return None
    last_info = _assistant_record_info(raw_entries[-1][1])
    if not last_info:
        return None
    last_rec, message_id = last_info
    last_msg = last_rec.get("message") if isinstance(last_rec.get("message"), dict) else {}
    if last_msg.get("stop_reason"):
        return None
    start_idx = len(raw_entries) - 1
    while start_idx > 0:
        prev_info = _assistant_record_info(raw_entries[start_idx - 1][1])
        if not prev_info or prev_info[1] != message_id:
            break
        prev_rec = prev_info[0]
        prev_msg = prev_rec.get("message") if isinstance(prev_rec.get("message"), dict) else {}
        if prev_msg.get("stop_reason"):
            break
        start_idx -= 1
    return raw_entries[start_idx][0]


def _skip_oversized_line(path, pos, size, stream_key="", limit=None, file_id=""):
    """Skip one forward record line whose newline lies beyond the initial read window.

    Bounded scan with resumable progress: never advances the caller cursor into the middle of a
    line. If no newline fits in this scan budget, remember progress on the PC and return None so a
    later poll resumes at the next chunk instead of consuming the rest of the file (and every
    valid message after the huge line). Progress is bound to the stream generation/file identity
    and cleared on every reset so a replacement transcript can never inherit a stale scan cursor.
    """
    if limit is None:
        limit = MAX_LINE_SCAN_BYTES
    key = (str(stream_key or ""), str(file_id or ""), int(pos))
    if len(_OVERSIZED_SKIP) > 256:
        _OVERSIZED_SKIP.clear()
    cursor = int(_OVERSIZED_SKIP.get(key, pos) or pos)
    if cursor < pos or cursor > size:
        cursor = pos
    end_limit = min(size, cursor + limit)
    while cursor < end_limit:
        block = _read_at(path, cursor, min(65536, end_limit - cursor))
        if not block:
            break
        idx = block.find(b"\n")
        if idx >= 0:
            _OVERSIZED_SKIP.pop(key, None)
            return cursor + idx + 1
        cursor += len(block)
    if cursor >= size:
        # Still no newline: the huge record itself is torn/unfinished. Keep progress for next poll.
        _OVERSIZED_SKIP[key] = cursor
        return None
    _OVERSIZED_SKIP[key] = cursor
    return None


def _read_after(path, stream_key, after, max_bytes=MAX_PAGE_BYTES, max_events=MAX_PAGE_EVENTS, size=None, file_id=""):
    if size is None:
        size = os.path.getsize(path)
    size = int(size)
    if after < 0 or after > size:
        return None  # caller resets to a fresh tail
    snaps = _ASSIST_RUNS.get((str(stream_key), str(file_id or "")))
    state = snaps.get(int(after)) if snaps else None
    if after > 0:
        first_line, _next_line = _read_line_at(path, after, size)
        first_info = _assistant_record_info(first_line) if first_line is not None else None
        state_valid = bool(state is not None and first_info and first_info[1] == state.get("message_id"))
        if not state_valid and first_info:
            run_start = _validated_assistant_run_start(path, after, size=size)
            if run_start is not None and run_start < after:
                # A continuation cursor without its checkpoint: rebuild from the validated start of this
                # run instead of normalizing a suffix as if it were the complete message.
                rebuilt = _read_after(path, stream_key, run_start, max_bytes=max_bytes,
                                       max_events=max_events, size=size, file_id=file_id)
                if rebuilt is not None:
                    rebuilt["recoveredFromRunStart"] = int(run_start)
                    return rebuilt
                return None
            if run_start is None:
                # The line is an assistant record but its run start is outside the bounded walk-back
                # (or the line itself is unreadable): refuse to present a suffix as a complete event.
                return None
            # run_start == after: a new assistant run, not a continuation.
    pos = after
    raw_entries = []
    gap_tuples = []
    torn_tail = False
    hard_cap = max_bytes * 4
    pending_checkpoint = None
    while pos < size and (pos - after) < hard_cap:
        want = min(65536, size - pos)
        line_read = 0
        chunk_base = pos
        while True:
            block = _read_at(path, chunk_base, min(want if line_read == 0 else 65536, size - chunk_base))
            if not block:
                break
            chunk_base += len(block)
            line_read += len(block)
            saw_nl = b"\n" in block
            if saw_nl or line_read >= MAX_RECORD_BYTES or chunk_base >= size:
                break
        read_chunk = _read_at(path, pos, chunk_base - pos)
        last_nl = read_chunk.rfind(b"\n")
        if last_nl < 0:
            if chunk_base >= size:
                torn_tail = True
                break  # torn trailing record: leave it unread for the next poll
            skip_start = pos
            skip_end = _skip_oversized_line(
                path, pos, size, stream_key=stream_key, file_id=file_id
            )
            if skip_end is None:
                torn_tail = True  # resumable skip in progress; cursor stays before the huge line
                break
            if skip_end <= skip_start:
                break
            gap_tuples.append((_gap_event(skip_start, skip_end - skip_start, "oversized"),
                               skip_start, skip_end))
            pos = skip_end
            continue
        consumed_bytes = last_nl + 1
        ents, _ = _split_complete_lines(read_chunk[:consumed_bytes], pos)
        raw_entries.extend(ents)
        pos += consumed_bytes
        last_raw = raw_entries[-1][1] if raw_entries else b""
        info = _assistant_record_info(last_raw)
        run_complete = True
        if info:
            msg = info[0].get("message") if isinstance(info[0].get("message"), dict) else {}
            run_complete = bool(msg.get("stop_reason"))
        if len(raw_entries) >= max_events * 4 or (pos - after) >= max_bytes:
            if not run_complete and pos < size and (pos - after) < hard_cap:
                continue  # finish the streamed assistant message before ending this page
            break

    hit_cap = (pos - after) >= hard_cap
    tool_names = _TOOL_NAMES.setdefault(stream_key, {})
    progressive = []
    run_key = (str(stream_key), str(file_id or ""))
    if state is not None and raw_entries:
        info0 = _assistant_record_info(raw_entries[0][1])
        if (info0 and info0[1] == state.get("message_id")
                and raw_entries[0][0] == int(after)):
            builder = copy.deepcopy(state)
            builder["tool_names"] = tool_names
            j = 0
            complete = False
            while j < len(raw_entries):
                info_j = _assistant_record_info(raw_entries[j][1])
                if not info_j or info_j[1] != builder.get("message_id"):
                    break
                _assistant_builder_add_record(builder, info_j[0])
                j += 1
                msg_j = info_j[0].get("message") if isinstance(info_j[0].get("message"), dict) else {}
                if msg_j.get("stop_reason"):
                    complete = True
                    break
            consumed_end = raw_entries[j - 1][0] + len(raw_entries[j - 1][1]) + 1
            start_off = builder.get("start_offset", raw_entries[0][0])
            events = _capped_events(
                _assistant_builder_events(builder, tool_names), start_off, consumed_end
            )
            progressive.extend((ev, start_off, consumed_end) for ev in events)
            raw_entries = raw_entries[j:]
            if (not complete and not raw_entries
                    and not any(g[1] >= consumed_end for g in gap_tuples)):
                builder["next_offset"] = consumed_end
                pending_checkpoint = (consumed_end, builder)
    deferred_start = None
    if raw_entries:
        deferred_start = _should_defer_trailing_run(raw_entries)
        if deferred_start is not None:
            gap_after = any(g[1] >= deferred_start for g in gap_tuples)
            if gap_after:
                # A later oversized gap proves this run is not the trailing stream record. Keep the
                # partial run and gap in this page and advance the cursor; never roll back over a gap.
                deferred_start = None
            elif hit_cap:
                run_entries = [(s, raw) for s, raw in raw_entries if s >= deferred_start]
                if run_entries:
                    info0 = _assistant_record_info(run_entries[0][1])
                    builder = _new_assistant_builder(info0[0])
                    builder["tool_names"] = tool_names
                    builder["file_id"] = str(file_id or "")
                    builder["start_offset"] = deferred_start
                    builder["message_id"] = info0[1]
                    for _s, raw in run_entries:
                        info_r = _assistant_record_info(raw)
                        if info_r and info_r[1] == builder["message_id"]:
                            _assistant_builder_add_record(builder, info_r[0])
                    builder["next_offset"] = pos
                    events = _capped_events(
                        _assistant_builder_events(builder, tool_names), deferred_start, pos
                    )
                    progressive.extend((ev, deferred_start, pos) for ev in events)
                    pending_checkpoint = (pos, builder)
                    raw_entries = [(s, raw) for s, raw in raw_entries if s < deferred_start]
                    deferred_start = None
                else:
                    raw_entries = [(s, raw) for s, raw in raw_entries if s < deferred_start]
            else:
                # EOF/approval page: emit the reconstructed partial run immediately (browser replaces
                # same-id revisions as chunks grow) while pinning endOffset at the run start so the
                # next poll re-reads and reconstructs the whole run from its beginning.
                run_entries = [(s, raw) for s, raw in raw_entries if s >= deferred_start]
                if run_entries:
                    info0 = _assistant_record_info(run_entries[0][1])
                    builder = _new_assistant_builder(info0[0])
                    builder["tool_names"] = tool_names
                    for _s, raw in run_entries:
                        info_r = _assistant_record_info(raw)
                        if info_r and info_r[1] == builder["message_id"]:
                            _assistant_builder_add_record(builder, info_r[0])
                    events = _capped_events(
                        _assistant_builder_events(builder, tool_names), deferred_start, pos
                    )
                    progressive.extend((ev, deferred_start, pos) for ev in events)
                raw_entries = [(s, raw) for s, raw in raw_entries if s < deferred_start]
    normalized = _normalize_lines(raw_entries, stream_key) if raw_entries else []
    entries = normalized + gap_tuples + progressive
    entries.sort(key=lambda row: (row[1], row[2]))
    if not entries:
        end_at = deferred_start if deferred_start is not None else pos
        return {"events": [], "startOffset": after, "endOffset": end_at,
                "hasNewer": (deferred_start is None) and (pos < size) and not torn_tail, "reset": False}
    trimmed = _trim_events_by_line(entries, max_events, keep_tail=False)
    end_offset = trimmed[-1][2]  # end of last returned record (includes its newline)
    if deferred_start is not None:
        end_offset = min(end_offset, deferred_start)
    more_entries = len(trimmed) < len(entries)
    has_newer = more_entries or ((deferred_start is None) and (end_offset < size) and not torn_tail)
    final_end = min(end_offset, size)
    if pending_checkpoint is not None and final_end >= pending_checkpoint[0]:
        _store_run_checkpoint(run_key, pending_checkpoint[0], pending_checkpoint[1])
    return {"events": [e for e, _s, _e in trimmed], "startOffset": after,
            "endOffset": final_end, "hasNewer": has_newer, "reset": False}

def _line_start_at_or_before(path, pos):
    """Bounded start of the line containing byte `pos`, or None when the line exceeds the scan cap."""
    if pos <= 0:
        return 0
    with open(path, "rb") as fh:
        fh.seek(pos - 1)
        if fh.read(1) == b"\n":
            return pos
    lower = max(0, pos - MAX_LINE_SCAN_BYTES)
    scan = pos
    while scan > lower:
        base = max(lower, scan - 65536)
        data = _read_at(path, base, scan - base)
        idx = data.rfind(b"\n")
        if idx >= 0:
            return base + idx + 1
        scan = base
    return None


def _read_line_at(path, offset, size=None, limit=MAX_LINE_SCAN_BYTES):
    if size is None:
        size = os.path.getsize(path)
    pos = offset
    chunks = []
    total = 0
    while pos < size and total < limit:
        block = _read_at(path, pos, min(65536, min(limit - total, size - pos)))
        if not block:
            break
        idx = block.find(b"\n")
        if idx >= 0:
            chunks.append(block[:idx])
            return b"".join(chunks), pos + idx + 1
        chunks.append(block)
        pos += len(block)
        total += len(block)
    return None, None


def _assistant_run_start_before(path, start, max_back=MAX_RUN_BACK_BYTES, size=None):
    """If the line at `start` is part of an assistant message run, walk back to the run's first line."""
    if start <= 0:
        return start
    if size is None:
        size = os.path.getsize(path)
    size = int(size)
    line, _next = _read_line_at(path, start, size)
    info = _assistant_record_info(line) if line is not None else None
    if not info:
        return start
    message_id = info[1]
    window_start = max(0, start - max_back)
    chunk = _read_at(path, window_start, start - window_start)
    entries, _consumed = _split_complete_lines(chunk, window_start)
    current = start
    for offset, raw in reversed(entries):
        info2 = _assistant_record_info(raw)
        if info2 and info2[1] == message_id:
            current = offset
        else:
            break
    return current


def _previous_line_start(path, line_start, limit=MAX_LINE_SCAN_BYTES):
    """Start of the line immediately before `line_start` (which must be a line start), or None when
    that previous line exceeds the bounded backward scan."""
    if line_start <= 0:
        return None
    end = int(line_start) - 1  # the newline terminating the previous line
    lower = max(0, end - limit)
    scan = end
    while scan > lower:
        base = max(lower, scan - 65536)
        data = _read_at(path, base, scan - base)
        idx = data.rfind(b"\n")
        if idx >= 0:
            return base + idx + 1
        scan = base
    if lower == 0:
        return 0
    return None


def _validated_assistant_run_start(path, start, max_back=None, size=None):
    """Walk back to the first record of the assistant message containing `start`, or None when that
    boundary is beyond max_back (or a line cannot be read). Never returns an unvalidated partial start."""
    if start <= 0:
        return None
    if max_back is None:
        max_back = MAX_RUN_BACK_BYTES
    if size is None:
        size = os.path.getsize(path)
    size = int(size)
    line, _next = _read_line_at(path, start, size)
    info = _assistant_record_info(line) if line is not None else None
    if not info:
        return None
    message_id = info[1]
    current = int(start)
    while current > 0:
        prev_start = _previous_line_start(path, current)
        if prev_start is None or prev_start >= current:
            return None
        prev_line, _n = _read_line_at(path, prev_start, size)
        if prev_line is None:
            return None
        info2 = _assistant_record_info(prev_line)
        if info2 and info2[1] == message_id:
            # Charge the backward budget only for actual continuation records of this message.
            if int(start) - prev_start > max_back:
                return None
            current = prev_start
            continue
        # The immediately preceding record is a different record (even if very large, e.g. a tool
        # result): `current` is a validated run start and the distance does not matter.
        return current
    return 0


def _read_before(path, stream_key, before, max_bytes=MAX_PAGE_BYTES, max_events=MAX_PAGE_EVENTS, size=None):
    if size is None:
        size = os.path.getsize(path)
    size = int(size)
    if before <= 0:
        return {"events": [], "startOffset": 0, "endOffset": 0, "hasOlder": False, "reset": False}
    before = min(before, size)
    raw_start = max(0, before - max_bytes)
    skipped = None
    start = _line_start_at_or_before(path, raw_start)
    if start is None:
        start = raw_start
        chunk = _read_at(path, start, before - start)
        first_nl = chunk.find(b"\n")
        if first_nl < 0:
            gap = _gap_event(start, before - start, "partial/oversized")
            return {"events": [gap], "startOffset": start, "endOffset": before,
                    "hasOlder": start > 0, "reset": False}
        skipped_len = first_nl + 1
        skipped = (start, start + skipped_len)
        start = start + skipped_len
        entries, consumed = _split_complete_lines(chunk[skipped_len:], start)
        end_offset = start + consumed
    else:
        run_start = _assistant_run_start_before(path, start, size=size)
        if run_start < start:
            start = run_start
        chunk = _read_at(path, start, before - start)
        entries, consumed = _split_complete_lines(chunk, start)
        end_offset = start + consumed
    normalized = _normalize_lines(entries, stream_key)
    if skipped:
        normalized.insert(0, (_gap_event(skipped[0], skipped[1] - skipped[0], "partial/oversized"),
                              skipped[0], skipped[1]))
    normalized = _trim_events_by_line(normalized, max_events, keep_tail=True)
    if not normalized:
        return {"events": [], "startOffset": start, "endOffset": end_offset,
                "hasOlder": start > 0, "reset": False}
    start_offset = normalized[0][1]
    return {"events": [e for e, _s, _e in normalized], "startOffset": start_offset,
            "endOffset": end_offset, "hasOlder": start_offset > 0, "reset": False}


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
_OVERSIZED_SKIP = {}  # (streamKey, fileId, lineStart) -> resumable scan cursor while skipping a huge line
_ASSIST_RUNS = {}  # (streamKey, fileId) -> {nextOffset: immutable builder checkpoint}
_ASSIST_RUN_BYTES = {}  # (streamKey, fileId) -> {nextOffset: retained bytes}
_ASSIST_RUN_TOTAL_BYTES = 0
MAX_RUN_CHECKPOINTS = 32
MAX_RUN_KEYS = 256
MAX_RUN_CHECKPOINT_BYTES = 4 * 1024 * 1024   # retained bytes for one (stream,file) key
MAX_RUN_RETAINED_BYTES = 16 * 1024 * 1024    # retained bytes across all keys


def _checkpoint_size(snap):
    try:
        return len(json.dumps(snap, separators=(",", ":"), ensure_ascii=False).encode("utf-8", "replace"))
    except Exception:
        try:
            return len(str(snap).encode("utf-8", "replace"))
        except Exception:
            return 0


def _drop_run_checkpoint(key, offset):
    global _ASSIST_RUN_TOTAL_BYTES
    snaps = _ASSIST_RUNS.get(key)
    if not snaps or offset not in snaps:
        return
    snaps.pop(offset, None)
    sizes = _ASSIST_RUN_BYTES.get(key) or {}
    old = int(sizes.pop(offset, 0) or 0)
    _ASSIST_RUN_TOTAL_BYTES = max(0, _ASSIST_RUN_TOTAL_BYTES - old)
    if not snaps:
        _ASSIST_RUNS.pop(key, None)
        _ASSIST_RUN_BYTES.pop(key, None)
    elif not sizes:
        _ASSIST_RUN_BYTES.pop(key, None)


def _store_run_checkpoint(key, offset, builder):
    """Store an immutable checkpoint bounded by count AND retained bytes, across keys.

    Eviction never fabricates continuity: a missing checkpoint is handled by _read_after rebuilding
    from a validated run start or returning an explicit reset/gap.
    """
    global _ASSIST_RUN_TOTAL_BYTES
    key = (str(key[0] or ""), str(key[1] or ""))
    snap = copy.deepcopy(builder)
    snap.pop("tool_names", None)
    snap["next_offset"] = int(offset)
    size = _checkpoint_size(snap)
    if size <= 0 or size > MAX_RUN_CHECKPOINT_BYTES:
        return None
    if key not in _ASSIST_RUNS and len(_ASSIST_RUNS) >= MAX_RUN_KEYS:
        while _ASSIST_RUNS and len(_ASSIST_RUNS) >= MAX_RUN_KEYS:
            old_key = next(iter(_ASSIST_RUNS))
            for old_off in list(_ASSIST_RUNS.get(old_key, {}).keys()):
                _drop_run_checkpoint(old_key, old_off)
            if old_key in _ASSIST_RUNS:
                _drop_run_checkpoint(old_key, next(iter(_ASSIST_RUNS[old_key])))
    snaps = _ASSIST_RUNS.setdefault(key, {})
    sizes = _ASSIST_RUN_BYTES.setdefault(key, {})
    if offset in snaps:
        old = int(sizes.get(offset, 0) or 0)
        _ASSIST_RUN_TOTAL_BYTES = max(0, _ASSIST_RUN_TOTAL_BYTES - old)
        sizes.pop(offset, None)
    snaps[int(offset)] = snap
    sizes[int(offset)] = size
    _ASSIST_RUN_TOTAL_BYTES += size
    while snaps and (len(snaps) > MAX_RUN_CHECKPOINTS or sum(sizes.values()) > MAX_RUN_CHECKPOINT_BYTES):
        first = next(iter(snaps))
        _drop_run_checkpoint(key, first)
        snaps = _ASSIST_RUNS.get(key) or {}
        sizes = _ASSIST_RUN_BYTES.get(key) or {}
    while _ASSIST_RUN_TOTAL_BYTES > MAX_RUN_RETAINED_BYTES:
        dropped = False
        for k2, s2 in list(_ASSIST_RUNS.items()):
            if s2:
                _drop_run_checkpoint(k2, next(iter(s2)))
                dropped = True
                break
        if not dropped:
            break
    return snap


def _clear_file_helpers(stream_key, file_id):
    """Invalidate resumable skip/run state for one stream generation (not other viewers' files/leaves)."""
    key = (str(stream_key or ""), str(file_id or ""))
    for off in list((_ASSIST_RUNS.get(key) or {}).keys()):
        _drop_run_checkpoint(key, off)
    for sk in [k for k in _OVERSIZED_SKIP if k and k[0] == stream_key and k[1] == file_id]:
        _OVERSIZED_SKIP.pop(sk, None)


def _clear_stream_helpers(stream_key):
    """Invalidate every resumable helper for a stream (kept for explicit rewrite/truncation resets)."""
    for k in list(_ASSIST_RUNS.keys()):
        if k and k[0] == stream_key:
            for off in list(_ASSIST_RUNS[k].keys()):
                _drop_run_checkpoint(k, off)
    for key in [k for k in _OVERSIZED_SKIP if k and k[0] == stream_key]:
        _OVERSIZED_SKIP.pop(key, None)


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


def handle_request(name, root_pid, options=None, config_home=None, descendants=None,
                   expected_start_token=""):
    """Entry point for the muxd `livechat` host command. Pure read-only; never raises on bad input."""
    if expected_start_token and not _process_identity_token_matches(root_pid, expected_start_token):
        return {"ok": False, "code": "stale-session",
                "detail": "registered tab process instance is gone or changed"}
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
        if reset and reason not in ("initial", "leaf-changed"):
            if reason == "file-changed" and client_gen:
                # The client cursor belonged to the old file; never discard the destination file's
                # checkpoints another viewer may be using right now.
                _clear_file_helpers(stream_key, client_gen)
            else:
                _clear_file_helpers(stream_key, file_id)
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
            return finish(_read_tail(path, stream_key, size=size), True, "leaf-changed")
        if client_gen and not gen_matches:
            return finish(_read_tail(path, stream_key, size=size), True, "file-changed")
        if after is not None and after > size:
            return finish(_read_tail(path, stream_key, size=size), True, "truncated")
        if before is not None and before > size:
            return finish(_read_tail(path, stream_key, size=size), True, "truncated")
        if cursor is not None and key_matches and gen_matches and client_key:
            expected_anchor = _cursor_anchor(path, cursor, size)
            if rewrite_suspected or client_sig != expected_anchor:
                return finish(_read_tail(path, stream_key, size=size), True, "rewritten")
            if before is not None:
                page = _read_before(path, stream_key, before, size=size)
                result = finish(page, False)
                result["hasNewer"] = result.get("endOffset", 0) < size
                return result
            if after is not None:
                page = _read_after(path, stream_key, after, size=size, file_id=file_id)
                if page is not None:
                    result = finish(page, False)
                    result["hasOlder"] = after > 0
                    return result
                return finish(_read_tail(path, stream_key, size=size), True, "truncated")
        reason = "rewritten" if cursor is not None else "initial"
        return finish(_read_tail(path, stream_key, size=size), True, reason)
    except Exception as error:
        return {"ok": False, "code": "read-error", "detail": str(error)[:200]}


# ---- test aid ------------------------------------------------------------------------------------

def reset_caches():
    global _ASSIST_RUN_TOTAL_BYTES
    _TOOL_NAMES.clear()
    _STREAM_SEEN.clear()
    _OVERSIZED_SKIP.clear()
    _ASSIST_RUNS.clear()
    _ASSIST_RUN_BYTES.clear()
    _ASSIST_RUN_TOTAL_BYTES = 0
