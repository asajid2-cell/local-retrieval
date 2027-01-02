# muxd — PC-local terminal session host for the multiplex.
#
# THE POINT: the agent's console must be owned by THIS machine, not by an
# ssh pipe from the VPS. muxd owns a ConPTY per session; claude/codex live in it. Wi-Fi drops,
# VPS reboots, relay deploys — the agent never notices; viewers just reattach. muxd dials OUT
# to the VPS relay (no inbound port on the PC) and multiplexes all sessions over one WebSocket.
#
# Protocol (JSON text frames over ws):
#   muxd -> relay:  hello{host,sessions} . sessions{list} . o{s,d:b64} . sb{s,d:b64} . killed{s} . pong
#   relay -> muxd:  create{s,rid,cols,rows,relaunch,heal} . i{s,d:b64} . resize{s,cols,rows} .
#                    kill{s} . rename{s,to} . heal{s,on} . tail{s,rid,lines} . sb{s} . ping
#
# State: sessions.json manifest (resume commands) -> muxd restart / PC reboot lists unarmed sessions
# as dormant placeholders. Only sessions explicitly armed with heal auto-start.
import asyncio, base64, collections, ctypes, gc, glob, hashlib, json, os, queue, re, socket, ssl, subprocess, sys, tempfile, threading, time, traceback, urllib.parse
import concurrent.futures
from ctypes import wintypes
from datetime import datetime, timedelta, timezone
import faulthandler
from profile import PROFILE, ProfileError
from winpty import PtyProcess
import host_input_intent
import live_chat

HOME = os.path.expanduser("~")
# PROFILE is the only source of muxd resource identity. In particular, non-production profiles
# never derive state from HOME or silently reuse the production runtime directory.
DIR = PROFILE.state_root
if PROFILE.name != "production":
    os.environ["CODEX_HOME"] = os.path.join(DIR, "codex")
    os.environ["CLAUDE_CONFIG_DIR"] = os.path.join(DIR, "claude")
MANIFEST = os.path.join(DIR, "sessions.json")
LOG = os.path.join(DIR, "muxd.log")
ENVF = PROFILE.env_file
DEPLOY_FENCE = os.path.join(DIR, "deploying.flag")
# {name: {pid, cwd, alive}} — the desktop app reads this to link a live claude/codex process to its mux
# TAB by walking the process's ancestor pids to a shell pid here (deterministic; no folder guessing). Lets
# a shell-launched agent be added to a collection / relaunched by its real chat id.
LIVE_TABS = os.path.join(DIR, "live-tabs.json")

try: faulthandler.enable(open(os.path.join(DIR, "muxd.crash"), "a"))
except Exception: pass

def _validate_profile_argument():
    if "--profile" not in sys.argv:
        if PROFILE.name != "production":
            raise ProfileError("non-production muxd must carry its profile identity in --profile")
        return
    index = sys.argv.index("--profile")
    if index + 1 >= len(sys.argv) or sys.argv[index + 1] != PROFILE.name:
        raise ProfileError("--profile does not match MUXD_PROFILE")


_validate_profile_argument()
PROFILE_ID = PROFILE.name
# Production keeps its historical host identity; a profile advertises its own explicit identity.
HOST_IDENTITY = (os.environ.get("COMPUTERNAME", "pc") if PROFILE.name == "production"
                 else PROFILE.host_identity)

_DURABLE_TEMP_SEQUENCE = 0


class OwnerManifestDebouncer:
    """Keep owner-manifest durable writes OFF the read loop.

    schedule() only records the latest source and makes sure a drain task exists; it never awaits
    disk. The drain task coalesces a burst into one save per interval. flush() waits for the task to
    exit, so the final write always lands on disconnect (including a raised exit); a save scheduled
    while one is in flight is picked up by the next loop, never dropped. A failed background save is
    logged and the loop continues.
    """

    def __init__(self, save, interval=0.1, logger=None):
        self._save = save
        self._interval = interval
        self._logger = logger or log
        self._pending = None
        self._has_pending = False
        self._task = None
        self._lock = asyncio.Lock()

    async def schedule(self, source=None):
        async with self._lock:
            self._pending = source
            self._has_pending = True
            if self._task is None or self._task.done():
                self._task = asyncio.create_task(self._run())

    async def _run(self):
        while True:
            await asyncio.sleep(self._interval)
            async with self._lock:
                if not self._has_pending:
                    self._task = None
                    return
                pending = self._pending
                self._has_pending = False
            try:
                await self._save(pending)
            except Exception as error:
                self._logger(f"[manifest] background save failed: {error!r}")

    async def flush(self):
        while True:
            async with self._lock:
                task = self._task
            if task is None:
                return
            try:
                await asyncio.shield(task)
            except Exception:
                return



def deployment_fenced():
    return os.path.exists(DEPLOY_FENCE)

def _durable_checkpoint(fault, stage, path):
    if fault is not None:
        fault(stage, path)
    fault_file = os.environ.get("MUXD_TEST_PERSIST_FAULT_FILE", "")
    if not fault_file or not os.path.exists(fault_file):
        return
    try:
        with open(fault_file, encoding="utf-8") as stream:
            requested = json.load(stream)
    except Exception:
        return
    if (
        isinstance(requested, dict)
        and requested.get("stage") == stage
        and (not requested.get("file") or requested.get("file") == os.path.basename(path))
    ):
        remaining = int(requested.get("after", 0) or 0)
        if remaining > 0:
            requested["after"] = remaining - 1
            try:
                with open(fault_file, "w", encoding="utf-8") as stream:
                    json.dump(requested, stream)
            except OSError:
                pass
            return
        try:
            os.remove(fault_file)
        except OSError:
            pass
        delay_ms = max(0, int(requested.get("delayMs", 0) or 0))
        if delay_ms:
            time.sleep(delay_ms / 1000)
        if requested.get("fail", True):
            raise OSError(f"injected persistence failure at {stage} for {os.path.basename(path)}")
        return

def _replace_write_through(source, destination):
    if os.name != "nt":
        os.replace(source, destination)
        return
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    move = kernel32.MoveFileExW
    move.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD]
    move.restype = wintypes.BOOL
    flags = 0x1 | 0x8  # MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH
    if not move(source, destination, flags):
        raise ctypes.WinError(ctypes.get_last_error())

def _fsync_directory(directory):
    if os.name == "nt":
        return
    fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def _durable_commit_bytes(path, payload, fault=None):
    global _DURABLE_TEMP_SEQUENCE
    directory = os.path.dirname(path) or "."
    os.makedirs(directory, exist_ok=True)
    _DURABLE_TEMP_SEQUENCE += 1
    tmp = f"{path}.{os.getpid()}.{_DURABLE_TEMP_SEQUENCE}.tmp"
    replaced = False
    try:
        _durable_checkpoint(fault, "before_write", path)
        with open(tmp, "xb", buffering=0) as stream:
            stream.write(payload)
            _durable_checkpoint(fault, "before_file_fsync", path)
            os.fsync(stream.fileno())
        _durable_checkpoint(fault, "before_replace", path)
        _replace_write_through(tmp, path)
        replaced = True
        _durable_checkpoint(fault, "before_directory_fsync", path)
        _fsync_directory(directory)
        _durable_checkpoint(fault, "before_readback", path)
        with open(path, "rb") as stream:
            committed = stream.read()
        if committed != payload:
            raise OSError("committed state did not read back identically: " + path)
    except Exception as exc:
        exc.target = path
        exc.replaced = replaced
        exc.committed = False
        exc.mismatch = False
        exc.unknown = False
        if replaced:
            try:
                with open(path, "rb") as stream:
                    actual = stream.read()
                exc.committed = actual == payload
                exc.mismatch = not exc.committed
            except OSError as verification_error:
                exc.unknown = True
                exc.verification_error = verification_error
        raise exc
    finally:
        try:
            os.remove(tmp)
        except FileNotFoundError:
            pass

def _compare_durable_bytes(path, expected):
    try:
        with open(path, "rb") as stream:
            return "match" if stream.read() == expected else "mismatch"
    except OSError:
        return "unknown"

def durable_json_write(path, value, fault=None, backup_fault=None, retry_fault=None):
    payload = json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if os.path.exists(path):
        with open(path, "rb") as stream:
            previous = stream.read()
        try:
            _durable_commit_bytes(path + ".bak", previous, fault=backup_fault)
        except Exception as exc:
            exc.primary_committed = False
            exc.committed = False
            raise
    try:
        _durable_commit_bytes(path, payload, fault=fault)
    except Exception as exc:
        if getattr(exc, "committed", False):
            try:
                _durable_commit_bytes(path, payload, fault=retry_fault)
                return
            except Exception as retry_error:
                retry_error.first_error = exc
                comparison = _compare_durable_bytes(path, payload)
                retry_error.committed = comparison == "match"
                retry_error.mismatch = comparison == "mismatch"
                retry_error.unknown = comparison == "unknown"
                exc = retry_error
        if getattr(exc, "unknown", False):
            try:
                with open(path, "rb") as stream:
                    actual = stream.read()
                if actual == payload:
                    _durable_commit_bytes(path, payload)
                    return
                exc.unknown = False
                exc.mismatch = True
            except OSError as verification_error:
                exc.verification_error = verification_error
        backup = path + ".bak"
        if getattr(exc, "replaced", False) and getattr(exc, "mismatch", False) and os.path.exists(backup):
            try:
                with open(backup, "rb") as stream:
                    _durable_commit_bytes(path, stream.read())
                exc.recovered = True
                exc.committed = False
            except Exception as recovery_error:
                exc.recovery_error = recovery_error
        raise exc

def _decode_persisted_json(path, payload):
    try:
        return json.loads(payload.decode("utf-8"))
    except Exception as exc:
        raise OSError("invalid persisted JSON: " + path) from exc

def _validated_persisted_json(path, payload, validate):
    value = _decode_persisted_json(path, payload)
    if validate is not None and not validate(value):
        raise OSError("invalid persisted state shape: " + path)
    return value

def durable_json_load(path, fallback, validate=None):
    if os.path.exists(path):
        try:
            with open(path, "rb") as stream:
                return _validated_persisted_json(path, stream.read(), validate)
        except OSError as primary_error:
            backup = path + ".bak"
            if not os.path.exists(backup):
                raise primary_error
            with open(backup, "rb") as stream:
                backup_payload = stream.read()
            restored = _validated_persisted_json(backup, backup_payload, validate)
            _durable_commit_bytes(path, backup_payload)
            return restored
    backup = path + ".bak"
    if os.path.exists(backup):
        with open(backup, "rb") as stream:
            backup_payload = stream.read()
        restored = _validated_persisted_json(backup, backup_payload, validate)
        _durable_commit_bytes(path, backup_payload)
        return restored
    return fallback

# ---- SINGLE-OWNER GATE ---------------------------------------------------------------------------
# A session's transcript is safe ONLY while exactly one live agent owns it. Two live processes on the
# same session id is what silently freezes/truncates a Claude conversation. muxd must therefore NEVER
# resume a session id that is already alive somewhere else on this PC — not on boot-arm, not on
# self-heal, not on an explicit create. These helpers answer "is this id live right now?" from ground
# truth (Claude's own per-process registry + live agent command lines), so muxd can refuse a duplicate.

def _pid_alive(pid):
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 0:
        return False
    try:
        k32 = ctypes.windll.kernel32
        h = k32.OpenProcess(0x1000, False, pid)   # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return False
        code = ctypes.c_ulong()
        k32.GetExitCodeProcess(h, ctypes.byref(code))
        k32.CloseHandle(h)
        return code.value == 259                   # STILL_ACTIVE
    except Exception:
        return False

def _process_start_token(pid):
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return ""
    if pid <= 0 or os.name != "nt":
        return ""
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        open_process = kernel32.OpenProcess
        open_process.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        open_process.restype = wintypes.HANDLE
        get_process_times = kernel32.GetProcessTimes
        get_process_times.argtypes = [
            wintypes.HANDLE,
            ctypes.POINTER(wintypes.FILETIME),
            ctypes.POINTER(wintypes.FILETIME),
            ctypes.POINTER(wintypes.FILETIME),
            ctypes.POINTER(wintypes.FILETIME),
        ]
        get_process_times.restype = wintypes.BOOL
        close_handle = kernel32.CloseHandle
        close_handle.argtypes = [wintypes.HANDLE]
        close_handle.restype = wintypes.BOOL
        handle = open_process(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return ""
        try:
            created = wintypes.FILETIME()
            exited = wintypes.FILETIME()
            kernel = wintypes.FILETIME()
            user = wintypes.FILETIME()
            if not get_process_times(
                handle,
                ctypes.byref(created),
                ctypes.byref(exited),
                ctypes.byref(kernel),
                ctypes.byref(user),
            ):
                return ""
            value = (int(created.dwHighDateTime) << 32) | int(created.dwLowDateTime)
            return f"{value:016x}"
        finally:
            close_handle(handle)
    except Exception:
        return ""

def _same_process_instance(pid, expected_start_token):
    expected = str(expected_start_token or "")
    return bool(expected) and _pid_alive(pid) and _process_start_token(pid) == expected

CLAUDE_REGISTRY_START_TOLERANCE_MS = 2000
WINDOWS_EPOCH_OFFSET_100NS = 116444736000000000

def _process_start_time_ms(pid):
    token = _process_start_token(pid)
    if not token:
        return 0
    try:
        value = int(token, 16) - WINDOWS_EPOCH_OFFSET_100NS
    except (TypeError, ValueError):
        return 0
    return value // 10000 if value > 0 else 0

def _terminate_process_instance(pid, expected_start_token, timeout=3):
    """Terminate exactly one Windows process instance, fenced by its creation time."""
    if os.name != "nt":
        return False, "process-instance termination is Windows-specific"
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return True, "no process recorded"
    expected = str(expected_start_token or "")
    if pid <= 0 or not expected:
        return True, "no process instance recorded"
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    open_process = kernel32.OpenProcess
    open_process.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    open_process.restype = wintypes.HANDLE
    get_process_times = kernel32.GetProcessTimes
    get_process_times.argtypes = [
        wintypes.HANDLE,
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
    ]
    get_process_times.restype = wintypes.BOOL
    terminate_process = kernel32.TerminateProcess
    terminate_process.argtypes = [wintypes.HANDLE, wintypes.UINT]
    terminate_process.restype = wintypes.BOOL
    wait_for_single = kernel32.WaitForSingleObject
    wait_for_single.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    wait_for_single.restype = wintypes.DWORD
    close_handle = kernel32.CloseHandle
    close_handle.argtypes = [wintypes.HANDLE]
    close_handle.restype = wintypes.BOOL
    rights = 0x0001 | 0x1000 | 0x00100000  # TERMINATE | QUERY_LIMITED_INFORMATION | SYNCHRONIZE
    handle = open_process(rights, False, pid)
    if not handle:
        error = ctypes.get_last_error()
        if error == 87:  # ERROR_INVALID_PARAMETER: PID no longer exists
            return True, "process already exited"
        return False, f"could not open process {pid} for fenced termination (winerror={error})"
    try:
        created = wintypes.FILETIME()
        exited = wintypes.FILETIME()
        kernel = wintypes.FILETIME()
        user = wintypes.FILETIME()
        if not get_process_times(
            handle,
            ctypes.byref(created),
            ctypes.byref(exited),
            ctypes.byref(kernel),
            ctypes.byref(user),
        ):
            return False, f"could not verify process {pid} creation time (winerror={ctypes.get_last_error()})"
        actual_value = (int(created.dwHighDateTime) << 32) | int(created.dwLowDateTime)
        if f"{actual_value:016x}" != expected:
            return True, "PID now refers to a different process instance"
        initial_wait = int(wait_for_single(handle, 0))
        if initial_wait == 0:  # WAIT_OBJECT_0
            return True, "process already exited"
        if initial_wait == 0xFFFFFFFF:  # WAIT_FAILED
            return False, f"could not query process {pid} state (winerror={ctypes.get_last_error()})"
        if initial_wait != 258:  # WAIT_TIMEOUT
            return False, f"unexpected wait result for process {pid} (result={initial_wait})"
        if not terminate_process(handle, 1):
            if wait_for_single(handle, 0) == 0:
                return True, "process exited"
            return False, f"could not terminate process {pid} (winerror={ctypes.get_last_error()})"
        wait_ms = max(100, min(0xFFFFFFFE, int(max(0.1, timeout) * 1000)))
        wait_result = int(wait_for_single(handle, wait_ms))
        if wait_result == 0:
            return True, "process exited"
        if wait_result == 258:  # WAIT_TIMEOUT
            return False, f"process {pid} is still alive after termination"
        return False, f"could not wait for process {pid} termination (result={wait_result})"
    finally:
        close_handle(handle)

def _terminate_adopted_process_tree(pid, expected_start_token):
    """Terminate an adopted process and pinned verified descendants."""
    if os.name != "nt":
        return False, "adopted process-tree termination is Windows-specific"
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return True, "no process recorded"
    expected = str(expected_start_token or "")
    if pid <= 0 or not expected:
        return True, "no process instance recorded"
    if not _same_process_instance(pid, expected):
        return True, "PID no longer refers to the adopted process instance"

    from muxrun import AttachedChild, terminate_child_tree

    child = None
    try:
        child = AttachedChild(pid)
        if f"{child.creation_time():016x}" != expected:
            return True, "PID now refers to a different process instance"
        if not terminate_child_tree(child):
            return False, f"adopted process tree rooted at {pid} is still alive after termination"
        return True, "adopted process tree exited"
    except Exception as error:
        return False, f"could not terminate adopted process tree {pid}: {error}"
    finally:
        if child is not None:
            try:
                child.close()
            except Exception:
                pass

_CONPTY_SPAWN_LOCK = threading.Lock()
_CONPTY_HOST_EXECUTABLES = (
    "conhost.exe",
    "openconsole.exe",
    "winpty-agent.exe",
)
_ORPHANED_CONPTY_LOCK = threading.Lock()
_ORPHANED_CONPTY_HOSTS = {}
_PENDING_CONPTY_BASELINES = {}
# Baselines the reaper gave up on. Diagnostic only: nothing reads this to make a decision, so a
# quarantine that can never resolve degrades into a log line instead of wedging every future spawn.
_ABANDONED_CONPTY_BASELINES = []
CONPTY_ABANDONED_BASELINE_LIMIT = 16
CONPTY_CUSTODY_TTL = float(os.environ.get("MUXD_CONPTY_CUSTODY_TTL", "300"))
CONPTY_QUARANTINE_TTL = float(os.environ.get("MUXD_CONPTY_QUARANTINE_TTL", "60"))
CONPTY_QUARANTINE_MAX_ATTEMPTS = 5
# Last emission of each recurring "still pending" line, so unchanged state stops narrating
# itself every reap. One slot PER KIND, not one shared slot: both lines can fire inside the
# same reap pass with different signatures, and a single slot would see them alternate and
# never suppress anything. Transition lines (abandoning / quarantine expired) never come here.
_LAST_CUSTODY_EMISSION = {
    "discovery": {"sig": None, "at": 0.0, "repeats": 0},
    "cleanup": {"sig": None, "at": 0.0, "repeats": 0},
}
CONPTY_EMISSION_INTERVAL = 60.0
CONPTY_REAPER_INTERVAL = 5.0
CONPTY_REAPER_MAX_INTERVAL = 30.0

def _custody_record(reason, now=None):
    stamp = time.monotonic() if now is None else float(now)
    return {
        "reason": str(reason or ""),
        "first_seen": stamp,
        "last_attempt": stamp,
        "attempts": 0,
    }

def _custody_age(record, now=None):
    stamp = time.monotonic() if now is None else float(now)
    return max(0.0, stamp - float(record.get("first_seen", stamp)))

def _custody_touch(record, now=None):
    stamp = time.monotonic() if now is None else float(now)
    record["attempts"] = int(record.get("attempts", 0)) + 1
    record["last_attempt"] = stamp
    return record

def _custody_emission_signature(retained=(), failures=()):
    """The observable custody state a 'still pending' line is reporting on. Two passes that
    produce the same signature are saying the same thing, so only the first needs to speak."""
    with _ORPHANED_CONPTY_LOCK:
        pending = tuple(sorted(_PENDING_CONPTY_BASELINES))
    return (tuple(sorted(retained)), tuple(failures), pending)

def _emit_custody_pending(kind, signature, message, now=None):
    """Log a recurring custody line only when its state changed, or once per
    CONPTY_EMISSION_INTERVAL while it has not — a permanently stuck record then reports once a
    minute instead of 720 times an hour. Suppressed repeats are counted onto the next line."""
    slot = _LAST_CUSTODY_EMISSION[kind]
    stamp = time.monotonic() if now is None else float(now)
    if slot["sig"] == signature and stamp - float(slot["at"]) < CONPTY_EMISSION_INTERVAL:
        slot["repeats"] = int(slot.get("repeats", 0)) + 1
        return False
    repeats = int(slot.get("repeats", 0))
    slot["sig"] = signature
    slot["at"] = stamp
    slot["repeats"] = 0
    log(f"{message} (repeated {repeats}x)" if repeats else message)
    return True

def _reaper_tick_signature(retained_count):
    """What the reaper tick compares between passes: a reap that changed nothing at all
    produces an identical signature, including the count it still holds."""
    with _ORPHANED_CONPTY_LOCK:
        hosts = tuple(sorted(_ORPHANED_CONPTY_HOSTS))
        pending = tuple(sorted(_PENDING_CONPTY_BASELINES))
    return (int(retained_count), hosts, pending)

def _reaper_backoff(prev_sig, sig, prev_delay):
    """Sleep before the next reap. Any progress — a changed signature, a newly retained
    record — snaps back to CONPTY_REAPER_INTERVAL; a reap that moved nothing doubles toward
    CONPTY_REAPER_MAX_INTERVAL so a hopeless record cannot spin the executor every 5s."""
    if prev_sig is None or sig != prev_sig:
        return CONPTY_REAPER_INTERVAL
    delay = float(prev_delay or CONPTY_REAPER_INTERVAL)
    return min(CONPTY_REAPER_MAX_INTERVAL, max(CONPTY_REAPER_INTERVAL, delay * 2.0))

def _direct_child_pids(parent_pid, executable_name=""):
    if os.name != "nt":
        return set()
    # Process-tree operations must not act on a cached snapshot: a host/child recorded there may
    # have already exited (dead PIDs, missed new children). Agent-truth reads keep the short TTL.
    rows = _process_rows(
        wait_timeout=PROCESS_SNAPSHOT_HELPER_TIMEOUT + PROCESS_SNAPSHOT_KILL_WAIT,
        max_age=0.0,
    )
    if rows is None:
        raise OSError("process snapshot unavailable")
    try:
        parent = int(parent_pid)
    except (TypeError, ValueError):
        return set()
    wanted = str(executable_name or "").lower()
    return {
        int(pid)
        for pid, parent_id, exe in rows
        if int(parent_id) == parent and (not wanted or str(exe).lower() == wanted)
    }


def _conpty_host_pids(parent_pid):
    if os.name != "nt":
        return set()
    rows = _process_rows(
        wait_timeout=PROCESS_SNAPSHOT_HELPER_TIMEOUT + PROCESS_SNAPSHOT_KILL_WAIT,
        max_age=0.0,
    )
    if rows is None:
        raise OSError("process snapshot unavailable")
    try:
        parent = int(parent_pid)
    except (TypeError, ValueError):
        return set()
    wanted = {str(name).lower() for name in _CONPTY_HOST_EXECUTABLES}
    return {
        int(pid)
        for pid, parent_id, exe in rows
        if int(parent_id) == parent and str(exe).lower() in wanted
    }

def _conpty_host_process_records(parent_pid):
    records = {}
    for pid in _conpty_host_pids(parent_pid):
        start_token = _process_start_token(pid)
        if not start_token:
            raise OSError(f"could not capture creation token for ConPTY host process {pid}")
        records[pid] = start_token
    return records

def _new_conpty_host_processes(previous_records, timeout=1.0):
    deadline = time.monotonic() + max(0.0, timeout)
    owned = []
    last_error = None
    while True:
        try:
            current = _conpty_host_process_records(os.getpid())
            owned = [
                (pid, start_token)
                for pid, start_token in sorted(current.items())
                if (previous_records or {}).get(pid) != start_token
            ]
            last_error = None
        except OSError as error:
            last_error = error
            owned = []
        if owned or time.monotonic() >= deadline:
            break
        time.sleep(0.01)
    if last_error is not None:
        raise last_error
    return owned

def _terminate_pid_tree(pid, timeout=12):
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return True, "no process recorded"
    if pid <= 0 or not _pid_alive(pid):
        return True, "process already exited"
    try:
        subprocess.run(
            ["taskkill.exe", "/PID", str(pid), "/T", "/F"],
            timeout=max(2, int(timeout)),
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except Exception:
        pass
    deadline = time.monotonic() + max(0.1, timeout)
    while _pid_alive(pid) and time.monotonic() < deadline:
        time.sleep(0.05)
    if _pid_alive(pid):
        return False, f"process {pid} is still alive after termination"
    return True, "process exited"

def _release_pty_resources(pty, deadline=None):
    """Close pywinpty transport and release the native pseudoconsole handle."""
    if pty is None:
        return
    cleanup_lock = getattr(pty, "_muxd_cleanup_lock", None)
    if cleanup_lock is None:
        cleanup_lock = threading.Lock()
        try:
            pty._muxd_cleanup_lock = cleanup_lock
        except Exception:
            pass
    with cleanup_lock:
        if getattr(pty, "_muxd_cleanup_done", False):
            return
        native = getattr(pty, "pty", None)
        try:
            if native is not None:
                native.cancel_io()
        except Exception:
            pass
        for attribute in ("fileobj", "_server"):
            resource = getattr(pty, attribute, None)
            if resource is None:
                continue
            try:
                resource.close()
            except Exception:
                pass
        reader = getattr(pty, "_thread", None)
        if reader is not None and reader is not threading.current_thread():
            try:
                join_timeout = 2
                if deadline is not None:
                    join_timeout = max(0.0, min(join_timeout, deadline - time.monotonic()))
                reader.join(timeout=join_timeout)
            except Exception:
                pass
            if reader.is_alive():
                log("[conpty] pywinpty reader did not exit during resource cleanup")
        try:
            pty.fd = -1
            pty.closed = True
            pty._thread = None
            pty.pty = None
            pty._muxd_cleanup_done = True
        except Exception:
            pass
        native = None
        gc.collect()

def _terminate_conhost_records(owned, timeout=3):
    retained = []
    failures = []
    deadline = time.monotonic() + max(0.1, timeout)
    for pid, start_token in owned:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            retained.append((pid, start_token))
            failures.append("ConPTY host cleanup deadline expired")
            continue
        stopped, detail = _terminate_process_instance(
            pid,
            start_token,
            timeout=remaining,
        )
        if not stopped:
            retained.append((pid, start_token))
            failures.append(detail)
    return retained, failures

def _retain_orphaned_conpty_hosts(owned, reason):
    records = list(owned or ())
    if not records:
        return
    with _ORPHANED_CONPTY_LOCK:
        for pid, start_token in records:
            key = (int(pid), str(start_token))
            # An already-custodied host keeps its original first_seen and first reason:
            # re-retaining must not reset the age clock a later GC pass reads.
            if key not in _ORPHANED_CONPTY_HOSTS:
                _ORPHANED_CONPTY_HOSTS[key] = _custody_record(reason)
    log(f"[conpty] retained {len(records)} orphan host record(s) for supervised cleanup: {reason}")

def _retain_pending_conpty_baseline(records, reason):
    baseline = tuple(sorted((int(pid), str(token)) for pid, token in (records or {}).items()))
    with _ORPHANED_CONPTY_LOCK:
        if baseline not in _PENDING_CONPTY_BASELINES:
            _PENDING_CONPTY_BASELINES[baseline] = _custody_record(reason)
    log(f"[conpty] quarantined new PTY spawns pending orphan discovery: {reason}")

def _reap_orphaned_conpty_hosts(timeout=5):
    with _CONPTY_SPAWN_LOCK:
        with _ORPHANED_CONPTY_LOCK:
            pending_baselines = list(_PENDING_CONPTY_BASELINES.items())
        for baseline_key, baseline_record in pending_baselines:
            reason = baseline_record["reason"]
            try:
                discovered = _new_conpty_host_processes(
                    dict(baseline_key),
                    timeout=min(1.0, max(0.1, timeout)),
                )
            except OSError as error:
                # Enumeration failed again — the same fault that created this baseline. Age it, and
                # once it is hopeless drop it so spawns resume; a leaked host beats a dead daemon.
                _custody_touch(baseline_record)
                age = _custody_age(baseline_record)
                attempts = int(baseline_record.get("attempts", 0))
                if age > CONPTY_QUARANTINE_TTL or attempts >= CONPTY_QUARANTINE_MAX_ATTEMPTS:
                    with _ORPHANED_CONPTY_LOCK:
                        _PENDING_CONPTY_BASELINES.pop(baseline_key, None)
                        _ABANDONED_CONPTY_BASELINES.append({
                            "baseline": baseline_key,
                            "reason": reason,
                            "age": age,
                            "attempts": attempts,
                            "error": str(error),
                        })
                        del _ABANDONED_CONPTY_BASELINES[:-CONPTY_ABANDONED_BASELINE_LIMIT]
                    log(
                        f"[conpty] quarantine expired after {age:.1f}s / {attempts} attempt(s), "
                        f"resuming spawns (orphan hosts may have leaked): {reason}"
                    )
                    continue
                _emit_custody_pending(
                    "discovery",
                    _custody_emission_signature(failures=(str(error),)),
                    f"[conpty] orphan discovery still pending: {error}",
                )
                continue
            with _ORPHANED_CONPTY_LOCK:
                _PENDING_CONPTY_BASELINES.pop(baseline_key, None)
            _retain_orphaned_conpty_hosts(discovered, reason)
        with _ORPHANED_CONPTY_LOCK:
            records = list(_ORPHANED_CONPTY_HOSTS)
    # Partition before terminating: a custody record must never outlive its subject.
    # The _same_process_instance probes call into Win32, so they run OUTSIDE the lock.
    live = []
    dormant = []
    abandoned = []
    for key in records:
        pid, start_token = key
        if not _same_process_instance(int(pid), start_token):
            # Dead pid, or the pid was recycled onto an unrelated process. Either way
            # there is nothing of ours left to kill — dropping is not a failure.
            dormant.append(key)
            continue
        with _ORPHANED_CONPTY_LOCK:
            record = _ORPHANED_CONPTY_HOSTS.get(key)
        if record is None:
            continue
        age = _custody_age(record)
        if age > CONPTY_CUSTODY_TTL:
            abandoned.append((key, record, age))
            continue
        live.append(key)
    if dormant or abandoned:
        with _ORPHANED_CONPTY_LOCK:
            for key in dormant:
                _ORPHANED_CONPTY_HOSTS.pop(key, None)
            for key, _record, _age in abandoned:
                _ORPHANED_CONPTY_HOSTS.pop(key, None)
    for key, record, age in abandoned:
        log(
            f"[conpty] abandoning orphan host record pid={key[0]} after {age:.1f}s"
            f" / {int(record.get('attempts', 0))} attempt(s): {record['reason']}"
        )
    if live:
        retained, failures = _terminate_conhost_records(live, timeout=timeout)
    else:
        retained, failures = [], []
    retained_set = set(retained)
    with _ORPHANED_CONPTY_LOCK:
        for key in live:
            if key not in retained_set:
                _ORPHANED_CONPTY_HOSTS.pop(key, None)
                continue
            record = _ORPHANED_CONPTY_HOSTS.get(key)
            if record is not None:
                _custody_touch(record)
    if failures:
        _emit_custody_pending(
            "cleanup",
            _custody_emission_signature(retained, failures),
            f"[conpty] supervised orphan cleanup still pending: {'; '.join(failures)}",
        )
    return len(retained)

def _release_pty_conhosts(pty, session_name="?", timeout=3):
    lock = getattr(pty, "_muxd_conhost_lock", None)
    if lock is None:
        return True
    with lock:
        deadline = time.monotonic() + max(0.1, timeout)
        retained = list(getattr(pty, "_muxd_conhost_processes", ()) or ())
        failures = []
        while retained:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                failures = ["ConPTY host cleanup deadline expired"]
                break
            retained, failures = _terminate_conhost_records(
                retained,
                timeout=remaining,
            )
            pty._muxd_conhost_processes = retained
            if not retained:
                return True
            # A ConPTY host can outlive its PTY briefly after the exact child has
            # exited. Retry the same PID/start-token custody within the caller's
            # deadline only for the known transient termination outcomes. Other
            # custody failures remain fail-closed.
            retryable = failures and all(
                "winerror=5" in detail
                or "is still alive after termination" in detail
                for detail in failures
            )
            if not retryable:
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0.1:
                break
            time.sleep(min(0.1, remaining))
    if failures:
        log(f"[{session_name}] ConPTY host cleanup failed: {'; '.join(failures)}")
        return False
    return True

def _abort_uncustodied_pty(pty, conpty_hosts_before, session_name):
    try:
        pty.terminate(force=True)
    except Exception:
        pass
    _terminate_pid_tree(int(getattr(pty, "pid", 0) or 0), timeout=3)
    _release_pty_resources(pty)
    try:
        late_hosts = _new_conpty_host_processes(conpty_hosts_before, timeout=0.2)
        retained, failures = _terminate_conhost_records(late_hosts, timeout=3)
    except OSError as error:
        _retain_pending_conpty_baseline(
            conpty_hosts_before,
            f"aborted spawn for {session_name}",
        )
        log(f"[{session_name}] could not enumerate ConPTY hosts after aborted spawn: {error}")
        return
    if retained:
        _retain_orphaned_conpty_hosts(retained, f"aborted spawn for {session_name}")
        log(f"[{session_name}] uncustodied ConPTY hosts survived abort: {'; '.join(failures)}")

def _parse_resume_id(cmd):
    cmd = cmd or ""
    m = re.search(r'--resume\s+["\']?([0-9A-Za-z][0-9A-Za-z._-]*)["\']?', cmd)   # claude --resume <id>
    if m:
        return m.group(1)
    m = re.search(r'\bresume\b(.*)', cmd)                            # codex resume [flags] <id>
    if m:
        for parts in re.findall(r'"([^"]*)"|\'([^\']*)\'|(\S+)', m.group(1)):
            tok = next((x for x in parts if x), "")
            if tok.startswith('-'):
                continue
            if tok.lower() in ("resume", "--include-non-interactive"):
                continue
            return tok
    return ""

def _agent_cmdlines_ttl():
    """Seconds a successful agent-cmdline query may be reused. Read lazily because ENV is built below."""
    try:
        return max(0.0, float(ENV.get("AGENT_CMDLINES_TTL", "1.5")))
    except (TypeError, ValueError):
        return 1.5


AGENT_CMDLINE_NAMES = {"claude.exe", "codex.exe", "node.exe"}


def _join_cmdline(parts):
    """An argv list back into one command-line string, quoting only the args that need it so a token
    containing a space stays ONE token for `_parse_resume_id`."""
    out = []
    for a in parts:
        a = str(a)
        out.append('"%s"' % a if (" " in a or "\t" in a) else a)
    return " ".join(out)


def _agent_cmdlines_psutil():
    """[(pid, cmdline)] for the agent processes, as a SYSCALL SWEEP instead of a whole `powershell.exe`.
    Returns (None, detail) when psutil cannot answer, so the caller falls back — an unavailable psutil
    and a box with no agents running must not look alike.

    Measured on this box with a fresh process, first call included: 2.3-2.5 ms to sweep the live table and
    filter to the agent names, against 385-392 ms for the powershell process the CIM query spawns. Both
    forms name the same 22 processes, and `_parse_resume_id` reads the same ids out of both, which is the
    equality that matters: a missed candidate is an unchecked resume conflict, not a slow query.
    """
    try:
        import psutil
    except Exception as e:
        return None, f"psutil unavailable: {e}"
    out = []
    try:
        for p in psutil.process_iter(["pid", "name"]):
            info = p.info or {}
            if str(info.get("name") or "").lower() not in AGENT_CMDLINE_NAMES:
                continue
            try:
                out.append((int(info.get("pid") or 0), _join_cmdline(p.cmdline() or [])))
            except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                # Exited mid-sweep, or a process this user may not read: not a candidate, since the
                # caller can only ever use an id it can identify anyway.
                continue
    except Exception as e:
        return None, f"psutil sweep failed: {e}"
    return out, ""


def _agent_cmdlines_cim():
    """The powershell/CIM form of the same query: (rows, "") or (None, detail). Kept as the fallback
    because it needs nothing installed."""
    out = []
    try:
        ps = ("Get-CimInstance Win32_Process -Filter \"Name='claude.exe' or Name='codex.exe' or Name='node.exe'\" | "
              "Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress")
        r = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps],
                           capture_output=True, text=True, timeout=15,
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if r.returncode != 0:
            return None, (r.stderr or r.stdout or "CIM process query failed").strip()
        data = json.loads(r.stdout) if r.stdout.strip() else []
        if isinstance(data, dict):
            data = [data]
        for d in data:
            try:
                out.append((int(d.get("ProcessId") or 0), d.get("CommandLine") or ""))
            except Exception:
                pass
    except Exception as e:
        return None, str(e)
    return out, ""


def _try_agent_cmdlines():
    """[(pid, cmdline)] for every live claude.exe/codex.exe/node.exe (used for codex, which has no
    registry). Best-effort: a failure just means codex-resume conflicts aren't caught this pass.

    MEMOIZED FOR A SHORT WINDOW, because this query USED to be a whole `powershell.exe` process rather
    than a syscall. Measured on this box: 1.24 s p50 per call while 118 powershell.exe processes were
    already resident. It was previously paid on EVERY call, and one session launch pays it twice:
    `reserve_launch_claim` calls `try_live_session_ids()` (muxd.py:4289) and then `acquire_launch_claim`
    calls it again (muxd.py:2014), with `acquire_launch_claim` paying a THIRD query for its own
    second-live re-check (muxd.py:2074). A create that carries a command measured 4.0 s against this
    box's live instance versus 1.2 s against an isolated instance of the same code whose claim root was
    empty — the difference is exactly the number of these queries on the path.

    THE QUERY IS NO LONGER A POWERSHELL PROCESS: it is a psutil sweep, measured at 2.3-2.5 ms against
    the CIM query's 385-392 ms, with the CIM form kept as the fallback for a box without psutil. Note what
    the memo window is and is not — at 1.5 s it is SHORTER than the gap between two human clicks, so a
    person's first resume/create still pays the query in full; what it collapses is the burst of calls
    ONE launch makes. Measured on the live instance, a resume-carrying create that missed the window
    cost 500-575 ms against a plain-shell create's 90-180 ms: a ~460 ms tax on the click, which is what
    this path removes.

    Only a SUCCESSFUL result is cached. A failure stays uncached so the next caller re-queries: the
    failure mode here is "a resume conflict went unchecked", and caching that would extend it.
    AGENT_CMDLINES_TTL=0 restores a query per call.
    """
    ttl = _agent_cmdlines_ttl()
    if ttl > 0:
        with _AGENT_CMDLINES_LOCK:
            rows = _AGENT_CMDLINES_CACHE["rows"]
            if rows is not None and (time.monotonic() - _AGENT_CMDLINES_CACHE["at"]) < ttl:
                return True, list(rows), ""
    out, detail = _agent_cmdlines_psutil()
    if out is None:
        log(f"agent-cmdline psutil sweep unavailable ({detail}); using the powershell CIM query")
        out, detail = _agent_cmdlines_cim()
        if out is None:
            return False, [], detail
    if ttl > 0:
        with _AGENT_CMDLINES_LOCK:
            _AGENT_CMDLINES_CACHE["at"] = time.monotonic()
            _AGENT_CMDLINES_CACHE["rows"] = list(out)
    return True, out, ""

def _agent_cmdlines():
    ok, out, _ = _try_agent_cmdlines()
    return out

def try_live_session_ids():
    """sid(lower) -> pid for every live claude/codex session on this PC. Claude sessions come from its
    own registry (~/.claude/sessions/<pid>.json — covers IDLE and FORKED ones with no id on the command
    line); codex + any explicit resume come from live agent command lines."""
    out = {}
    ok, cmdlines, detail = _try_agent_cmdlines()
    if not ok:
        return False, out, detail or "could not verify live claude/codex processes"
    try:
        for fn in glob.glob(os.path.join(HOME, ".claude", "sessions", "*.json")):
            file_pid = 0
            try: file_pid = int(os.path.splitext(os.path.basename(fn))[0])
            except Exception: pass
            if file_pid and not _pid_alive(file_pid):
                continue
            try:
                with open(fn, encoding="utf-8") as f:
                    j = json.load(f)
                pid = j.get("pid"); sid = j.get("sessionId")
                if not sid or not _pid_alive(pid):
                    continue
                pid = int(pid)
                # PID recycling is fenced by process start time, not executable name: real Claude Code
                # sessions currently run as bun.exe, so any executable allowlist rejects live sessions.
                try:
                    registry_start_ms = int(float(j.get("startedAt")))
                except (TypeError, ValueError):
                    return False, out, (
                        f"could not verify Claude live-session registry file {os.path.basename(fn)}: "
                        "missing or invalid startedAt"
                    )
                actual_start_ms = _process_start_time_ms(pid)
                if actual_start_ms <= 0:
                    return False, out, (
                        f"could not verify Claude process instance for {os.path.basename(fn)} "
                        f"(pid {pid})"
                    )
                # A genuine process starts at or before its session record is written. If the live
                # process began meaningfully AFTER the record, the PID was recycled by an unrelated
                # process and the record is not a live session. Arbitrarily earlier starts are genuine.
                if actual_start_ms - registry_start_ms > CLAUDE_REGISTRY_START_TOLERANCE_MS:
                    continue
                out.setdefault(str(sid).lower(), pid)
            except Exception as e:
                return False, out, f"could not verify Claude live-session registry file {os.path.basename(fn)}: {e}"
    except Exception as e:
        return False, out, f"could not enumerate Claude live-session registry: {e}"
    for pid, cl in cmdlines:
        sid = _parse_resume_id(cl)
        if sid and _pid_alive(pid):
            out.setdefault(sid.lower(), pid)
    return True, out, ""

def live_session_ids():
    ok, out, _ = try_live_session_ids()
    return out

def _candidate_resume_ids(cmd, ids=None):
    out = []
    def add(v):
        v = str(v or "").strip()
        if v and v.lower() not in [x.lower() for x in out]:
            out.append(v)
    add(_parse_resume_id(cmd))
    if ids:
        for v in ids:
            add(v)
    return out

def conflict_detail(conflict):
    if len(conflict) > 2 and conflict[2]:
        return conflict[2]
    return f"session {conflict[0]} already live (pid {conflict[1]})"

def resume_conflict(cmd, live=None, ids=None):
    """If cmd would resume a session id that is ALREADY live elsewhere, return (sid, pid); else None.
    A fresh session (no resume id) never conflicts."""
    candidates = _candidate_resume_ids(cmd, ids)
    if not candidates:
        return None
    detail = ""
    if live is None:
        ok, live, detail = try_live_session_ids()
    elif isinstance(live, tuple):
        ok, live, detail = live
    else:
        ok = True
    if not ok:
        return (candidates[0], 0, detail or "could not verify live claude/codex processes")
    for sid in candidates:
        pid = live.get(sid.lower())
        if pid:
            return (sid, pid, "")
    return None

# ---- TRANSCRIPT GUARDIAN keep-alive --------------------------------------------------------------
# The guardian (transcript_guardian.py) byte-mirrors every live transcript so no fork/truncation can
# erase a conversation. muxd is the always-on process, so muxd keeps it running — decoupled from WHO
# launched it: if nothing is listening on the guardian's single-instance lock port, spawn one.
GUARDIAN_PY   = PROFILE.guardian_script
GUARDIAN_PORT = PROFILE.guardian_lock_port

def _guardian_data_dir():
    if PROFILE.name == "production":
        lad = os.environ.get("LOCALAPPDATA") or os.path.join(HOME, "AppData", "Local")
        return os.environ.get("GUARDIAN_DIR") or os.path.join(lad, "CodexLocalRetrieval", "transcript-guardian")
    return PROFILE.guardian_dir

GUARDIAN_PIDFILE = os.path.join(_guardian_data_dir(), "guardian.pid") if PROFILE.guardian_enabled else ""

if not PROFILE.guardian_enabled:
    # A profile may disable the guardian outright; keepalive becomes an explicit no-op.
    def _guardian_running():
        return True

    def _guardian_keepalive():
        return
else:
    def _guardian_running():
        # Primary signal: the guardian's published pid is a live process. Robust (no TCP-backlog fragility).
        try:
            with open(GUARDIAN_PIDFILE, encoding="utf-8") as f:
                if _pid_alive(int(f.read().strip())):
                    return True
        except (OSError, ValueError):
            pass
        # Fallback: probe the single-instance lock port (covers a missing/stale pidfile with a live instance).
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(0.4)
        try:
            s.connect(("127.0.0.1", GUARDIAN_PORT))
            return True
        except OSError:
            return False
        finally:
            try: s.close()
            except OSError: pass

    def _guardian_keepalive():
        while True:
            try:
                if os.path.exists(GUARDIAN_PY) and not _guardian_running():
                    flags = 0x00000008 | 0x08000000   # DETACHED_PROCESS | CREATE_NO_WINDOW
                    # Production keeps its historical argument-free spawn; a profile carries its
                    # identity so an isolated guardian cannot inherit production custody.
                    guardian_argv = [sys.executable, GUARDIAN_PY]
                    if PROFILE.name != "production":
                        guardian_argv += ["--profile", PROFILE.name]
                    subprocess.Popen(guardian_argv,
                                     creationflags=flags, close_fds=True,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    log("[guardian] not running — launched transcript_guardian.py")
            except Exception as e:
                log(f"[guardian] keepalive error: {e}")
            time.sleep(30)

LOG_Q = queue.Queue(maxsize=4000)
INSTANCE_MUTEX_NAME = PROFILE.mutex_name
_INSTANCE_MUTEX_HANDLE = None

def _log_writer():
    while True:
        line = LOG_Q.get()
        if line is None:
            return
        try:
            if os.path.exists(LOG) and os.path.getsize(LOG) > 2_000_000:
                os.replace(LOG, LOG + ".1")
            with open(LOG, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except Exception:
            pass

threading.Thread(target=_log_writer, name="muxd-log-writer", daemon=True).start()

def log(msg):
    line = time.strftime("%m-%d %H:%M:%S") + " " + msg
    try:
        LOG_Q.put_nowait(line)
    except Exception: pass

def _log_now(msg):
    line = time.strftime("%m-%d %H:%M:%S") + " " + msg
    try:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass

def acquire_single_instance():
    """Return (ok, detail). On Windows, only one muxd may own relay/local/session state."""
    global _INSTANCE_MUTEX_HANDLE
    if os.name != "nt":
        return True, ""
    if _INSTANCE_MUTEX_HANDLE:
        return True, ""
    try:
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateMutexW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR]
        k32.CreateMutexW.restype = wintypes.HANDLE
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        k32.CloseHandle.restype = wintypes.BOOL
        handle = k32.CreateMutexW(None, False, INSTANCE_MUTEX_NAME)
        if not handle:
            return False, f"CreateMutexW failed: {ctypes.get_last_error()}"
        err = ctypes.get_last_error()
        if err == 183:  # ERROR_ALREADY_EXISTS
            k32.CloseHandle(handle)
            return False, "another muxd instance already owns the single-instance mutex"
        _INSTANCE_MUTEX_HANDLE = handle
        return True, ""
    except Exception as e:
        return False, f"single-instance mutex check failed: {e}"

def loadenv():
    env = {}
    try:
        with open(ENVF, encoding="utf-8") as stream:
            for ln in stream:
                ln = ln.strip()
                if ln and not ln.startswith("#") and "=" in ln:
                    k, v = ln.split("=", 1); env[k.strip()] = v.strip()
    except Exception: pass
    return env

if PROFILE.name == "production":
    ENV = loadenv()
    # Prefer the token from the process environment (keysafe injects it as MUX_HOST_TOKEN at launch, so
    # it never sits plaintext-at-rest); fall back to muxd.env for dev/manual runs.
    TOKEN = os.environ.get("MUX_HOST_TOKEN") or ENV.get("MUX_HOST_TOKEN", "")
    RELAYS = [u for u in [ENV.get("RELAY_LAN", ""), ENV.get("RELAY_PUBLIC", "")] if u]
    DEFAULT_CWD = ENV.get("DEFAULT_CWD", r"Z:\328\CMPUT328-A2\codexworks\301")
    LOCAL_PORT = int(ENV.get("LOCAL_PORT", "7699"))   # muxctl local-attach loopback port
else:
    # Every runtime identity comes from PROFILE. Token resolution is deliberately deferred until the
    # process is actually started, avoiding plaintext token copies in profile metadata.
    ENV = dict(PROFILE.env)
    TOKEN = PROFILE.resolve_token()
    RELAYS = list(PROFILE.relay_urls)
    DEFAULT_CWD = PROFILE.default_cwd
    LOCAL_PORT = PROFILE.control_port   # muxctl local-attach loopback port
# Instrumentation is opt-in. The process environment wins (an explicit empty/0 disables one run),
# otherwise the profile env file (production muxd.env) supplies MUX_INSTRUMENT. The records go to
# stdout (tests/relay harnesses) and to a dedicated file because production pythonw's stdout is not
# captured under the hidden scheduled task.
def resolve_mux_instrument(process_env, env_file_values):
    if "MUX_INSTRUMENT" in process_env:
        raw = process_env.get("MUX_INSTRUMENT", "")
    else:
        raw = env_file_values.get("MUX_INSTRUMENT", "")
    return str(raw or "").strip().lower() in ("1", "true", "yes")

MUX_INSTRUMENT = resolve_mux_instrument(os.environ, ENV)
INSTR_LOG = os.path.join(DIR, "muxd.instr.log")
INSTR_Q = queue.Queue(maxsize=4000)

def _instr_writer():
    while True:
        item = INSTR_Q.get()
        try:
            if item is None:
                return
            log_path, line = item
            try:
                if os.path.exists(log_path) and os.path.getsize(log_path) > 2_000_000:
                    os.replace(log_path, log_path + ".1")
            except OSError:
                pass
            try:
                with open(log_path, "a", encoding="utf-8") as stream:
                    stream.write(line + "\n")
            except OSError:
                pass
        finally:
            INSTR_Q.task_done()

threading.Thread(target=_instr_writer, name="muxd-instr-writer", daemon=True).start()

def instr(record):
    if not MUX_INSTRUMENT:
        return
    line = "INSTR " + json.dumps(record, separators=(",", ":"))
    try:
        print(line, flush=True)
    except Exception:
        pass
    try:
        INSTR_Q.put_nowait((INSTR_LOG, line))
    except Exception:
        pass

LAN_RETURN_INTERVAL = max(10, int(ENV.get("LAN_RETURN_INTERVAL", "30")))
RING_CAP = 800_000           # per-session scrollback bytes kept
SB_SEND = 260_000            # bytes replayed to a newly-attached viewer
# One frame on the loopback attach socket carries a whole owner snapshot (kind 0x03), which is bounded
# by muxtee's ring. The websockets default is 1 MiB and muxtee's ring is larger than that, so the default
# turned every tab with a full ring into a 1009 close loop: the client re-sent the same snapshot on each
# reconnect and was refused every time. Sized like the relay host link, which carries the same payloads.
LOCAL_MAX_MESSAGE = int(ENV.get("LOCAL_MAX_MESSAGE", "8000000"))
# Binary owner-link frame kinds (spec section 6.1). Dispatch is on the FIRST byte, so these must stay
# outside the printable range a JSON text frame would begin with.
OWNER_FRAME_INGEST = 0x01    # append the payload to the ring
OWNER_FRAME_RESYNC = 0x03    # replace the ring wholesale (clear, ingest, tell viewers to repaint)
OWNER_FRAME_INPUT = 0x02     # remote keystrokes, already authorized on the relay path (spec section 6.4)
LOCAL_SB_SEND = int(ENV.get("LOCAL_SB_SEND", "60000"))  # local muxctl attach should become live fast
LOCAL_FIRST_TIMEOUT = float(ENV.get("LOCAL_FIRST_TIMEOUT", "3"))
LOOP_WATCHDOG_WARN = float(ENV.get("LOOP_WATCHDOG_WARN", "30"))
LOOP_WATCHDOG_EXIT = float(ENV.get("LOOP_WATCHDOG_EXIT", "12"))
# Scheduling priority is a CORRECTNESS requirement here, not tuning. muxd is launched by the
# MuxdSessionHost scheduled task, whose default priority is 7 (BELOW_NORMAL_PRIORITY_CLASS), and
# wscript -> powershell -> pythonw all inherit it. A BelowNormal process is descheduled whenever
# anything at Normal wants a core, and this PC routinely has a game holding ~4 cores at Normal.
# The result is not "a bit slow": the event loop stops being scheduled, so the terminal paints
# nothing, kills time out against the relay's 6s fence, and a restart cannot complete - while the
# watchdog's status probe times out and reports "running but unresponsive". Measured on this box
# with a 3.9-core game resident: BelowNormal rtt p90=452ms p99=1769ms / loop lag max=2094ms,
# vs AboveNormal p90=6ms p99=8ms / loop lag max=15ms - same process, same code, priority the only
# variable (and the numbers returned when it was demoted back). AboveNormal is the minimum that
# survives a loaded box; there is nothing to gain above it. MUXD_PRIORITY accepts a class name or
# an integer, so an operator can still deliberately pin a different value.
PRIORITY_CLASSES = {
    "idle": 0x00000040, "belownormal": 0x00004000, "normal": 0x00000020,
    "abovenormal": 0x00008000, "high": 0x00000080, "realtime": 0x00000100,
}
# The constants are NOT numerically ordered - HIGH is 0x80 and ABOVE_NORMAL is 0x8000, so a
# `current >= wanted` test on the raw values treats High as lower than AboveNormal and would
# raise a process an operator had deliberately put at High. Rank them explicitly instead.
PRIORITY_ORDER = ("idle", "belownormal", "normal", "abovenormal", "high", "realtime")


def priority_rank(value):
    """Rank a class constant on the real idle..realtime scale, or None if it is not one."""
    for index, name in enumerate(PRIORITY_ORDER):
        if PRIORITY_CLASSES[name] == value:
            return index
    return None


def resolve_priority_class(raw):
    """Map MUXD_PRIORITY to a priority-class constant, or None if unrecognised."""
    if raw is None:
        return PRIORITY_CLASSES["abovenormal"]
    token = str(raw).strip().lower().replace("_", "").replace("-", "").replace(" ", "")
    if token in PRIORITY_CLASSES:
        return PRIORITY_CLASSES[token]
    if token in ("", "default"):
        return PRIORITY_CLASSES["abovenormal"]
    try:
        value = int(token, 0)
    except ValueError:
        return None
    return value if priority_rank(value) is not None else None


MUXD_PRIORITY = resolve_priority_class(ENV.get("MUXD_PRIORITY", os.environ.get("MUXD_PRIORITY")))


def _priority_kernel32():
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.GetPriorityClass.argtypes = [wintypes.HANDLE]
    k32.GetPriorityClass.restype = wintypes.DWORD
    k32.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    k32.SetPriorityClass.restype = wintypes.BOOL
    k32.GetCurrentProcess.restype = wintypes.HANDLE
    return k32


_PRIORITY_NAMES = {value: name for name, value in PRIORITY_CLASSES.items()}


def current_priority_class():
    """The class this process actually holds, by name. Reported through `info`."""
    if os.name != "nt":
        return "n/a"
    try:
        value = _priority_kernel32().GetPriorityClass(_priority_kernel32().GetCurrentProcess())
    except Exception:
        return "unknown"
    return _PRIORITY_NAMES.get(value, f"{value:#x}")


def apply_process_priority():
    """Raise THIS process to the configured priority class; never lower an already-higher one.

    Called from __main__ before the event loop starts, so no work is ever done at the inherited
    (BelowNormal) class. Deliberately NOT at import time: this is a process-global mutation, and
    muxd.py is imported by the test suite and by tooling, none of which should be rescheduled or
    should write into the live muxd.log.
    A failure is loud in the log but not fatal: the host is still usable, just vulnerable, and
    refusing to start would turn a degraded terminal into no terminal.
    """
    if os.name != "nt":
        return
    if MUXD_PRIORITY is None:
        log("priority: MUXD_PRIORITY is not a known priority class; leaving inherited priority")
        return
    try:
        k32 = _priority_kernel32()
        handle = k32.GetCurrentProcess()
        current = k32.GetPriorityClass(handle)
        if current == MUXD_PRIORITY:
            return
        if (priority_rank(current) or 0) >= priority_rank(MUXD_PRIORITY):
            return                       # already at least as high; never lower an operator's choice
        if not k32.SetPriorityClass(handle, MUXD_PRIORITY):
            log(f"priority: SetPriorityClass({MUXD_PRIORITY:#x}) failed: {ctypes.get_last_error()}")
            return
        log(f"priority: raised {_PRIORITY_NAMES.get(current, hex(current))} -> "
            f"{_PRIORITY_NAMES.get(MUXD_PRIORITY, hex(MUXD_PRIORITY))}")
    except Exception as e:
        log(f"priority: could not set process priority: {e}")
if PROFILE.name == "production":
    CLAIM_ROOT = ENV.get("LAUNCH_CLAIM_ROOT") or os.path.join(
        os.environ.get("LOCALAPPDATA") or tempfile.gettempdir(),
        "CodexLocalRetrieval",
        "launch-claims",
    )
else:
    CLAIM_ROOT = PROFILE.claim_root
CLAIM_TTL_SECONDS = max(10, int(ENV.get("LAUNCH_CLAIM_TTL_SECONDS", "120")))
# Custody TTL: how long a session record muxd is no longer running stays on the books. A dormant tab
# is a promise to relaunch; a record nobody has touched for a day is landfill that the relay would
# keep showing forever. os.environ wins over .env so an operator can shorten it for one run.
CUSTODY_TTL_SECONDS = max(
    60, int(os.environ.get("MUX_CUSTODY_TTL_S") or ENV.get("MUX_CUSTODY_TTL_S") or "86400")
)
# identityPending means a launch is mid-flight with no captured identity yet — reclaiming it would
# orphan a process nobody can find again, so it survives its deadline by this much.
CUSTODY_IDENTITY_GRACE_SECONDS = max(
    30, int(os.environ.get("MUX_CUSTODY_IDENTITY_GRACE_S") or ENV.get("MUX_CUSTODY_IDENTITY_GRACE_S") or "900")
)
CUSTODY_GC_INTERVAL_SECONDS = max(
    30, int(os.environ.get("MUX_CUSTODY_GC_INTERVAL_S") or ENV.get("MUX_CUSTODY_GC_INTERVAL_S") or "600")
)
CLAIM_SWEEP_SECONDS = max(15, int(ENV.get("LAUNCH_CLAIM_SWEEP_SECONDS", "60")))
PROTOCOL = 4
CAPS = ["ls", "info", "create", "createAck", "bind", "input", "open", "attach", "kill", "killFence", "relayKillFence", "rename", "heal", "tail", "livechat", "scrollback", "resize", "owner", "relaunch", "agentTruth", "resync", "inputDurable", "inputFence", "resumeOnly", "principalRegister", "binaryFrames", "watch", "watchAck"]

# Lever 4. The `o` and unsigned `i` frames are the two hot paths over the host link, and both used to
# pay base64 twice: muxd base64'd the payload into a JSON dict, and the relay decoded it back out. On a
# small terminal the decode is cheap; on a busy full-screen agent it is the relay paying it for every
# viewer, per frame. `binaryFrames` is the capability that lets the pair skip it: a one-byte kind, a
# uint16 session-index, then the raw bytes, as one BINARY websocket frame. The session index is a slot
# the hello assigns, so the frame carries an integer, not a repeated name -- and everything that used to
# be JSON (sessions, createResult, the signed `i` proof, sb) stays JSON, so a field-level check of those
# frames is unaffected.
HOST_BIN_VERSION = 1
HOST_BIN_KIND = {"r": 0, "i": 1, "o": 2}          # r=redraw, i=client->session, o=session->client
_HOST_BIN_KIND_REVERSE = {v: k for k, v in HOST_BIN_KIND.items()}
_HOST_BIN_HEADER = 4                               # ver | kind | idx_be16


def encode_host_binary(kind, count, index, payload):
    """One binary host-link frame: [ver][kind][idx:uint16][payload]. `count` bounds `index` so an
    index past the current hello cannot address a slot the relay has not been told about."""
    if index < 0 or index >= 0x10000 or index >= max(1, count) or count > 0x10000:
        return None
    return bytes((HOST_BIN_VERSION, HOST_BIN_KIND[kind], (index >> 8) & 0xFF, index & 0xFF)) + bytes(payload)


def decode_host_binary(raw, count, dest):
    """Return (kind, name, payload) or None. A frame whose version, kind, index or length is not exactly
    right is refused whole -- a truncated or unknown frame must never be guessed at."""
    if not isinstance(raw, (bytes, bytearray, memoryview)):
        return None
    data = bytes(raw)
    if len(data) < _HOST_BIN_HEADER:
        return None
    if data[0] != HOST_BIN_VERSION:
        return None
    kind = _HOST_BIN_KIND_REVERSE.get(data[1])
    if kind is None:
        return None
    index = (data[2] << 8) | data[3]
    if index >= count or index < 0 or index >= len(dest):
        return None
    name = dest[index]
    if not name:
        return None
    return kind, name, data[_HOST_BIN_HEADER:]

# killFence is deliberately separate from legacy name-only kill. Reclaim must prove both
# the advertised logical owner and this concrete mux generation before remove_session mutates state.
# The relay is a conduit, not an authority: a host-link `i` frame only reaches the PTY when it
# carries a principal-signed input.durable proof this endpoint verifies. Empty until pairing
# provisions a principal, which means "refuse everything" — the correct posture, not a gap.
def _principal_registry_path():
    """The file muxd persists the principal registry to and reloads it from: the historical default
    under the production runtime root, or the profile's own path off production."""
    if PROFILE.name == "production":
        return host_input_intent.DEFAULT_REGISTRY
    return PROFILE.principal_registry


def _load_profile_principal_endpoint():
    """Production keeps the historical default registry; a profile reads its own registry path."""
    return host_input_intent.load_principal_endpoint(_principal_registry_path())


try:
    PRINCIPAL_ENDPOINT = _load_profile_principal_endpoint()
except Exception as error:
    if PROFILE.name != "production":
        raise ProfileError("profile principal registry is unavailable: " + str(error)) from error
    PRINCIPAL_ENDPOINT = host_input_intent.PrincipalEndpoint()
    log("[principal] registry unavailable: " + str(error))

def authorize_relay_input(frame, session, endpoint=None, now_ms=None):
    """Gate one relay host-link `i` frame. Returns `(principal, body, refusal)`.

    A presented proof is always verified strictly. During the staged audit rollout only a frame
    with no proof at all may use the legacy `d` body; enforce mode refuses it.
    """
    principal, body, refusal = host_input_intent.verify_host_input_frame(
        frame,
        endpoint=PRINCIPAL_ENDPOINT if endpoint is None else endpoint,
        session=session,
        now_ms=int(time.time() * 1000) if now_ms is None else now_ms,
    )
    if principal is not None or isinstance(frame.get("auth"), dict):
        return principal, body, refusal
    runtime_authz_env = dict(ENV)
    runtime_authz_env.update(os.environ)
    if host_input_intent.authz_mode(runtime_authz_env) == "enforce":
        return principal, body, refusal
    try:
        legacy = base64.b64decode(str(frame.get("d", "") or ""), validate=True)
    except Exception:
        return principal, body, refusal
    if not legacy or len(legacy) > host_input_intent.MAX_BODY_BYTES:
        return principal, body, refusal
    return None, legacy, None

STARTED = time.time()
AGENT_WORKING_FRESH = float(ENV.get("AGENT_WORKING_FRESH", "25"))
AGENT_STARTING_GRACE = float(ENV.get("AGENT_STARTING_GRACE", "45"))
# --- process-truth probe budget -------------------------------------------------
# A session payload is built on the event loop, several times a second, for every
# session. Asking the OS "is the agent really alive" is a syscall storm, so the
# answer is cached and refreshed OFF the loop by a tiny dedicated executor. Nothing
# on the request path ever waits for a probe: a missing or stale answer degrades to
# the heuristic ladder instead of blocking.
AGENT_TRUTH_TTL = max(10.0, float(ENV.get("AGENT_TRUTH_TTL", "10")))          # refresh no faster than this
AGENT_TRUTH_MAX_AGE = max(AGENT_TRUTH_TTL * 3, float(ENV.get("AGENT_TRUTH_MAX_AGE", "30")))  # older => heuristic
AGENT_TRUTH_PROBE_TIMEOUT = min(3.0, max(0.5, float(ENV.get("AGENT_TRUTH_PROBE_TIMEOUT", "3"))))
AGENT_TRUTH_MAX_INFLIGHT = 2        # hard ceiling on concurrent probes; a wedged probe cannot pile up
AGENT_TRUTH_MAX_PIDS = 400          # bounded subtree walk
# Windows error codes this module must treat as transient capacity pressure rather than a defect.
ERROR_NOT_ENOUGH_MEMORY = 8         # ERROR_NOT_ENOUGH_MEMORY

AGENT_TRUTH_MAX_DEPTH = 12
ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]")
STALE_CSI_RE = re.compile(r"\[[0-?]*[ -/]*[@-~]")
CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
PRIVATE_MODE_RE = re.compile(br"\x1b\[\?([0-9;]+)([hl])")
# Kitty keyboard protocol state changes: CSI > flags u (push), CSI < n u (pop, default 1), and
# CSI = flags ; mode u (1 set / 2 OR / 3 clear). CSI ? u is the app's query and is stripped as a query.
KITTY_KEYBOARD_RE = re.compile(br"\x1b\[([><=])([0-9;]*)u")
# Terminal QUERIES: requests an app writes to its pty that a terminal is expected to ANSWER. They
# render nothing, but a replay carries them forward to a viewer that attaches later, which answers
# them on behalf of a terminal that is long gone - and the answers land on whatever app is running
# NOW. The sharpest case is DA1 (CSI c): the Gateway fences an abandoned probe's tombstone with a DA1
# reply, so a replayed OLD DA1 clears the tombstone early and the real in-flight reply then lands on
# the newest probe - the stale-reply bug, on the attach path. Every query form is dropped from replay;
# every mode set is kept (a mode set is state a viewer must still learn).
#   CPR        CSI ?6n (DECXCPR) / CSI 6n (DSR)      cursor-position request
#   DA1        CSI c / CSI 0c                        primary device attributes
#   DA2        CSI >c / CSI >0c                      secondary device attributes
#   XTVERSION  CSI >q / CSI >0q                      terminal name/version request
#   DECRQM     CSI ?Ps$p / CSI Ps$p                  request DEC private mode status
#   kitty      CSI ?u                                request Kitty keyboard flags
#   OSC colour OSC 10|11|12 ; ? / OSC 4 [;idx] ; ?   fg/bg/cursor/palette colour request
REPLAY_QUERY_RE = re.compile(
    br"\x1b\[(?:\??6n"                       # CPR: CSI ?6n / CSI 6n
    br"|0?c"                                  # DA1: CSI c / CSI 0c
    br"|>0?c"                                 # DA2: CSI >c / CSI >0c
    br"|>0?q"                                 # XTVERSION: CSI >q / CSI >0q
    br"|\?[0-9;]*\$p"                         # DECRQM (private): CSI ?Ps$p
    br"|[0-9;]*\$p"                           # DECRQM: CSI Ps$p
    br"|\?u)"                                 # kitty keyboard query: CSI ?u
    br"|\x1b\](?:1[012]|4(?:;[0-9]+)?);\?(?:\x07|\x1b\\)"   # OSC colour query, BEL or ST terminated
)
# Cheap prefilter: a literal head that can begin any stripped query. A false positive only costs a
# regex pass, never a wrong strip - so a shell prompt containing "$p" is harmless here.
_REPLAY_QUERY_MARKERS = (
    b"\x1b[?6n", b"\x1b[6n", b"\x1b[c", b"\x1b[0c", b"\x1b[>c", b"\x1b[>0c",
    b"\x1b[>q", b"\x1b[>0q", b"\x1b[?u", b"$p",
    b"\x1b]10;?", b"\x1b]11;?", b"\x1b]12;?", b"\x1b]4;?",
)
# Alt-screen/bracketed-paste PLUS the mouse-tracking family: a viewer that attaches after the
# app's ?1000h/?1006h scrolled out of the ring must still learn that the app owns the wheel,
# or its wheel input falls back to arrow keys / dies entirely (the "can't scroll a TUI" bug).
# DECCKM (?1) rides along so viewers pick the right arrow encoding (SS3 vs CSI) for that fallback
# and for real cursor keys; readline treats both forms as arrows, so a dead TUI can't wedge input.
# DECSET 1004 (focus reporting) is tracked for the same reason as the rest: it is state the app set
# that a mid-session attach must restore. It is also the gate for R5's FOCUS_IN repaint injection
# (repaint_viewer) - an app that asked for focus reports redraws its inline block when it gets one.
REPLAY_PRIVATE_MODES = frozenset((1, 47, 1047, 1049, 2004, 9, 1000, 1002, 1003, 1005, 1006, 1007, 1015, 1004))
# What a terminal sends the app on window focus (CSI I). A gateway that enabled ?1004 repaints its
# whole inline block on it (its requestViewerRepaint blanks the frame buffers -> a total diff).
FOCUS_IN = b"\x1b[I"


def strip_replay_dsr(data):
    """Drop historical terminal queries from a replay payload.

    A TUI that probes its pty leaves the requests in the ring forever. A viewer attaching later
    replays them and answers a BURST of stale replies that belong to an app no longer asking -
    measured at 5946 replayed cursor-position probes vs 2 on an already-settled session, which is
    what stops the Gateway inline renderer settling its mouse arm. DA1 is worse than noise: the
    Gateway fences an abandoned probe's tombstone with a DA1 reply, so a replayed OLD DA1 clears
    the tombstone early and the real in-flight reply then lands on the newest probe. Queries are
    requests, not output - removing them changes nothing that renders - and the DECSET/DECRST
    reassertion in TerminalReplayState.prefix() is emitted separately and left untouched.
    """
    if not any(marker in data for marker in _REPLAY_QUERY_MARKERS):
        return data
    return REPLAY_QUERY_RE.sub(b"", data)


def strip_replay_kitty(data):
    """Drop historical Kitty keyboard STATE sequences from a replay body.

    Unlike a DEC private mode set, a Kitty keyboard push (CSI > flags u) is NOT idempotent: it is a
    stack push. Replaying a historical push after TerminalReplayState.prefix() has already rebuilt the
    authoritative stack would grow the viewer's stack (and a historical pop could undo the current
    state). The sequences render nothing, so history drops them and the prefix carries the live stack.
    """
    if b"\x1b[" not in data or not KITTY_KEYBOARD_RE.search(data):
        return data
    return KITTY_KEYBOARD_RE.sub(b"", data)


# OSC 21338 is the gateway's terminal element map: a full, base64url JSON map re-sent every 10 s with
# the same `gen` while the screen is unchanged. It is a control channel, not screen content. The live
# path must keep it - the relay decodes it and hands browsers the map as its own frame - but history
# must not: at ~4.2 KB per frame the 800 KB ring would hold ~32 minutes of base64 that nothing renders.
# So one input chunk has two outputs: `pending` (live ws) keeps the bytes verbatim, the ring gets the
# stripped text. This is a ring-side stripper only; strip at or upstream of the net branch and the
# relay would never see a map at all (and every relay test would still pass, because they feed the
# relay directly).
ELEMENT_MAP_ESC = b"\x1b]21338;"     # ESC ] 21338 ;
ELEMENT_MAP_C1 = b"\x9d21338;"       # 0x9D 21338 ;
ELEMENT_MAP_CARRY_MAX = 65536        # same bounded carry as the relay consumer (contract 2a)
_EM_BEL, _EM_CAN, _EM_SUB = 0x07, 0x18, 0x1A
_EM_ESC, _EM_ST, _EM_BS, _EM_C1 = 0x1B, 0x9C, 0x5C, 0x9D


_EM_B64_RUN = re.compile(rb"[A-Za-z0-9_=-]{128,}")
_EM_TAIL_CLOSERS = (b"\x1b\\", b"\x9c", b"\x07", b"\x18", b"\x1a")


def drop_leading_element_map_tail(data: bytes) -> bytes:
    """Drop a mid-body OSC 21338 fragment sitting at the head of a RESYNC snapshot.

    muxtee's ring evicts from the FRONT at byte granularity (`RingBuffer.Append`), so its snapshot can
    begin inside a body, with no introducer in front of it. Contract 2a is right that a stream starting
    mid-body is text - the stripper cannot invent an introducer - but for a snapshot that tail is a
    known artefact of the eviction, and left alone it is replayed to every viewer as tens of KB of
    base64. So it is removed where the snapshot is produced.

    Only the head is examined, and only an unbroken run of base64url characters at offset 0 that is
    closed by a terminator can be such a tail. Terminal output does contain long runs of one character
    (a `-----` rule, a row of `=`), so the run must also be high-entropy: base64 of JSON uses many
    distinct byte values, a rule uses one. Anything else is returned byte for byte.
    """
    if not data:
        return data
    m = _EM_B64_RUN.match(data)
    if not m:
        return data
    if len(set(m.group(0))) < 12:
        return data
    end = m.end()
    for closer in _EM_TAIL_CLOSERS:
        if data.startswith(closer, end):
            return data[end + len(closer):]
    return data


def _element_map_introducer(buf, at):
    """Length of a complete legal introducer, 0 for a proper prefix (hold it), -1 for text."""
    first = buf[at]
    if first == _EM_ESC:
        template = ELEMENT_MAP_ESC
    elif first == _EM_C1:
        template = ELEMENT_MAP_C1
    else:
        return -1
    avail = min(len(template), len(buf) - at)
    if bytes(buf[at:at + avail]) != template[:avail]:
        return -1
    return len(template) if avail == len(template) else 0


def _find_element_map_introducer(buf, start):
    """First legal introducer (or a trailing partial one) at or after `start`, else -1."""
    for at in range(start, len(buf)):
        if buf[at] != _EM_ESC and buf[at] != _EM_C1:
            continue
        if _element_map_introducer(buf, at) >= 0:
            return at
    return -1


class ElementMapStrip:
    """Ring-side OSC 21338 stripper with the contract's per-session bounded carry.

    One instance per session, mutated only by the thread that appends to that session's ring. The body
    is never decoded here: an introducer makes the sequence ours by command number, and history drops
    it either way, so validation belongs to the relay, not the ring.
    """

    def __init__(self):
        self.carry = b""
        self.dropped = 0

    def _hold(self, buf, text_from, at, parts):
        if at > text_from:
            parts.append(bytes(buf[text_from:at]))
        held = buf[at:]
        # A runaway body past the cap is abandoned; scanning resumes at the next legal introducer so a
        # well-formed frame behind the garbage is not lost with it.
        while len(held) > ELEMENT_MAP_CARRY_MAX:
            self.dropped += 1
            nxt = _find_element_map_introducer(held, 1)
            held = held[nxt:] if nxt >= 0 else b""
        self.carry = bytes(held)

    def strip(self, data: bytes) -> bytes:
        if not data and not self.carry:
            return b""
        buf = (self.carry + bytes(data or b"")) if self.carry else bytes(data or b"")
        parts = []
        text_from = 0
        i = 0
        n = len(buf)

        while i < n:
            start = -1
            for at in range(i, n):
                if buf[at] == _EM_ESC or buf[at] == _EM_C1:
                    start = at
                    break
            if start < 0:
                break

            m = _element_map_introducer(buf, start)
            if m == 0:
                self._hold(buf, text_from, start, parts)
                return b"".join(parts)
            if m < 0:
                i = start + 1                  # not ours: this byte stays text, keep scanning
                continue

            # The body runs to the first terminator or abort. No body byte can be a terminator
            # (base64url excludes all of them), so the boundary cannot be spoofed from a payload.
            k, end, nxt = start + m, -1, -1
            while k < n:
                c = buf[k]
                if c == _EM_BEL or c == _EM_ST:      # terminator, consumed
                    end, nxt = k, k + 1
                    break
                if c == _EM_CAN or c == _EM_SUB:     # abort, consumed
                    end, nxt = k, k + 1
                    break
                if c == _EM_ESC:
                    if k + 1 >= n:                   # could still be ST
                        break
                    if buf[k + 1] == _EM_BS:         # ST, consumed
                        end, nxt = k, k + 2
                    else:                            # abort: ESC survives as text
                        end, nxt = k, k
                    break
                k += 1
            if end < 0:
                self._hold(buf, text_from, start, parts)
                return b"".join(parts)

            if start > text_from:
                parts.append(bytes(buf[text_from:start]))
            text_from = nxt
            i = nxt

        if text_from < n:
            parts.append(bytes(buf[text_from:]))
        self.carry = b""
        return b"".join(parts)


class VtBoundaryTracker:
    """Absolute offsets at which a VT parser is in ground state.

    The positional replay cut may only fall where no escape sequence is open, so `pos` and `start`
    are snapped to offsets this tracker recorded over the same forwarded raw bytes the ring is fed.
    Recognition is byte-level and UTF-8 aware: a byte 0x80-0xBF that continues a multi-byte
    character is data, so ordinary text cannot open a sequence. The 8-bit C1 introducers are still
    honoured inside UTF-8 text because the relay-side strip state honours them too - a boundary the
    strip cannot reproduce must never be reported, and missing a boundary only costs a larger live
    flush, never a mis-cut.
    """

    _C1 = (0x90, 0x9B, 0x9C, 0x9D)

    def __init__(self):
        self.reset(0)

    def reset(self, at=0):
        self.state = "ground"
        self.utf8_need = 0
        self.last_ground = int(at)

    def _consume(self, b):
        st = self.state
        if st == "ground":
            if b == 0x1B:
                self.state = "esc"
            elif b == 0x9B:
                self.state = "csi"
            elif b == 0x9D:
                self.state = "osc"
            elif b == 0x90:
                self.state = "str"
            # a lone ST in ground is a no-op
        elif st == "esc":
            if b == 0x5B:
                self.state = "csi"
            elif b == 0x5D:
                self.state = "osc"
            elif b in (0x50, 0x58, 0x5E, 0x5F):
                self.state = "str"
            elif 0x20 <= b <= 0x2F:
                self.state = "esc_int"
            else:
                self.state = "ground"      # two-character escape (or aborted)
        elif st == "esc_int":
            if b in (0x18, 0x1A) or not (0x20 <= b <= 0x2F):
                self.state = "ground"
        elif st == "csi":
            if b in (0x18, 0x1A) or 0x40 <= b <= 0x7E:
                self.state = "ground"
            # params/intermediates and ignored controls keep CSI open
        elif st == "osc":
            if b in (0x07, 0x18, 0x1A, 0x9C):
                self.state = "ground"
            elif b == 0x1B:
                self.state = "str_esc"
        elif st == "str":
            if b in (0x18, 0x1A, 0x9C):
                self.state = "ground"
            elif b == 0x1B:
                self.state = "str_esc"
        elif st == "str_esc":
            if b == 0x5C:
                self.state = "ground"
            elif b != 0x1B:
                self.state = "str"         # not ST: resume the string body

    def feed(self, data, base):
        """Feed bytes covering [base, base+len(data)); return the first and last ground offsets in
        that closed range, or (None, None) when the chunk contains none."""
        first = last = None

        def note(p):
            nonlocal first, last
            if first is None:
                first = p
            last = p

        if self.state == "ground" and not self.utf8_need:
            note(base)
        i, n = 0, len(data)
        while i < n:
            b = data[i]
            if self.utf8_need and 0x80 <= b <= 0xBF:
                self.utf8_need -= 1        # continuation of a character: data, never a control
            else:
                self.utf8_need = 0
                if b in self._C1:
                    self._consume(b)
                elif 0xC2 <= b <= 0xDF:
                    self.utf8_need = 1
                elif 0xE0 <= b <= 0xEF:
                    self.utf8_need = 2
                elif 0xF0 <= b <= 0xF4:
                    self.utf8_need = 3
                else:
                    self._consume(b)
            i += 1
            # A boundary must never fall inside a multi-byte character: the cut splits raw bytes,
            # and a mid-character cut would hand the relay a broken sequence.
            if not self.utf8_need and self.state == "ground":
                self.last_ground = base + i
                note(base + i)
        return first, last


def launch_candidate_ids(cmd="", ids=None):
    candidates = _candidate_resume_ids(cmd, ids)
    unique = {}
    for value in candidates:
        value = str(value or "").strip()
        if value and re.fullmatch(r"[A-Za-z0-9._-]+", value):
            unique.setdefault(value.lower(), value)
    return sorted(unique.values(), key=str.lower)


def _safe_identity(value):
    value = str(value or "").strip()
    return value if re.fullmatch(r"[A-Za-z0-9._-]+", value) else ""


def resolve_session_identity(cmd="", session_id="", aliases=None, ids=None):
    command_id = _safe_identity(_parse_resume_id(cmd))
    requested_id = _safe_identity(session_id)
    # The executable resume target is ground truth. A supplied id may be an archive alias, but it
    # must never hide which identity the process was actually told to run.
    canonical = command_id or requested_id
    alias_values = []
    for value in ([requested_id] if requested_id else []) + list(aliases or []) + _candidate_resume_ids(cmd, ids):
        value = _safe_identity(value)
        if not value or (canonical and value.lower() == canonical.lower()):
            continue
        if value.lower() not in [x.lower() for x in alias_values]:
            alias_values.append(value)
    all_ids = launch_candidate_ids(cmd, ([canonical] if canonical else []) + alias_values)
    return canonical, tuple(alias_values), all_ids


def claim_file_name(session_id):
    session_id = str(session_id or "").strip()
    cleaned = "".join(ch for ch in session_id if ch.isascii() and (ch.isalnum() or ch in "-_"))[:36] or "session"
    digest = hashlib.sha256(session_id.lower().encode("utf-8")).hexdigest()[:16]
    return f"{cleaned}-{digest}.claim.json"


def _claim_path(session_id):
    return os.path.join(CLAIM_ROOT, claim_file_name(session_id))


def _claim_timestamp(value):
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).astimezone(timezone.utc)
    except (TypeError, ValueError):
        return None


def _read_claim_metadata(path):
    try:
        with open(path, encoding="utf-8") as f:
            value = json.load(f)
        return value if isinstance(value, dict) else None
    except Exception:
        return None


def _claim_expiry(path, metadata):
    parsed = _claim_timestamp((metadata or {}).get("ExpiresUtc"))
    if parsed is not None:
        return parsed
    try:
        return datetime.fromtimestamp(os.path.getmtime(path), timezone.utc) + timedelta(seconds=CLAIM_TTL_SECONDS)
    except OSError:
        return datetime.now(timezone.utc) + timedelta(seconds=CLAIM_TTL_SECONDS)


def _blocking_claim_detail(session_id, path, metadata):
    expiry = _claim_expiry(path, metadata).astimezone()
    owner = "unknown owner"
    if metadata:
        owner = f"{metadata.get('OwnerProcess') or 'unknown'} pid {metadata.get('OwnerPid') or 0}"
    return (
        f"launch already pending for session {session_id} "
        f"({owner}, expires {expiry.strftime('%Y-%m-%d %H:%M:%S %Z')}); "
        "refusing to start another writer"
    )


class LaunchClaim:
    def __init__(self, ids, held):
        self.ids = tuple(ids)
        self._held = dict(held)
        self.paths = tuple(self._held)
        self._released = False

    def release(self):
        if self._released:
            return
        self._released = True
        for path, fd in list(self._held.items()):
            try:
                os.close(fd)
            except OSError:
                pass
            try:
                os.remove(path)
            except FileNotFoundError:
                pass
            except OSError as e:
                log(f"launch claim release failed for {path}: {e}")
        self._held.clear()


def _without_ignored_live(live, ignored):
    if not isinstance(live, tuple):
        live = (True, live, "")
    ok, values, detail = live
    filtered = dict(values or {})
    for session_id, pid in (ignored or {}).items():
        if filtered.get(str(session_id).lower()) == pid:
            filtered.pop(str(session_id).lower(), None)
    return ok, filtered, detail


def _pid_descends_from(pid, ancestor_pid, timeout=15):
    try:
        pid = int(pid)
        ancestor_pid = int(ancestor_pid)
    except (TypeError, ValueError):
        return None
    if pid <= 0 or ancestor_pid <= 0:
        return None
    if pid == ancestor_pid:
        return True
    script = (
        f"$p={pid};$a={ancestor_pid};$seen=@{{}};"
        "while($p -gt 0 -and -not $seen.ContainsKey($p)){"
        "$seen[$p]=$true;if($p -eq $a){Write-Output true;exit 0};"
        "$row=Get-CimInstance Win32_Process -Filter \"ProcessId=$p\" -ErrorAction Stop;"
        "if($null -eq $row){break};$p=[int]$row.ParentProcessId};"
        "Write-Output false"
    )
    try:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True,
            text=True,
            timeout=max(0.5, float(timeout)),
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if result.returncode != 0:
            return None
        value = result.stdout.strip().lower()
        return True if value == "true" else False if value == "false" else None
    except Exception:
        return None


_AGENT_TRUTH_LOCK = threading.Lock()      # guards the cache dict ONLY - never held across a probe
_AGENT_TRUTH_CACHE = {}                   # (pid, start_token) -> entry
_AGENT_TRUTH_INFLIGHT = 0
# Probes that hit AGENT_TRUTH_PROBE_TIMEOUT and were left running as daemon threads. Not a cache
# statistic: it is the process's drift indicator. Each one keeps whatever kernel resource it was
# holding when it wedged, so a rising count predicts the event-loop stalls (and the black web
# terminals that follow) before they happen.
_AGENT_TRUTH_ABANDONED = 0
_AGENT_TRUTH_ABANDONED_WARN_AT = 8        # first warning; then every ABANDONED_WARN_STEP after
_AGENT_TRUTH_ABANDONED_WARN_STEP = 25
_AGENT_TRUTH_ABANDONED_WARNED = 0
# The abandoned probe threads themselves, so the cap is on LIVE wedged threads (and the Toolhelp
# snapshot handles they hold), not on a lifetime counter that never goes down. Without a ceiling a
# single wedged kernel call was replaced by a fresh thread on every status read once the TTL expired:
# two executor workers allow two new abandoned threads every AGENT_TRUTH_PROBE_TIMEOUT, which is how
# the log reached double-digit abandoned probes and multi-minute event-loop stalls on 2026-01-02.
_AGENT_TRUTH_ABANDONED_THREADS = []
_AGENT_TRUTH_MAX_ABANDONED = max(1, int(ENV.get("AGENT_TRUTH_MAX_ABANDONED", "4")))
# After a probe times out, stop scheduling new probes for this long: a failed probe leaves its cache
# entry stale, so the very next status read would otherwise spawn the replacement thread immediately.
_AGENT_TRUTH_TIMEOUT_BACKOFF = max(0.0, float(ENV.get("AGENT_TRUTH_TIMEOUT_BACKOFF", "15")))
_AGENT_TRUTH_BACKOFF_UNTIL = 0.0          # monotonic deadline; guarded by _AGENT_TRUTH_LOCK


def _report_abandoned_probe_pressure(count):
    """Log a single escalating warning as abandoned probe threads accumulate.

    Called from the probe worker, so it only ever touches the module-level counter under the lock
    it already holds and never does I/O beyond one queued log line.
    """
    global _AGENT_TRUTH_ABANDONED_WARNED
    if count < _AGENT_TRUTH_ABANDONED_WARN_AT:
        return
    # WARNED starts at 0, so the "one step later" test only applies once a warning has actually
    # been emitted; without this the very first crossing of WARN_AT is swallowed by the step.
    if _AGENT_TRUTH_ABANDONED_WARNED and \
            count < _AGENT_TRUTH_ABANDONED_WARNED + _AGENT_TRUTH_ABANDONED_WARN_STEP:
        return
    _AGENT_TRUTH_ABANDONED_WARNED = count
    log(f"agent-truth probe threads are accumulating: {count} abandoned. Each timed-out probe holds "
        f"kernel resources it cannot release; this precedes event-loop stalls. Restart MuxdSessionHost "
        f"when the terminal becomes unresponsive.")
_AGENT_TRUTH_EXECUTOR = concurrent.futures.ThreadPoolExecutor(
    max_workers=AGENT_TRUTH_MAX_INFLIGHT, thread_name_prefix="agent-truth"
)
AGENT_TRUTH_UNKNOWN = {"procAlive": False, "cpuActiveRecent": False, "exe": "",
                       "agentPid": 0, "checkedUtc": ""}


# The process snapshot is taken in a short-lived helper process using
# NtQuerySystemInformation(SystemProcessInformation) - no Toolhelp snapshot handle or
# Process32NextW iterator exists inside muxd. A kernel-stalled helper is terminated by pid and
# its handles die with it; muxd never abandons a probe thread holding a kernel handle (HAR-79).
# Single-flight + a short TTL keep bursts of per-session reads sharing one helper spawn.
class _ProcessSnapshotError(RuntimeError):
    pass


class _ProcessSnapshotTimeout(RuntimeError):
    pass


class _ProcessSnapshotWedged(RuntimeError):
    pass


PROCESS_SNAPSHOT_HELPER_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "process_snapshot.py"
)


def _clamp_process_snapshot_timeout(value, default=1.5):
    try:
        seconds = float(value)
    except (TypeError, ValueError):
        seconds = default
    return min(2.0, max(0.2, seconds))


PROCESS_SNAPSHOT_HELPER_TIMEOUT = _clamp_process_snapshot_timeout(
    ENV.get("PROCESS_SNAPSHOT_HELPER_TIMEOUT", "1.5")
)
PROCESS_SNAPSHOT_KILL_WAIT = 0.2
PROCESS_SNAPSHOT_ERROR_BACKOFF_S = max(
    0.0, float(ENV.get("PROCESS_SNAPSHOT_ERROR_BACKOFF_S", "2"))
)
PROCESS_SNAPSHOT_TIMEOUT_BACKOFF_S = max(
    0.0, float(ENV.get("PROCESS_SNAPSHOT_TIMEOUT_BACKOFF_S", "5"))
)
PROCESS_SNAPSHOT_WEDGE_BACKOFF_S = max(
    0.0, float(ENV.get("PROCESS_SNAPSHOT_WEDGE_BACKOFF_S", "15"))
)
PROCESS_SNAPSHOT_OUTPUT_MAX_BYTES = 16 << 20

# An unkillable helper is retained by its original Popen handle rather than dropped; until that
# process actually exits, no replacement helper may be spawned. Otherwise a persistent kernel
# stall could accumulate a live helper every wedge-backoff interval.
_PROCESS_SNAPSHOT_WEDGED_LOCK = threading.Lock()
_PROCESS_SNAPSHOT_WEDGED_HELPERS = []


def _poll_wedged_helpers():
    """Poll retained unkillable helper handles, release exited ones, return still-live helpers."""
    finished = []
    with _PROCESS_SNAPSHOT_WEDGED_LOCK:
        live = []
        for proc in _PROCESS_SNAPSHOT_WEDGED_HELPERS:
            try:
                returncode = proc.poll()
            except Exception:
                live.append(proc)
                continue
            if returncode is None:
                live.append(proc)
            else:
                finished.append((proc, returncode))
        _PROCESS_SNAPSHOT_WEDGED_HELPERS[:] = live
    for proc, returncode in finished:
        closer = getattr(proc, "close", None)
        if callable(closer):
            try:
                closer()
            except Exception:
                pass
        log(f"retained wedged process snapshot helper pid {getattr(proc, 'pid', '?')} "
            f"exited ({returncode}); releasing handle")
    return list(live)


def _retain_wedged_helper(proc):
    with _PROCESS_SNAPSHOT_WEDGED_LOCK:
        _PROCESS_SNAPSHOT_WEDGED_HELPERS.append(proc)



def _validate_process_rows(rows):
    """Validate the helper JSON rows before they can look like a valid empty/malformed process table."""
    if not isinstance(rows, list) or not rows:
        raise _ProcessSnapshotError("helper returned an empty or non-list process snapshot")
    clean = []
    for row in rows:
        if not isinstance(row, (list, tuple)) or len(row) != 3:
            raise _ProcessSnapshotError("helper row is not a 3-tuple")
        pid, parent, exe = row
        if isinstance(pid, bool) or not isinstance(pid, int) or pid < 0:
            raise _ProcessSnapshotError("helper row has invalid pid")
        if isinstance(parent, bool) or not isinstance(parent, int) or parent < 0:
            raise _ProcessSnapshotError("helper row has invalid parent pid")
        if not isinstance(exe, str):
            raise _ProcessSnapshotError("helper row has non-string exe")
        clean.append((pid, parent, exe))
    return clean


def _fetch_process_rows():
    """Run the killable snapshot helper and return validated rows or raise a snapshot error."""
    wedged = _poll_wedged_helpers()
    if wedged:
        raise _ProcessSnapshotWedged(
            f"previous process snapshot helper pid {getattr(wedged[0], 'pid', '?')} is still alive; "
            "refusing to spawn another"
        )
    tmp_out = None
    try:
        # File-backed stdout instead of PIPE: Popen.communicate on Windows spawns two internal
        # reader threads per call. A wedged helper with an open pipe would leak those threads in
        # muxd - the exact leak this change exists to remove. TemporaryFile uses delete-on-close
        # on Windows so there are no orphan files either.
        tmp_out = tempfile.TemporaryFile()
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        proc = subprocess.Popen(
            [sys.executable, "-I", "-S", PROCESS_SNAPSHOT_HELPER_PATH],
            stdin=subprocess.DEVNULL,
            stdout=tmp_out,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            creationflags=creationflags,
        )
        try:
            try:
                returncode = proc.wait(timeout=PROCESS_SNAPSHOT_HELPER_TIMEOUT)
            except subprocess.TimeoutExpired:
                try:
                    proc.kill()
                except Exception:
                    pass
                try:
                    proc.wait(timeout=PROCESS_SNAPSHOT_KILL_WAIT)
                except subprocess.TimeoutExpired:
                    _retain_wedged_helper(proc)
                    raise _ProcessSnapshotWedged(
                        f"process snapshot helper pid {proc.pid} did not exit after kill; retained"
                    )
                raise _ProcessSnapshotTimeout(
                    f"process snapshot helper timed out after {PROCESS_SNAPSHOT_HELPER_TIMEOUT:.1f}s"
                )
            if returncode != 0:
                raise _ProcessSnapshotError(f"process snapshot helper exited {returncode}")
            tmp_out.seek(0)
            data = tmp_out.read(PROCESS_SNAPSHOT_OUTPUT_MAX_BYTES + 1)
            if len(data) > PROCESS_SNAPSHOT_OUTPUT_MAX_BYTES:
                raise _ProcessSnapshotError("process snapshot helper output exceeds cap")
            if not data:
                raise _ProcessSnapshotError("process snapshot helper returned no output")
            try:
                parsed = json.loads(data.decode("utf-8"))
            except Exception as error:
                raise _ProcessSnapshotError(f"process snapshot helper output invalid JSON: {error}")
            return _validate_process_rows(parsed)
        finally:
            # Drop the local Popen reference after a clean wait/kill so its Windows process handle
            # is released promptly. An unkillable helper is first retained in the wedged-helper
            # list, so dropping the local reference does not lose its monitoring handle.
            del proc
    except (_ProcessSnapshotError, _ProcessSnapshotTimeout, _ProcessSnapshotWedged):
        raise
    except Exception as error:
        raise _ProcessSnapshotError(f"process snapshot helper failed: {error}")
    finally:
        if tmp_out is not None:
            try:
                tmp_out.close()
            except Exception:
                pass


# One snapshot per tick, shared by every session read inside it. The window is deliberately shorter
# than the 5 s status pump so consecutive pumps never share an answer, while a burst of per-session
# calls inside one read all reuse a single snapshot.
PROCESS_ROWS_TTL = max(0.0, float(ENV.get("PROCESS_ROWS_TTL", "0.5")))
_process_rows_cache = {"at": 0.0, "rows": None}
_process_rows_fetch_gen = 0
_process_rows_cache_gen = -1
_process_rows_lock = threading.Lock()
_process_rows_cond = threading.Condition(_process_rows_lock)
_process_rows_fetching = False
_process_rows_failure_until = 0.0


def _process_rows(wait_timeout=0.0, max_age=None):
    """(pid, parentPid, exe) for every process, or None when no safe snapshot is available.

    The helper must never raise into callers: agent-truth already treats None as "degrade to
    heuristic", and callers that need rows (direct_child_pids) raise OSError because an empty
    process table must never masquerade as "no processes". Failure/timeout/timeout-after-kill
    arms a short backoff so a wedged helper cannot become a spawn storm.

    max_age None uses the agent-truth burst TTL; max_age=0.0 asks for a snapshot whose capture
    started after this call began, so process-tree operations never act on an old snapshot. Freshness
    is fenced by fetch-start generation, not publication time: an in-flight fetch that began before
    the caller must finish and be discarded, then the caller takes/awaits a newer capture.
    """
    global _process_rows_fetching, _process_rows_failure_until, _process_rows_fetch_gen
    if os.name != "nt":
        return []
    try:
        wait_budget = max(0.0, float(wait_timeout or 0.0))
    except (TypeError, ValueError):
        wait_budget = 0.0
    started = time.monotonic()
    deadline = started + wait_budget
    fetch_gen = 0
    with _process_rows_cond:
        started_fetch_gen = _process_rows_fetch_gen
        while True:
            now = time.monotonic()
            cached = _process_rows_cache["rows"]
            cached_at = float(_process_rows_cache["at"] or 0.0)
            if max_age is None:
                ttl = PROCESS_ROWS_TTL
                fresh = ttl > 0 and (now - cached_at) < ttl
            else:
                try:
                    ttl = max(0.0, float(max_age))
                except (TypeError, ValueError):
                    ttl = 0.0
                fresh = (now - cached_at) < ttl if ttl > 0 else \
                    _process_rows_cache_gen > started_fetch_gen
            if cached is not None and fresh:
                return cached
            if now < _process_rows_failure_until:
                return None
            if not _process_rows_fetching:
                _process_rows_fetch_gen += 1
                fetch_gen = _process_rows_fetch_gen
                _process_rows_fetching = True
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            _process_rows_cond.wait(remaining)
    failure_until = 0.0
    try:
        rows = _fetch_process_rows()
        _process_rows_store(rows, fetch_gen)
        return rows
    except _ProcessSnapshotWedged as error:
        failure_until = time.monotonic() + PROCESS_SNAPSHOT_WEDGE_BACKOFF_S
        log(f"process snapshot helper wedged ({error}); backing off "
            f"{PROCESS_SNAPSHOT_WEDGE_BACKOFF_S:.1f}s")
        return None
    except _ProcessSnapshotTimeout as error:
        failure_until = time.monotonic() + PROCESS_SNAPSHOT_TIMEOUT_BACKOFF_S
        log(f"process snapshot helper timeout ({error}); backing off "
            f"{PROCESS_SNAPSHOT_TIMEOUT_BACKOFF_S:.1f}s")
        return None
    except Exception as error:
        failure_until = time.monotonic() + PROCESS_SNAPSHOT_ERROR_BACKOFF_S
        log(f"process snapshot helper failed ({error}); backing off "
            f"{PROCESS_SNAPSHOT_ERROR_BACKOFF_S:.1f}s")
        return None
    finally:
        with _process_rows_cond:
            _process_rows_fetching = False
            if failure_until > 0:
                _process_rows_failure_until = max(_process_rows_failure_until, failure_until)
            _process_rows_cond.notify_all()


def _process_rows_cached():
    """The cached rows when they are still fresh, else None so the caller takes a new snapshot."""
    if PROCESS_ROWS_TTL <= 0:
        return None
    with _process_rows_lock:
        rows = _process_rows_cache["rows"]
        if rows is None:
            return None
        if (time.monotonic() - _process_rows_cache["at"]) < PROCESS_ROWS_TTL:
            return rows
    return None


def _process_rows_store(rows, fetch_gen=None):
    global _process_rows_cache_gen
    with _process_rows_lock:
        _process_rows_cache_gen = (
            _process_rows_fetch_gen if fetch_gen is None else int(fetch_gen)
        )
        _process_rows_cache["at"] = time.monotonic()
        _process_rows_cache["rows"] = rows


# The agent-cmdline CIM query (see _try_agent_cmdlines) costs a whole powershell.exe, so it gets the
# same treatment as the process snapshot: one answer shared by a burst of callers inside a short
# window. Only successful results are ever stored here.
_AGENT_CMDLINES_LOCK = threading.Lock()
_AGENT_CMDLINES_CACHE = {"at": 0.0, "rows": None}


def _process_cpu_100ns(pid):
    """Kernel+user CPU consumed by one pid, in 100ns ticks. 0 when unreadable."""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return 0
    if pid <= 0 or os.name != "nt":
        return 0
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        open_process = kernel32.OpenProcess
        open_process.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        open_process.restype = wintypes.HANDLE
        get_process_times = kernel32.GetProcessTimes
        get_process_times.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
        get_process_times.restype = wintypes.BOOL
        handle = open_process(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return 0
        try:
            created, exited, kernel, user = (wintypes.FILETIME() for _ in range(4))
            if not get_process_times(handle, ctypes.byref(created), ctypes.byref(exited),
                                     ctypes.byref(kernel), ctypes.byref(user)):
                return 0
            total = 0
            for part in (kernel, user):
                total += (int(part.dwHighDateTime) << 32) | int(part.dwLowDateTime)
            return total
        finally:
            kernel32.CloseHandle(handle)
    except Exception:
        return 0


def _agent_truth_subtree(root_pid, rows):
    """Bounded descendant walk. Returns (pids, exe, agentPid) where exe/agentPid name the
    deepest non-ConPTY-host descendant - the process a human would call "the agent"."""
    children = {}
    names = {}
    for pid, parent, exe in rows:
        names[pid] = exe
        children.setdefault(parent, []).append(pid)
    if root_pid not in names:
        return [], "", 0
    pids = [root_pid]
    best = (-1, root_pid, names.get(root_pid, ""))
    seen = {root_pid}
    frontier = [(root_pid, 0)]
    while frontier and len(pids) < AGENT_TRUTH_MAX_PIDS:
        pid, depth = frontier.pop(0)
        if depth >= AGENT_TRUTH_MAX_DEPTH:
            continue
        for child in sorted(children.get(pid, [])):
            if child in seen or child == pid or len(pids) >= AGENT_TRUTH_MAX_PIDS:
                continue
            seen.add(child)
            pids.append(child)
            frontier.append((child, depth + 1))
            exe = names.get(child, "")
            if exe.lower() in _CONPTY_HOST_EXECUTABLES:
                continue
            if depth + 1 > best[0]:
                best = (depth + 1, child, exe)
    return pids, best[2], best[1]


def _agent_truth_probe(pid, start_token, previous=None):
    """Off-loop, bounded. Answers whether the session's process tree is REALLY alive."""
    checked = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    if start_token and not _same_process_instance(pid, start_token):
        # The pid we recorded is gone (or was recycled onto somebody else's process).
        return {"procAlive": False, "cpuActiveRecent": False, "exe": "", "agentPid": 0,
                "checkedUtc": checked}, 0, 0
    try:
        rows = _process_rows()
    except Exception as error:
        log(f"agent-truth snapshot failed for pid {pid}: {error}")
        rows = None
    if rows is None:
        # Snapshot unavailable: fall back to the per-pid ancestry walk, capped at the
        # probe budget, to re-confirm the descendant we saw last time.
        agent_pid = int((previous or {}).get("agentPid", 0) or 0)
        alive = _pid_alive(pid)
        if not alive and agent_pid > 0 and _pid_alive(agent_pid):
            alive = _pid_descends_from(agent_pid, pid, timeout=AGENT_TRUTH_PROBE_TIMEOUT) is True
        return ({"procAlive": bool(alive), "cpuActiveRecent": False,
                 "exe": str((previous or {}).get("exe", "") or "") if alive else "",
                 "agentPid": agent_pid if alive else 0,
                 "checkedUtc": checked}, 0, 0)
    pids, exe, agent_pid = _agent_truth_subtree(int(pid), rows)
    alive = bool(pids) or _pid_alive(pid)
    if not alive:
        return {"procAlive": False, "cpuActiveRecent": False, "exe": "", "agentPid": 0,
                "checkedUtc": checked}, 0, 0
    cpu = sum(_process_cpu_100ns(p) for p in pids)
    prev_cpu = int((previous or {}).get("cpu", 0) or 0)
    had_prev = prev_cpu > 0
    # agentPid names the deepest non-conhost descendant - the process a human would call "the agent".
    # For a bare shell with no children that IS the shell pid itself, so a consumer that wants "an agent
    # under this shell" must compare agentPid with the session's own child_pid rather than trusting exe.
    return ({"procAlive": True, "cpuActiveRecent": bool(had_prev and cpu > prev_cpu),
             "exe": exe, "agentPid": agent_pid, "checkedUtc": checked}, cpu, agent_pid)


def _agent_truth_refresh(key, pid, start_token, previous):
    global _AGENT_TRUTH_INFLIGHT, _AGENT_TRUTH_ABANDONED, _AGENT_TRUTH_BACKOFF_UNTIL
    truth, cpu, agent_pid = AGENT_TRUTH_UNKNOWN, 0, 0
    ok = False
    try:
        # Run the probe in a fresh daemon thread so it can be abandoned if
        # it hangs.  _agent_truth_probe touches kernel32 / psutil syscalls
        # that can wedge (hung process handle, frozen snapshot) -- the
        # bounded .join below is the ONLY enforcement of
        # AGENT_TRUTH_PROBE_TIMEOUT.
        result = {}
        def _run_probe():
            try:
                t, c, a = _agent_truth_probe(pid, start_token, previous)
                result["truth"], result["cpu"], result["agent_pid"] = t, c, a
                result["ok"] = True
            except Exception as exc:
                result["error"] = exc
        probe_thread = threading.Thread(target=_run_probe, daemon=True)
        probe_thread.start()
        probe_thread.join(timeout=AGENT_TRUTH_PROBE_TIMEOUT)
        if probe_thread.is_alive():
            # Abandoned, NOT reaped: a probe wedged inside a kernel32 call cannot be interrupted from
            # here, so the thread survives and its `result` dict is simply never read. Two things are
            # therefore true and both matter. (1) The counter must drop, or a single wedge disables
            # agent-truth forever. (2) The stack must be counted, because on this box 400 of these
            # accumulated over one run -- each still holding a snapshot handle -- which is how muxd
            # reached 76 threads / 682 handles and 30-126s event-loop stalls. The count is the only
            # warning available that the process is drifting; a silent abandonment is what let it run
            # for days. Reporting a leak is not the same as fixing it, and the log says which it is.
            with _AGENT_TRUTH_LOCK:
                _AGENT_TRUTH_ABANDONED += 1
                abandoned = _AGENT_TRUTH_ABANDONED
                # Remember the thread so the live-wedged ceiling is real, and back off: the cache
                # entry is still stale, so without this the next status read spawns another one.
                _AGENT_TRUTH_ABANDONED_THREADS[:] = [
                    t for t in _AGENT_TRUTH_ABANDONED_THREADS if t.is_alive()
                ] + [probe_thread]
                _AGENT_TRUTH_BACKOFF_UNTIL = max(
                    _AGENT_TRUTH_BACKOFF_UNTIL, time.monotonic() + _AGENT_TRUTH_TIMEOUT_BACKOFF
                )
            log(f"agent-truth probe timed out after {AGENT_TRUTH_PROBE_TIMEOUT}s for pid {pid} "
                f"(thread abandoned, not reaped; {abandoned} abandoned so far)")
            _report_abandoned_probe_pressure(abandoned)
        elif result.get("error"):
            raise result["error"]
        else:
            truth, cpu, agent_pid = result["truth"], result["cpu"], result["agent_pid"]
            ok = True
    except Exception as error:
        log(f"agent-truth probe failed for pid {pid}: {error}")
    finally:
        with _AGENT_TRUTH_LOCK:
            _AGENT_TRUTH_INFLIGHT = max(0, _AGENT_TRUTH_INFLIGHT - 1)
            entry = _AGENT_TRUTH_CACHE.get(key) or {}
            entry["inflight"] = False
            if ok:
                entry["truth"] = truth
                entry["cpu"] = cpu
                entry["agentPid"] = agent_pid
                entry["exe"] = truth.get("exe", "")
                entry["at"] = time.monotonic()
            _AGENT_TRUTH_CACHE[key] = entry


def _agent_truth_schedule(key, pid, start_token, entry):
    # Called by session_agent_truth with _AGENT_TRUTH_LOCK held; it reads and writes the module
    # counters under that same lock and releases nothing.
    global _AGENT_TRUTH_INFLIGHT, _AGENT_TRUTH_ABANDONED_THREADS
    if _AGENT_TRUTH_INFLIGHT >= AGENT_TRUTH_MAX_INFLIGHT:
        return          # a wedged probe degrades this session to 'heuristic'; it never queues threads
    if time.monotonic() < _AGENT_TRUTH_BACKOFF_UNTIL:
        return          # a probe just timed out; wait for the backoff before wedging another thread
    live = [t for t in _AGENT_TRUTH_ABANDONED_THREADS if t.is_alive()]
    _AGENT_TRUTH_ABANDONED_THREADS[:] = live
    if len(live) >= _AGENT_TRUTH_MAX_ABANDONED:
        return          # wedged probe threads (and their snapshot handles) are at the ceiling
    _AGENT_TRUTH_INFLIGHT += 1
    entry["inflight"] = True
    _AGENT_TRUTH_CACHE[key] = entry
    previous = dict(entry)
    try:
        _AGENT_TRUTH_EXECUTOR.submit(_agent_truth_refresh, key, pid, start_token, previous)
    except Exception as error:
        _AGENT_TRUTH_INFLIGHT = max(0, _AGENT_TRUTH_INFLIGHT - 1)
        entry["inflight"] = False
        log(f"agent-truth probe could not be scheduled for pid {pid}: {error}")


def session_agent_truth(sess, now=None):
    """(agentTruth, agentStateSource) for a session payload. NEVER blocks and is
    never called with the state lock held for anything but a dict read: a stale or
    failed probe reports 'heuristic' and lets `session_agent_status` stand."""
    if now is None:
        now = time.monotonic()
    try:
        pid = int(getattr(sess, "child_pid", 0) or 0)
    except (TypeError, ValueError):
        pid = 0
    start_token = str(getattr(sess, "child_start_token", "") or "")
    if pid <= 0:
        return dict(AGENT_TRUTH_UNKNOWN), "heuristic"
    key = (pid, start_token)
    with _AGENT_TRUTH_LOCK:
        entry = _AGENT_TRUTH_CACHE.get(key)
        if entry is None:
            entry = {"truth": None, "at": 0.0, "cpu": 0, "agentPid": 0, "exe": "", "inflight": False}
        age = now - float(entry.get("at", 0.0) or 0.0) if entry.get("at") else float("inf")
        if age >= AGENT_TRUTH_TTL and not entry.get("inflight"):
            _agent_truth_schedule(key, pid, start_token, entry)
        truth = entry.get("truth")
    if not truth or age > AGENT_TRUTH_MAX_AGE:
        # Never probed, or the last answer is too old to be evidence of anything now.
        return (dict(truth) if truth else dict(AGENT_TRUTH_UNKNOWN)), "heuristic"
    return dict(truth), "process"


def session_owned_live_ids(session, live):
    if not isinstance(live, tuple):
        live = (True, live, "")
    ok, values, detail = live
    if not ok:
        return False, {}, detail
    pty = getattr(session, "pty", None)
    root_pid = int(getattr(pty, "pid", 0) or 0) if pty is not None else 0
    ignored = {}
    for session_id in launch_candidate_ids(getattr(session, "cmd", ""), getattr(session, "ids", None)):
        pid = (values or {}).get(session_id.lower())
        if not pid:
            continue
        owned = _pid_descends_from(pid, root_pid)
        if owned is None:
            return False, {}, f"could not verify whether pid {pid} belongs to mux session {session.name}"
        if owned:
            ignored[session_id.lower()] = pid
    return True, ignored, ""

def owner_reconnect_ignored_live(candidate_ids, child_pid, live):
    if not isinstance(live, tuple):
        live = (True, live, "")
    ok, values, detail = live
    if not ok:
        return False, {}, detail
    try:
        child_pid = int(child_pid)
    except (TypeError, ValueError):
        child_pid = 0
    if child_pid <= 0:
        return False, {}, "visible owner reconnect did not report its live child pid"
    ignored = {}
    for session_id in candidate_ids:
        pid = (values or {}).get(str(session_id).lower())
        if not pid:
            continue
        owned = _pid_descends_from(pid, child_pid)
        if owned is None:
            return False, {}, f"could not verify whether pid {pid} belongs to the reconnecting visible owner"
        if not owned:
            return False, {}, f"session {session_id} is live outside the reconnecting visible owner"
        ignored[str(session_id).lower()] = pid
    return True, ignored, ""

def adopted_owner_ignored_live(candidate_ids, child_pid, live):
    if not isinstance(live, tuple):
        live = (True, live, "")
    ok, values, detail = live
    if not ok:
        return False, {}, detail
    try:
        child_pid = int(child_pid)
    except (TypeError, ValueError):
        child_pid = 0
    if child_pid <= 0:
        return False, {}, "adopted owner did not report its target pid"
    ignored = {}
    matched = False
    for session_id in candidate_ids:
        pid = (values or {}).get(str(session_id).lower())
        if not pid:
            continue
        matched = True
        if int(pid) != child_pid:
            return False, {}, (
                f"session {session_id} belongs to pid {pid}, not adopted target pid {child_pid}"
            )
        ignored[str(session_id).lower()] = int(pid)
    if candidate_ids and not matched:
        return False, {}, "could not verify the adopted target against a live session identity"
    return True, ignored, ""


def adopted_owner_reconnect_matches(prev, adopted, child_pid):
    if not prev or not adopted or not getattr(prev, "adopted", False):
        return False
    if not (getattr(prev, "owner", False) or getattr(prev, "expected_owner", False)):
        return False
    if prev.alive():
        return False
    try:
        child_pid = int(child_pid)
        previous_pid = int(getattr(prev, "child_pid", 0) or 0)
    except (TypeError, ValueError):
        return False
    return (
        child_pid > 0
        and previous_pid == child_pid
        and _same_process_instance(child_pid, getattr(prev, "child_start_token", ""))
    )


def acquire_launch_claim(cmd="", ids=None, reason="muxd session launch", live=None, ignored_live=None):
    candidate_ids = launch_candidate_ids(cmd, ids)
    if not candidate_ids:
        return None, ""

    if live is None:
        live = try_live_session_ids()
    conflict = resume_conflict(cmd, live=_without_ignored_live(live, ignored_live), ids=candidate_ids)
    if conflict:
        return None, "refused: " + conflict_detail(conflict)

    try:
        os.makedirs(CLAIM_ROOT, exist_ok=True)
    except OSError as e:
        return None, f"couldn't create launch-claim directory: {e}"

    now = datetime.now(timezone.utc)
    targets = [(session_id, _claim_path(session_id)) for session_id in candidate_ids]
    for session_id, path in targets:
        if not os.path.exists(path):
            continue
        metadata = _read_claim_metadata(path)
        expiry = _claim_expiry(path, metadata)
        owner_is_dead_muxd = (
            str((metadata or {}).get("OwnerProcess") or "").lower() == "muxd"
            and not _pid_alive((metadata or {}).get("OwnerPid"))
        )
        if expiry <= now or owner_is_dead_muxd:
            try:
                os.remove(path)
                continue
            except FileNotFoundError:
                continue
            except OSError as e:
                return None, (
                    f"expired launch claim for session {session_id} could not be cleared ({e}); "
                    "refusing to risk a second writer"
                )
        return None, _blocking_claim_detail(session_id, path, metadata)

    expires = now + timedelta(seconds=CLAIM_TTL_SECONDS)
    metadata = {
        "SessionId": candidate_ids[0],
        "CandidateIds": candidate_ids,
        "OwnerPid": os.getpid(),
        "OwnerProcess": "muxd",
        "CreatedUtc": now.isoformat().replace("+00:00", "Z"),
        "ExpiresUtc": expires.isoformat().replace("+00:00", "Z"),
        "Reason": str(reason or "muxd session launch").strip(),
    }
    payload = json.dumps(metadata, indent=2).encode("utf-8")
    held = {}
    try:
        for session_id, path in sorted(targets, key=lambda item: item[1].lower()):
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_RDWR)
            held[path] = fd
            os.write(fd, payload)
            os.fsync(fd)
    except FileExistsError:
        LaunchClaim(candidate_ids, held).release()
        metadata = _read_claim_metadata(path)
        return None, _blocking_claim_detail(session_id, path, metadata)
    except Exception as e:
        LaunchClaim(candidate_ids, held).release()
        return None, f"couldn't reserve launch for session {session_id}: {e}"

    second_live = _without_ignored_live(try_live_session_ids(), ignored_live)
    conflict = resume_conflict(cmd, live=second_live, ids=candidate_ids)
    if conflict:
        LaunchClaim(candidate_ids, held).release()
        return None, "refused: " + conflict_detail(conflict)
    return LaunchClaim(candidate_ids, held), "reserved"


def _quarantine_claim_path(path):
    # <id>-<digest>.claim.json -> <id>-<digest>.claim.bad, so a poisoned file stops being read as a
    # claim (the sweep and acquire both only look at *.claim.json) without ever being destroyed.
    base = path[:-len(".json")] if path.lower().endswith(".claim.json") else path
    return base + ".bad"


def sweep_launch_claims(now=None):
    """Garbage-collect abandoned launch claims out of the SHARED claim directory.

    Claim files are self-describing, so muxd can reap the whole directory without knowing which
    process wrote each one (the WinUI app writes claims here too). The rules are deliberately
    conservative — a stale claim only costs a refused launch, a wrongly-deleted one costs a
    duplicate writer on a live agent session, which is the exact corruption CLAIM_ROOT exists
    to prevent:
      * ExpiresUtc <= now                    -> delete (the writer itself promised it'd be gone)
      * OwnerProcess == 'muxd' + dead pid    -> delete (that was us; nobody is coming back). The pid
                                                must be readable AND provably dead — a muxd claim with
                                                a missing/garbage OwnerPid is unverifiable, not dead.
      * unreadable / not a JSON object       -> quarantine to *.claim.bad, NEVER delete
      * anything else                        -> keep, even when the owner can't be verified;
                                                claims without a parseable ExpiresUtc fall back to
                                                mtime + TTL, so a fresh one is never touched.
    Returns (removed, quarantined, kept) as lists of paths. Safe to call repeatedly: a second pass
    over the same directory is a no-op.
    """
    now = now or datetime.now(timezone.utc)
    removed, quarantined, kept = [], [], []
    try:
        names = sorted(os.listdir(CLAIM_ROOT))
    except FileNotFoundError:
        return removed, quarantined, kept
    except OSError as e:
        log(f"launch-claim sweep could not read {CLAIM_ROOT}: {e}")
        return removed, quarantined, kept

    for name in names:
        if not name.lower().endswith(".claim.json"):
            continue                                   # already-quarantined *.claim.bad included
        path = os.path.join(CLAIM_ROOT, name)
        if not os.path.isfile(path):
            continue

        metadata = _read_claim_metadata(path)
        if metadata is None:
            target = _quarantine_claim_path(path)
            try:
                os.replace(path, target)               # replace, not rename: re-quarantining is idempotent
                quarantined.append(target)
                log(f"launch-claim sweep quarantined unreadable claim {name} -> {os.path.basename(target)}")
            except OSError as e:
                kept.append(path)
                log(f"launch-claim sweep could not quarantine {name}: {e}")
            continue

        expired = _claim_expiry(path, metadata) <= now
        try:
            owner_pid = int(metadata.get("OwnerPid"))
        except (TypeError, ValueError):
            owner_pid = 0                              # no usable pid == unverifiable, NOT proven dead
        dead_muxd_owner = (
            str(metadata.get("OwnerProcess") or "").lower() == "muxd"
            and owner_pid > 0
            and not _pid_alive(owner_pid)
        )
        if not (expired or dead_muxd_owner):
            kept.append(path)
            continue
        try:
            os.remove(path)
        except FileNotFoundError:
            pass                                       # someone else reaped it; same outcome
        except OSError as e:
            kept.append(path)
            log(f"launch-claim sweep could not remove {name}: {e}")
            continue
        removed.append(path)
        log(f"launch-claim sweep removed {'expired' if expired else 'dead-owner'} claim {name}")

    return removed, quarantined, kept


_CLAIM_SWEEP_LAST = 0.0


def maybe_sweep_launch_claims(force=False):
    # The status pump ticks every ~5s but the sweep only needs ~60s granularity, and a relay
    # reconnect restarts that pump — so the divider is a monotonic clock rather than a tick
    # counter, and reconnect churn can't turn the sweep into a hot loop over the claim directory.
    global _CLAIM_SWEEP_LAST
    now = time.monotonic()
    if not force and _CLAIM_SWEEP_LAST and (now - _CLAIM_SWEEP_LAST) < CLAIM_SWEEP_SECONDS:
        return None
    _CLAIM_SWEEP_LAST = now
    try:
        return sweep_launch_claims()
    except Exception as e:                             # a sweep failure must never kill the pump
        log(f"launch-claim sweep failed: {e}")
        return None


WATCH = {
    "last_tick": time.monotonic(),
    "last_lag": 0.0,
    "max_lag": 0.0,
    "local_active": 0,
    "local_total": 0,
    "local_errors": 0,
    "last_local_ms": 0.0,
    "last_local_t": "",
    "last_local_peer": "",
}
WATCH_LOCK = threading.Lock()
WATCHDOG_STARTED = False


SESSION_OUT_BUDGET_BYTES = max(65536, int(ENV.get("RELAY_SESSION_OUT_BUDGET", str(1 << 20))))
# Frame bound per session, a BACKSTOP behind the byte budget. A byte budget alone does not bound
# the ENTRY count: a million 1-byte chunks fit inside a 1MiB budget and cost a million deque slots.
# Deliberately loose (not 64): the byte budget is the real policy, and anything tight enough to
# fire on ordinary backlog would gap quiet sessions — a session sitting on 200 short lines while
# the link stalls is not flooding. At 4096 frames this can only win the race when the average
# chunk is under 256B, i.e. exactly the pathology the byte budget cannot see.
RELAY_SESSION_QUEUE_MAX = max(8, int(ENV.get("RELAY_SESSION_QUEUE_MAX", "4096")))

class RelayOutQueue:
    """Per-session, byte-bounded relay egress drained ROUND-ROBIN into the relay ws.

    The old single shared queue (maxsize 64, silent tail-drop) let ONE flooding session starve
    every other: `yes` in tab A filled all 64 slots each 12ms tick, so tab B's 100 lines were
    dropped on the floor with nothing but a counter to show for it. Now each session owns its own
    ~1MiB budget and its own deque; a flood can only ever exhaust its OWN budget.

    On per-session overflow we drop only THAT session's queued output — whole coalesced frames,
    which is a frame boundary, so a partial escape sequence can never egress — and enqueue an
    explicit `{"t":"resync","s":name}` frame. The relay answers it with CLEAR + scrollback replay
    for that session's viewers, so the gap self-heals into a correct screen instead of silently
    corrupting one. Bounded memory is kept; the silence is what's gone.

    Keeps the asyncio.Queue surface the call sites already use (put_nowait / get_nowait / await
    get() / .dropped), so only pump_out grows a branch."""

    _MAX_TRACKED = 256

    def __init__(self, budget=None, maxsize=None):
        self.budget = int(budget or SESSION_OUT_BUDGET_BYTES)
        self.maxsize = int(maxsize or RELAY_SESSION_QUEUE_MAX)
        self._queues = {}            # session name -> deque of (kind, name, data)
        self._bytes = {}             # session name -> queued output bytes
        self._order = []             # round-robin ring, insertion-ordered
        self._cursor = 0
        self._control = collections.deque()   # every non-"o" kind; drained BEFORE terminal bytes
        self._dropped = {}           # session name -> chunks this session alone lost
        self._resync_pending = set()
        self._wake = asyncio.Event()
        self.resyncs = 0

    @property
    def dropped(self):
        return sum(self._dropped.values())

    @dropped.setter
    def dropped(self, value):
        # The reconnect reset does `outq.dropped = 0`; that must zero every shard's tally.
        self._dropped.clear()
        if value:
            self._dropped[""] = int(value)

    def per_session_dropped(self):
        """{session name: chunks dropped} for shards that actually lost something.

        A single global counter could not answer the only question that matters when output goes
        missing: WHICH tab is flooding."""
        return {k: v for k, v in self._dropped.items() if v}

    def forget(self, name):
        """Drop a gone session's shard. Its queued output can never be delivered anywhere."""
        key = name or ""
        self._queues.pop(key, None)
        self._bytes.pop(key, None)
        self._dropped.pop(key, None)
        self._resync_pending.discard(key)
        if key in self._order:
            self._order = [k for k in self._order if k != key]
            self._cursor = 0

    def _track(self, key):
        q = self._queues.get(key)
        if q is None:
            if len(self._order) >= self._MAX_TRACKED:
                self._prune_idle()
            q = self._queues[key] = collections.deque()
            self._bytes[key] = 0
            self._order.append(key)
        return q

    def _prune_idle(self):
        idle = [k for k in self._order if not self._queues.get(k)]
        for k in idle:
            self._queues.pop(k, None)
            self._bytes.pop(k, None)
            self._resync_pending.discard(k)
        if idle:
            self._order = [k for k in self._order if k not in set(idle)]
            self._cursor = 0
        for k in [k for k, v in self._dropped.items() if not v]:
            self._dropped.pop(k, None)

    def put_nowait(self, item):
        kind, name, data = item
        key = name or ""
        if kind != "o":
            # Control frames ride their own shard. A `("dead", name, "")` is a session-list refresh;
            # queued behind a flooding tab's terminal bytes it arrives seconds late, so the relay
            # shows a zombie session the whole time. It is never dropped and never waits on bytes.
            self._control.append((kind, key, data))
            self._wake.set()
            return True
        q = self._track(key)
        size = len(data) if isinstance(data, (bytes, bytearray, memoryview)) else 0
        if self._bytes[key] + size > self.budget or len(q) >= self.maxsize:
            # This session alone blew its budget (bytes OR frames). Drop ITS backlog at frame
            # boundaries; control frames were never in here to lose.
            self._dropped[key] = self._dropped.get(key, 0) + len(q)
            q.clear()
            self._bytes[key] = 0
            if key not in self._resync_pending:
                self._resync_pending.add(key)
                self.resyncs += 1
                self._control.append(("resync", key, b""))
            self._wake.set()
            return False           # the overflowing chunk goes too; the resync replay supersedes it
        q.append((kind, key, data))
        self._bytes[key] = self._bytes[key] + size
        self._wake.set()
        return True

    def _pop(self):
        if self._control:
            item = self._control.popleft()
            if item[0] == "resync":
                self._resync_pending.discard(item[1])
            return item
        total = len(self._order)
        for step in range(total):
            index = (self._cursor + step) % total
            key = self._order[index]
            q = self._queues.get(key)
            if not q:
                continue
            item = q.popleft()
            if item[0] == "o":
                self._bytes[key] = max(0, self._bytes[key] - len(item[2]))
            elif item[0] == "resync":
                self._resync_pending.discard(key)
            self._cursor = (index + 1) % total
            return item
        return None

    def get_nowait(self):
        item = self._pop()
        if item is None:
            raise asyncio.QueueEmpty
        return item

    async def get(self):
        while True:
            item = self._pop()
            if item is not None:
                return item
            self._wake.clear()
            item = self._pop()          # re-check: a producer may have raced the clear
            if item is not None:
                return item
            await self._wake.wait()

    def qsize(self):
        return len(self._control) + sum(len(q) for q in self._queues.values())

    def empty(self):
        return self.qsize() == 0


# The relay-egress fanout role is played by RelayOutQueue itself: it already owns one shard per
# session plus a control shard and drains them round-robin, so a separate wrapper would only be a
# second sharding layer over an already-sharded queue.
RelayFanout = RelayOutQueue

# --- relay-link command dispatch ---------------------------------------------------------------
# The relay host link used to be read by `async for raw in ws` with every frame handled INLINE: one
# slow command (another session's 800 KB `sb` attach, a stalled tee, a 12 s kill) held the loop and
# so delayed every other session's input/watch/resize/grid-take, even though terminal output (its own
# task) kept flowing. RelayDispatcher separates reading from handling: the read loop only calls
# `submit`, which is synchronous and never awaits a handler.
#
# Ordering contract (what the old strictly-serial loop gave for free, now stated):
#   * Frames are routed to a LANE. Every session has its own lane; frames with no valid session name
#     share the control lane. Within a lane frames run strictly one at a time, in arrival order -
#     typed input, resize/owner frames, create-then-input, and kill-then-whatever are therefore all
#     ordered exactly as before. A kill fences later frames of that session: they run after it and
#     see the session gone.
#   * Different lanes run concurrently, so a wedged lane cannot starve another.
#   * A frame that touches two names (rename name -> to) is enqueued on BOTH lanes in one atomic step
#     and runs only when it reaches the head of both, alone in each. Submission order is a single
#     global order, so two such frames can never wait on each other.
#   * Lanes are created on demand and removed when drained: an idle link holds no extra tasks.
# Backpressure: a lane holds at most RELAY_DISPATCH_LANE_MAX frames / RELAY_DISPATCH_LANE_BYTES bytes
# that have not started. Past that `submit` raises RelayDispatchOverflow and the caller drops the LINK
# (close 1013) - typed input is never silently discarded, and the reconnect resynchronises the relay.
# The old design reached the same end more slowly: a wedged handler stopped the read loop until the
# link's ping timeout cut it.
RELAY_DISPATCH_LANE_MAX = max(8, int(ENV.get("RELAY_DISPATCH_LANE_MAX", "1024")))
RELAY_DISPATCH_LANE_BYTES = max(65536, int(ENV.get("RELAY_DISPATCH_LANE_BYTES", str(16 * 1024 * 1024))))
RELAY_DISPATCH_DRAIN_GRACE = max(0.0, float(ENV.get("RELAY_DISPATCH_DRAIN_GRACE", "10")))
RELAY_CONTROL_LANE = "ctl"


class RelayDispatchOverflow(Exception):
    """A lane's backlog passed its bound; the link must be dropped rather than a frame lost."""


def relay_frame_lanes(raw, session_at):
    """The ordered lanes a relay frame must be serialised on: ("s:<name>",) for a frame about one
    session, both names for a rename, ("ctl",) otherwise. Never raises - an unreadable frame goes to
    the control lane and the handler drops it exactly as it always did."""
    try:
        if isinstance(raw, (bytes, bytearray, memoryview)):
            decoded = decode_host_binary(raw, len(session_at), session_at)
            return ("s:" + decoded[1],) if decoded else (RELAY_CONTROL_LANE,)
        m = json.loads(raw)
        if not isinstance(m, dict):
            return (RELAY_CONTROL_LANE,)
        name = strict_mux_name(m.get("s", ""))
        if not name:
            return (RELAY_CONTROL_LANE,)
        if m.get("t") == "rename":
            target = strict_mux_name(m.get("to", ""))
            if target and target != name:
                return ("s:" + name, "s:" + target)
        return ("s:" + name,)
    except Exception:
        return (RELAY_CONTROL_LANE,)


class _RelayJoin:
    __slots__ = ("need", "arrived", "ready", "done")

    def __init__(self, need):
        self.need = need
        self.arrived = 0
        self.ready = asyncio.Event()
        self.done = asyncio.Event()


class _RelayLane:
    __slots__ = ("name", "queue", "bytes", "worker")

    def __init__(self, name):
        self.name = name
        self.queue = collections.deque()
        self.bytes = 0
        self.worker = None


class RelayDispatcher:
    def __init__(self, handler, lanes_of, *, lane_max=None, lane_bytes=None, on_start=None):
        self._handler = handler
        self._lanes_of = lanes_of
        self._lane_max = RELAY_DISPATCH_LANE_MAX if lane_max is None else lane_max
        self._lane_bytes = RELAY_DISPATCH_LANE_BYTES if lane_bytes is None else lane_bytes
        self._on_start = on_start
        self._lanes = {}
        self._closed = False

    def lane_depths(self):
        return {name: len(lane.queue) for name, lane in self._lanes.items()}

    def submit(self, raw):
        """Enqueue one frame. Synchronous, so the read loop never waits on a handler."""
        if self._closed:
            raise RuntimeError("relay dispatcher is closed")
        # t_ws_recv: stamp on entry, before frame classification in _lanes_of, so the reported
        # t_handler_start - t_ws_recv includes the dispatcher's own parse cost.
        received_at = time.perf_counter()
        size = len(raw)
        names = tuple(dict.fromkeys(self._lanes_of(raw)))
        lanes = []
        for name in names:
            lane = self._lanes.get(name)
            if lane is None:
                lane = self._lanes[name] = _RelayLane(name)
            lanes.append(lane)
        for lane in lanes:
            if len(lane.queue) >= self._lane_max or lane.bytes + size > self._lane_bytes:
                for stale in lanes:   # a lane created only for this frame must not linger
                    if not stale.queue and stale.worker is None:
                        self._lanes.pop(stale.name, None)
                raise RelayDispatchOverflow(lane.name)
        join = _RelayJoin(len(lanes)) if len(lanes) > 1 else None
        entry = (raw, size, received_at, join, lanes[0])
        for lane in lanes:
            lane.queue.append(entry)
            lane.bytes += size
            if lane.worker is None:
                lane.worker = asyncio.get_running_loop().create_task(self._run(lane))

    async def _run(self, lane):
        try:
            while lane.queue:
                raw, size, received_at, join, primary = lane.queue.popleft()
                lane.bytes -= size
                if join is not None:
                    join.arrived += 1
                    if join.arrived == join.need:
                        join.ready.set()
                    if primary is not lane:
                        await join.done.wait()
                        continue
                try:
                    if join is not None:
                        await join.ready.wait()
                    started_at = time.perf_counter()
                    if self._on_start is not None:
                        self._on_start(lane.name, started_at - received_at)
                    await self._handler(raw)
                except asyncio.CancelledError:
                    raise
                except Exception as error:
                    # The handler contains its own failures; this only keeps the lane alive if that
                    # containment itself was bypassed.
                    log(f"[relay] dispatch lane {lane.name} handler raised: {error!r}")
                finally:
                    if join is not None:
                        join.done.set()
        finally:
            lane.worker = None
            if not lane.queue and self._lanes.get(lane.name) is lane:
                del self._lanes[lane.name]

    async def close(self, grace=None):
        """Stop accepting frames, let queued and in-flight handlers finish (a half-run kill or create
        is worse than a late one), and cancel only what is still running after `grace` seconds."""
        self._closed = True
        grace = RELAY_DISPATCH_DRAIN_GRACE if grace is None else grace
        workers = [lane.worker for lane in list(self._lanes.values()) if lane.worker is not None]
        if not workers:
            return
        _done, pending = await asyncio.wait(workers, timeout=grace)
        if pending:
            log(f"[relay] dispatch drain timed out after {grace}s; cancelling {len(pending)} lane(s)")
            for worker in pending:
                worker.cancel()
            await asyncio.gather(*pending, return_exceptions=True)


LOCAL_VIEWER_QUEUE_MAX = 64          # ~768ms of link/loop-lag tolerance (was 4 = ~48ms -> spurious detaches)
LOCAL_VIEWER_SLOW = object()

class LocalViewerQueue(asyncio.Queue):
    """Per-local-viewer output queue that makes a dropped chunk an OBSERVABLE fact.

    The overflow policy is unchanged and deliberate: a brief lag must NOT detach a local terminal
    (that was the "[muxctl] detached" bug), so a full queue evicts its OLDEST chunk rather than
    refusing the newest. What was missing is the accounting. The drop used to happen inline in
    fanout_local_output and leave no trace anywhere; the only healing was redraw_nudge, which
    returns immediately unless the session holds the alternate screen — so an ordinary shell
    viewer rendered a screen with a hole in it and nothing, anywhere, knew.

    Every eviction now lands in dropped_chunks / dropped_bytes, and gap_seq counts GAP EPISODES
    rather than evictions: one contiguous burst of drops is a single gap (fifty back-to-back
    evictions while the reader is stalled are one hole in the stream, not fifty), and gap_seq only
    advances again once an offer has succeeded in between. gap_seq is strictly monotonic across
    the queue's life and never decreases, so a resync consumer can compare it against the last
    value it acted on and tell a fresh gap from one it has already healed.

    Subclasses asyncio.Queue so the consumer side (`await lq.get()`, the LOCAL_VIEWER_SLOW
    sentinel, sizing) is untouched — only producers move to offer()."""

    def __init__(self, maxsize=LOCAL_VIEWER_QUEUE_MAX):
        super().__init__(maxsize=maxsize)
        self.dropped_chunks = 0
        self.dropped_bytes = 0
        self.gap_seq = 0
        self._gap_open = False

    def offer(self, data):
        """Enqueue `data`, evicting the oldest chunk if full. True == lossless, False == a gap."""
        if not self.full():
            self.put_nowait(data)
            self._gap_open = False
            return True
        try:
            evicted = self.get_nowait()
        except asyncio.QueueEmpty:
            evicted = None
        if evicted is not None:
            try:
                self.dropped_bytes += len(evicted)
            except TypeError:
                pass                       # sentinels (LOCAL_VIEWER_SLOW) have no length
        self.dropped_chunks += 1
        if not self._gap_open:
            self.gap_seq += 1              # one contiguous burst of drops == one gap episode
            self._gap_open = True
        self.put_nowait(data)
        return False

def fanout_local_output(session, data):
    for local_queue in list(session.local):
        if not local_queue.offer(data):
            if isinstance(session, OwnerSession):
                if local_queue.gap_seq != getattr(local_queue, "_redraw_gap_seq", 0):
                    local_queue._redraw_gap_seq = local_queue.gap_seq
                    session._send_owner({"t": "redraw"})
            else:
                try:
                    redraw_nudge(session)
                except Exception:
                    pass

async def pump_local_viewer(ws, session, local_queue):
    while True:
        data = await local_queue.get()
        if data is LOCAL_VIEWER_SLOW:
            await ws.close(code=1013, reason="local viewer is not draining output")
            return
        await ws.send(data)
        if isinstance(session, OwnerSession) and local_queue.empty():
            drops = local_queue.dropped_chunks
            if drops != getattr(local_queue, "_redraw_after_drain_drops", 0):
                local_queue._redraw_after_drain_drops = drops
                session._send_owner({"t": "redraw"})

def attach_replay_payload(session, sb_limit):
    """First frame for a new viewer. With scrollback disabled (sb<=0) the MODE PREFIX must still
    go out: it is what tells the client the app owns the wheel (alt screen / mouse tracking).
    Gating the whole frame on sb>0 silently resurrected the 'local terminal cannot scroll' bug
    under MUXCTL_SCROLLBACK=0."""
    if sb_limit > 0:
        return session.scrollback(sb_limit)
    return session.replay_state.prefix()

def redraw_nudge(session):
    """Force a full repaint from a full-screen TUI by wiggling the PTY size (SIGWINCH) — alt-screen only,
    rate-limited. The running TUI is the authoritative screen model, so this GUARANTEES a newly-attached or
    resynced viewer sees a complete screen instead of a mid-stream diff fragment (the black-with-a-sliver
    class). Input-free; the net size is unchanged."""
    try:
        modes = getattr(getattr(session, "replay_state", None), "private_modes", None)
        if not modes or not (modes & {47, 1047, 1049}):
            return
    except Exception:
        return
    now = time.time()
    if now - getattr(session, "_last_nudge", 0.0) < 1.0:
        return
    pty = getattr(session, "pty", None)
    if pty is None or not hasattr(pty, "setwinsize"):
        return
    session._last_nudge = now
    rows = max(2, int(getattr(session, "rows", 40)))
    cols = max(2, int(getattr(session, "cols", 140)))
    try:
        pty.setwinsize(max(1, rows - 1), cols)
        pty.setwinsize(rows, cols)
    except Exception:
        pass

def repaint_viewer(session):
    """R5: make a newly-attached / re-attached / resynced viewer of an INLINE app get a fresh frame.

    redraw_nudge is alt-screen-only (a size wiggle needs a full-screen TUI to answer it), so a gateway
    rendering inline on the MAIN screen never repainted for a new viewer - the viewer saw whatever cells
    were already in the ring. The app's own frame is the authoritative screen and only the app can redraw
    it, so an app that enabled focus reporting (DECSET 1004) is asked to: FOCUS_IN makes the gateway blank
    its frame buffers and re-emit the whole block (requestViewerRepaint), no resize needed. Gated on 1004
    so a shell that never asked receives nothing, rate-limited 1/s to match the alt wiggle and the app's
    own VIEWER_REPAINT_INTERVAL_MS. Alt screens keep the existing size wiggle."""
    try:
        modes = set(getattr(getattr(session, "replay_state", None), "private_modes", None) or ())
    except Exception:
        modes = set()
    if modes & {47, 1047, 1049}:
        redraw_nudge(session)                      # alt screen: the SIGWINCH wiggle owns it
        return
    if 1004 not in modes:
        return                                     # no focus reporting -> the app cannot be asked
    now = time.time()
    if now - getattr(session, "_last_focus_inject", 0.0) < 1.0:
        return
    session._last_focus_inject = now
    try:
        session.write(FOCUS_IN)
    except Exception as e:
        log(f"[{session.name}] focus-in repaint injection failed: {e}")

class AsyncRLock:
    def __init__(self):
        self._lock = asyncio.Lock()
        self._owner = None
        self._depth = 0

    async def __aenter__(self):
        task = asyncio.current_task()
        if self._owner is task:
            self._depth += 1
            return self
        await self._lock.acquire()
        self._owner = task
        self._depth = 1
        return self

    async def __aexit__(self, exc_type, exc, tb):
        task = asyncio.current_task()
        if self._owner is not task:
            raise RuntimeError("async state lock released by a non-owner task")
        self._depth -= 1
        if self._depth == 0:
            self._owner = None
            self._lock.release()

    def owned_by_current_task(self):
        return self._owner is asyncio.current_task()

async def run_state_transaction(lock, operation):
    if lock.owned_by_current_task():
        return await operation()

    async def execute():
        async with lock:
            return await operation()

    transaction = asyncio.create_task(execute())
    try:
        return await asyncio.shield(transaction)
    except asyncio.CancelledError:
        while not transaction.done():
            try:
                await asyncio.shield(transaction)
            except asyncio.CancelledError:
                continue
        if not transaction.cancelled():
            try:
                transaction.result()
            except Exception as error:
                log(f"state transaction failed after caller cancellation: {error}")
        raise

async def supervise_background(name, factory, restart_delay=1.0):
    while True:
        try:
            await factory()
            log(f"[supervisor] {name} returned unexpectedly; restarting")
        except asyncio.CancelledError:
            raise
        except Exception as error:
            log(f"[supervisor] {name} failed: {type(error).__name__}: {error}; restarting")
        await asyncio.sleep(max(0.01, restart_delay))

def start_supervised_background(registry, name, factory, restart_delay=1.0):
    task = asyncio.create_task(
        supervise_background(name, factory, restart_delay=restart_delay),
        name=f"muxd-{name}",
    )
    registry.add(task)

    def completed(done):
        registry.discard(done)
        if done.cancelled():
            return
        try:
            error = done.exception()
        except asyncio.CancelledError:
            return
        if error is not None:
            log(f"[supervisor] {name} supervisor exited: {type(error).__name__}: {error}")

    task.add_done_callback(completed)
    return task

def watch_snapshot():
    with WATCH_LOCK:
        return dict(WATCH)

def clean_terminal_text(s):
    # xterm/codex emits CSI sequences with intermediate bytes, e.g. ESC[0 q.
    # Older sanitizing stripped ESC but left "[0 q", so remove those leftovers too.
    s = ANSI_RE.sub("", str(s or ""))
    s = STALE_CSI_RE.sub("", s)
    return CTRL_RE.sub("", s)


class TerminalReplayState:
    def __init__(self):
        self._lock = threading.RLock()
        self._scan_tail = b""
        self.private_modes = set()
        self.cursor_visible = None
        # Kitty keyboard protocol stack: saved flag sets bottom -> top, current flags in kitty_flags.
        self.kitty_stack = []
        self.kitty_flags = 0

    def _apply_kitty(self, kind, params):
        parts = []
        for raw in params.split(b";"):
            try:
                parts.append(int(raw) if raw else None)
            except ValueError:
                parts.append(None)
        if kind == b">":
            flags = parts[0] if parts and parts[0] is not None else 0
            self.kitty_stack.append(self.kitty_flags)
            if len(self.kitty_stack) > 64:
                self.kitty_stack.pop(0)
            self.kitty_flags = flags
        elif kind == b"<":
            n = parts[0] if parts and parts[0] is not None else 1
            while n > 0:
                if self.kitty_stack:
                    self.kitty_flags = self.kitty_stack.pop()
                else:
                    self.kitty_flags = 0
                    break
                n -= 1
        elif kind == b"=":
            flags = parts[0] if parts and parts[0] is not None else 0
            mode = parts[1] if len(parts) > 1 and parts[1] is not None else 1
            if mode == 2:
                self.kitty_flags |= flags
            elif mode == 3:
                self.kitty_flags &= ~flags
            else:
                self.kitty_flags = flags

    def ingest(self, data):
        with self._lock:
            prev_len = len(self._scan_tail)
            scan = self._scan_tail + bytes(data or b"")
            for match in PRIVATE_MODE_RE.finditer(scan):
                enabled = match.group(2) == b"h"
                for raw_mode in match.group(1).split(b";"):
                    try:
                        mode = int(raw_mode)
                    except ValueError:
                        continue
                    if mode == 25:
                        self.cursor_visible = enabled
                    elif mode in REPLAY_PRIVATE_MODES:
                        if enabled:
                            self.private_modes.add(mode)
                        else:
                            self.private_modes.discard(mode)
            # Kitty push/pop is NOT idempotent: only sequences whose final byte landed in the NEW data
            # are applied, so re-scanning the carried tail never double-pushes.
            for match in KITTY_KEYBOARD_RE.finditer(scan):
                if match.end() <= prev_len:
                    continue
                self._apply_kitty(match.group(1), match.group(2))
            self._scan_tail = scan[-64:]

    def prefix(self):
        with self._lock:
            cursor_visible = self.cursor_visible
            private_modes = tuple(sorted(self.private_modes))
            kitty_stack = list(self.kitty_stack)
            kitty_flags = self.kitty_flags
        out = []
        if cursor_visible is not None:
            out.append(b"\x1b[?25" + (b"h" if cursor_visible else b"l"))
        for mode in private_modes:
            out.append(f"\x1b[?{mode}h".encode("ascii"))
        # Rebuild the exact Kitty stack in the viewer. A repair/repaint can land on a client that already
        # holds an older stack, so FIRST reset past the bottom of that stack (a pop beyond depth clears it
        # per the protocol); otherwise an old saved entry could survive under the rebuilt state and a
        # later pop would restore the wrong flags. The saved stack's bottom entry is the flags value that
        # was current before the first push: set it with CSI = without pushing (a push would add an
        # artificial zero entry below it), then push every following saved entry, then the current flags.
        if kitty_stack or kitty_flags:
            out.append(b"\x1b[<999u")
        if kitty_stack:
            out.append(f"\x1b[={kitty_stack[0]}u".encode("ascii"))
            for saved in kitty_stack[1:]:
                out.append(f"\x1b[>{saved}u".encode("ascii"))
            out.append(f"\x1b[>{kitty_flags}u".encode("ascii"))
        elif kitty_flags:
            out.append(f"\x1b[={kitty_flags}u".encode("ascii"))
        return b"".join(out)


class Session:
    def __init__(self, name, cmd, cwd, cols, rows, loop, outq, heal=False, spawn_now=True,
                 ids=None, session_id="", aliases=None, session_uuid=""):
        self.name, self.cmd, self.cwd = name, cmd or "", cwd or DEFAULT_CWD
        self.session_id, self.aliases, self.ids = resolve_session_identity(
            self.cmd, session_id, aliases, ids
        )
        self.session_uuid = str(session_uuid or ("s-" + os.urandom(16).hex()))
        self.claim_paths = []
        self._launch_claim = None
        self.expected_owner = False
        self.owner_key = ""
        self.adopted = False
        self.external_owner = False
        self.identity_pending = False
        self.lifecycle = "active" if spawn_now else "dormant"
        self.last_alive_utc = ""
        self.custody_expires_utc = ""
        custody_refresh(self)
        self.child_pid = 0
        self.child_start_token = ""
        # The child app's own tab title (OSC 0/1/2, reported by the tee). Display only: `name` stays the
        # stable identity the relay and muxd address. Empty until the app sets one.
        self.title = ""
        self.stop_disposition = ""
        self.generation_id = "g" + os.urandom(16).hex()
        self.operation_key = ""
        self.operation_fingerprint = ""
        self.operation_created = False
        self.heal = bool(heal)          # opt-in: ONLY healed (user-armed) sessions auto-start at boot / auto-respawn
        self.cols, self.rows = max(20, cols or 140), max(8, rows or 40)
        self.created = time.time(); self.last_out = time.time()
        self.ring = collections.deque(); self.ring_len = 0
        self.ring_meta = collections.deque()    # per-chunk (raw_start, raw_end, first_ground, last_ground)
        self._ring_lock = threading.RLock()
        self.emap_strip = ElementMapStrip()     # ring-only: `pending` keeps the OSC verbatim
        self.replay_state = TerminalReplayState()
        # Positional replay coordinate: `stream_bytes` counts the raw bytes handed to the forward
        # queue (the same bytes the relay receives), and every ring chunk records the raw span it was
        # taken from. `stream_dirty` is set when the queue drops a prefix, which leaves a hole the
        # relay can never receive; positional replies are refused until a resync re-bases the stream.
        self.stream_bytes = 0
        self.stream_dirty = False
        self.ground = VtBoundaryTracker()
        self.dead = False; self.user_killed = False
        self.deaths = []
        self.loop, self.outq = loop, outq
        self.pending = bytearray(); self.plock = threading.Lock()   # output coalescing (flushed by the pump)
        # Set by the PTY reader thread the instant it buffers new output, so the flush pump can wake and
        # send at once instead of always waiting a fixed tick. The old fixed 12ms sleep rounded up to the
        # Windows ~15.6ms system timer, which WAS the bulk of measured "local" latency (p50 15.5ms, of
        # which output 13.8ms). A single echo now goes out immediately; a burst still coalesces.
        self.wake = None                                            # asyncio.Event, bound at creation / restore
        self.local = set()                                          # local (muxctl) viewer queues — fanned the same output
        self.local_sizes = {}
        self.remote_size_active = False
        self.wq = queue.Queue()                                     # input write queue → serialized, chunked writes
        self._writer_lock = threading.Lock()
        self._writer_thread = None
        self._writer_pty = None
        self.pty = None
        if spawn_now: self.spawn()
        else: self.dead = True          # placeholder tab: NOTHING runs until the user attaches (revive) or arms it

    def spawn(self):
        self.lifecycle = "starting"
        shell_args = ["powershell.exe", "-NoLogo"]
        if PROFILE.name != "production":
            # An isolated profile must not inherit the user's interactive PowerShell profile.
            shell_args.append("-NoProfile")
        cmdline = subprocess.list2cmdline(shell_args)
        direct_cmd = False
        if self.cmd:
            encoded = base64.b64encode(self.cmd.encode("utf-16le")).decode("ascii")
            cmdline = subprocess.list2cmdline(shell_args + ["-NoExit", "-EncodedCommand", encoded])
            direct_cmd = True
        with _CONPTY_SPAWN_LOCK:
            with _ORPHANED_CONPTY_LOCK:
                # Expired baselines are popped by the reaper, so a non-empty dict means a LIVE
                # quarantine. Deliberately no expiry check here: this runs under the spawn lock.
                if _PENDING_CONPTY_BASELINES:
                    blocking = next(iter(_PENDING_CONPTY_BASELINES.values()))
                    raise RuntimeError(
                        "ConPTY custody is quarantined pending orphan-host discovery: "
                        f"{blocking.get('reason', '')}"
                    )
            conpty_hosts_before = _conpty_host_process_records(os.getpid())
            try:
                try:
                    pty = PtyProcess.spawn(cmdline, dimensions=(self.rows, self.cols), cwd=self.cwd)
                except Exception:
                    if not self.cmd:
                        raise
                    # If a saved command hits a Windows command-line edge case, keep the session usable and
                    # fall back to typing the command into an already-started shell.
                    pty = PtyProcess.spawn(subprocess.list2cmdline(shell_args), dimensions=(self.rows, self.cols), cwd=self.cwd)
                    direct_cmd = False
            except Exception:
                try:
                    orphaned = _new_conpty_host_processes(conpty_hosts_before, timeout=0.2)
                    retained, failures = _terminate_conhost_records(orphaned, timeout=3)
                    if retained:
                        _retain_orphaned_conpty_hosts(retained, f"failed spawn for {self.name}")
                        log(f"[{self.name}] failed spawn leaked ConPTY hosts: {'; '.join(failures)}")
                except OSError as error:
                    _retain_pending_conpty_baseline(
                        conpty_hosts_before,
                        f"failed spawn for {self.name}",
                    )
                    log(f"[{self.name}] could not enumerate ConPTY hosts after failed spawn: {error}")
                raise
            try:
                owned_conhosts = _new_conpty_host_processes(conpty_hosts_before)
            except OSError as error:
                _abort_uncustodied_pty(pty, conpty_hosts_before, self.name)
                raise RuntimeError("could not establish ConPTY host process custody") from error
            if os.name == "nt" and not owned_conhosts:
                _abort_uncustodied_pty(pty, conpty_hosts_before, self.name)
                raise RuntimeError("could not establish ConPTY host process custody")
            pty._muxd_conhost_lock = threading.Lock()
            pty._muxd_conhost_processes = owned_conhosts
        self.pty = pty
        self.dead = False
        self.child_pid = int(getattr(self.pty, "pid", 0) or 0)
        self.child_start_token = _process_start_token(self.child_pid)
        self.lifecycle = "active"
        self._ensure_writer()
        t = threading.Thread(target=self._reader, args=(self.pty,), daemon=True); t.start()
        if self.cmd and not direct_cmd:
            threading.Timer(0.8, self._type_cmd, args=(self.pty,)).start()
        log(f"[{self.name}] spawned pty ({self.cols}x{self.rows}) cmd={'direct' if direct_cmd else ('typed' if self.cmd else 'no')}")

    def _type_cmd(self, pty):
        try:
            if pty is self.pty and not self.dead: pty.write(self.cmd + "\r")
        except Exception as e: log(f"[{self.name}] type_cmd failed: {e}")

    def _reader(self, pty):
        while True:
            try: data = pty.read(8192)
            except Exception:
                if pty is self.pty:
                    self.dead = True
                    writer_stopped = self.stop_input_writer()
                    if not writer_stopped:
                        log(f"[{self.name}] input writer did not stop after PTY EOF")
                    self.loop.call_soon_threadsafe(self.outq.put_nowait, ("dead", self.name, ""))
                    log(f"[{self.name}] pty EOF (shell exited or killed)")
                _release_pty_resources(pty)
                conhosts_released = _release_pty_conhosts(pty, self.name)
                if conhosts_released and pty is self.pty:
                    self.pty = None
                return
            if not data: continue
            if pty is not self.pty: return          # superseded by a respawn
            b = data.encode("utf-8", "replace")
            self.replay_state.ingest(b)
            with self.plock:                           # coalesced; the pump flushes immediately then merges a burst
                raw_start = self.stream_bytes           # the ring span and the forward counter move together
                self.stream_bytes += len(b)
                raw_end = self.stream_bytes
                self.pending += b                       # backpressure: if a flood outruns a slow link, keep the
                if len(self.pending) > 512_000:         # last ~512KB unsent (the ring still holds history for reattach)
                    del self.pending[:len(self.pending) - 512_000]
                    self.stream_dirty = True            # a dropped prefix is a hole the relay never receives
            self._append_ring(b, raw_start, raw_end)
            self.wake_pump()

    def drain(self):
        if not self.pending: return None
        with self.plock:
            chunk = bytes(self.pending); self.pending = bytearray()
        return chunk

    def wake_pump(self):
        # Called from the PTY reader THREAD, so hand the wake to the loop thread. Sessions bind the
        # shared event at creation; if it is still None the pump's idle-window fallback drains it.
        ev = self.wake
        if ev is None: return
        try: self.loop.call_soon_threadsafe(ev.set)
        except Exception: pass

    def _append_ring(self, data, raw_start=None, raw_end=None):
        if raw_start is None:                      # direct call (tests): derive the span and advance
            raw_start = self.stream_bytes
            raw_end = raw_start + len(data)
            self.stream_bytes = raw_end
        with self._ring_lock:
            # The boundary scan and the append are one critical section: a reply taken between them
            # could name a `pos` in a chunk the snapshot does not yet hold, which is the one way a
            # positional cut could leave a gap.
            first_ground, last_ground = self.ground.feed(data, raw_start)
            # Ring-only element-map strip (see ElementMapStrip): history must never hold an OSC 21338
            # sequence, while the live `pending` copy of these same bytes is forwarded untouched. The
            # per-session carry holds a fragment a chunk boundary split, so base64 never leaks into a
            # replay. A stream that carries no frame is unchanged byte for byte.
            data = self.emap_strip.strip(data)
            if not data:
                self.last_out = time.time()
                return
            if len(data) >= RING_CAP:
                retained = data[-RING_CAP:]
                self.ring.clear(); self.ring_meta.clear()
                # The retained tail of a post-strip slice has no exact raw start (bytes were stripped
                # out of it), so it reports no first boundary: `start` falls through to the next chunk
                # that has one. Its end and last boundary are exact.
                self.ring.append(retained)
                self.ring_meta.append((max(raw_start, raw_end - len(retained)), raw_end, None, last_ground))
                self.ring_len = len(retained)
                self.last_out = time.time()
                return
            self.ring.append(data)
            self.ring_meta.append((raw_start, raw_end, first_ground, last_ground))
            self.ring_len += len(data)
            self.last_out = time.time()
            while self.ring_len > RING_CAP:
                old = self.ring.popleft()
                self.ring_meta.popleft()
                self.ring_len -= len(old)

    def _ring_snapshot(self):
        with self._ring_lock:
            return tuple(self.ring)

    def _ensure_writer_locked(self):
        if (
            self._writer_thread is not None
            and self._writer_thread.is_alive()
            and self._writer_pty is self.pty
        ):
            return self._writer_thread
        work_queue = queue.Queue()
        pty = self.pty
        thread = threading.Thread(
            target=self._writer,
            args=(work_queue, pty),
            name=f"{self.name}-writer",
            daemon=True,
        )
        self.wq = work_queue
        self._writer_thread = thread
        self._writer_pty = pty
        thread.start()
        return thread

    def _ensure_writer(self):
        with self._writer_lock:
            return self._ensure_writer_locked()

    def _enqueue_writer_item(self, item):
        with self._writer_lock:
            if not self.alive() or self.pty is None:
                return False
            self._ensure_writer_locked()
            self.wq.put_nowait(item)
            return True

    def stop_input_writer(self, timeout=2):
        lock = getattr(self, "_writer_lock", None)
        if lock is None:
            return True
        with lock:
            thread = self._writer_thread
            work_queue = self.wq
            self._writer_thread = None
            self._writer_pty = None
            if thread is not None:
                try:
                    work_queue.put_nowait(None)
                except Exception:
                    pass
        if thread is None:
            return True
        if thread is not threading.current_thread():
            thread.join(timeout=max(0, timeout))
        return not thread.is_alive()

    def _writer(self, work_queue, pty):
        # serialize input; slice large pastes into <=1KB writes so a big paste can't stall/garble ConPTY input.
        while True:
            item = work_queue.get()
            if item is None: return
            if isinstance(item, tuple):
                s, completed, outcome = item
            else:
                s, completed, outcome = item, None, None
            ok, detail = False, "PTY is not live"
            try:
                if pty is not None and pty is self.pty and not self.dead:
                    if len(s) <= 1024:
                        # A LONE ESC is a key press, not the Alt prefix of the NEXT keystroke. ConPTY
                        # parses a trailing ESC together with whatever byte follows it IN THE SAME WRITE
                        # ("\x1b" then "a" arrives as ALT+a - measured on this box), so an Escape frame
                        # followed by a later keystroke must not leave the ESC sitting in this write.
                        # Do not merge here: writing "\x1b" alone already ends the previous sequence,
                        # because every caller sends one keystroke per frame.
                        pty.write(s)
                        ok, detail = True, ""
                    else:
                        ok, detail = True, ""
                        for i in range(0, len(s), 1024):
                            if self.dead or pty is not self.pty:
                                ok, detail = False, "PTY exited during input"
                                break
                            pty.write(s[i:i+1024]); time.sleep(0.004)
            except Exception as e:
                detail = "PTY input write failed"
                log(f"[{self.name}] write failed: {e}")
            finally:
                if completed is not None:
                    outcome.append((ok, detail))
                    completed.set()

    def write(self, data: bytes):
        try:
            self._enqueue_writer_item(data.decode("utf-8", "replace"))
        except Exception as e: log(f"[{self.name}] enqueue failed: {e}")

    def write_confirmed(self, data: bytes, timeout=8):
        completed = threading.Event()
        outcome = []
        try:
            accepted = self._enqueue_writer_item(
                (data.decode("utf-8", "replace"), completed, outcome)
            )
        except Exception as e:
            log(f"[{self.name}] confirmed enqueue failed: {e}")
            return False, "PTY input queue failed"
        if not accepted:
            return False, "PTY is not live"
        if not completed.wait(timeout):
            return False, "PTY input write timed out"
        return outcome[0] if outcome else (False, "PTY input write did not report a result")

    def resize(self, cols, rows):
        cols, rows = max(20, int(cols)), max(8, int(rows))
        if (cols, rows) == (self.cols, self.rows): return
        self.cols, self.rows = cols, rows
        pty = self.pty
        if pty is None or self.dead:
            return
        def do_resize():
            try:
                if pty is self.pty and not self.dead:
                    pty.setwinsize(rows, cols)
            except Exception as e:
                log(f"[{self.name}] resize failed: {e}")
        threading.Thread(target=do_resize, name=f"{self.name}-resize", daemon=True).start()

    def scrollback(self, limit=SB_SEND):
        try: limit = max(0, min(RING_CAP, int(limit)))
        except Exception: limit = SB_SEND
        out, n = [], 0
        for b in reversed(self._ring_snapshot()):
            out.append(b); n += len(b)
            if n >= limit: break
        return self.replay_state.prefix() + strip_replay_kitty(strip_replay_dsr(b"".join(reversed(out))))

    def scrollback_view(self, limit=SB_SEND):
        """The replay plus its positional cut: `pos`/`start` in the forwarded-raw coordinate.

        `pos` is the last ground-state boundary the forwarded stream has reached, so every raw byte
        below it is accounted for by the snapshot: the retained-ring body is painted, and a tail that
        was fully stripped (an element-map chunk that never entered the ring) produced no screen
        output. The body runs to the ring tail, not to `pos`, so a chunk that straddles `pos` is
        replayed whole; the relay paints the snapshot over [start,pos) and re-sends the post-`pos`
        interior live, which is exact because `pos` is a ground boundary. `start` is the first ground
        boundary at or after the raw start of the oldest chunk actually in this reply. A dirty stream
        (the forward queue dropped a prefix) reports `pos: null`, which the relay routes to the time
        cut exactly like an old muxd that sends no position at all.
        """
        try: limit = max(0, min(RING_CAP, int(limit)))
        except Exception: limit = SB_SEND
        with self._ring_lock:
            picked, n = [], 0
            for chunk, meta in reversed(list(zip(self.ring, self.ring_meta))):
                picked.append((chunk, meta)); n += len(chunk)
                if n >= limit: break
            picked.reverse()
            if getattr(self, "resync_pending", False):
                self.resync_pending = False
                body = getattr(self, "resync_body", b"")
                pos = start = 0
                resync = True
            else:
                body = b"".join(chunk for chunk, _ in picked)
                resync = False
                if self.stream_dirty:
                    pos = start = None
                else:
                    # The tracker has fed every forwarded byte, including a chunk stripped to nothing
                    # (a pure element-map chunk never enters the ring, so scanning `ring_meta` alone
                    # would leave `pos` behind a tail the relay already received - a cold attach would
                    # then be judged STALE and show the banner). Bytes between the ring tail and this
                    # boundary were element-map only: they produce no screen output, so the snapshot
                    # still represents everything below `pos`.
                    pos = self.ground.last_ground
                    for _, meta in reversed(list(zip(self.ring, self.ring_meta))):
                        if meta[3] is not None:
                            pos = max(pos, meta[3])
                            break
                    start = None
                    for _, meta in picked:
                        if meta[2] is not None:
                            start = meta[2]
                            break
                    if start is None or start > pos:
                        start = pos
        return {"d": self.replay_state.prefix() + strip_replay_kitty(strip_replay_dsr(body)),
                "pos": pos, "start": start, "resync": resync}

    def tail_text(self, nbytes=1600, lines=0):
        raw = bytearray()
        for b in reversed(self._ring_snapshot()):
            raw[:0] = b
            if len(raw) >= nbytes: break
        s = clean_terminal_text(bytes(raw[-nbytes:]).decode("utf-8", "replace"))
        if lines: return "\n".join(s.split("\n")[-lines:]).rstrip()
        return s[-900:]

    def alive(self):
        # Keep status/list paths off winpty. The reader thread owns EOF detection and flips
        # self.dead; probing ConPTY here can block the shared asyncio loop for every session.
        return (not self.dead) and self.pty is not None

    def kill(self, by_user=True):
        self.user_killed = by_user
        pty = self.pty
        self.pty = None
        self.dead = True
        if pty is not None:
            def terminate():
                try:
                    pty.terminate(force=True)
                except Exception:
                    pass
                try:
                    if not pty.isalive():
                        _release_pty_resources(pty)
                except Exception:
                    pass
            threading.Thread(target=terminate, name=f"{self.name}-terminate", daemon=True).start()

class OwnerSession:
    # A visible local terminal owns the agent. muxd only relays that terminal's screen
    # snapshots to the VPS and forwards remote keystrokes back into the owner sidecar.
    def __init__(self, name, cmd, cwd, cols, rows, loop, outq, owner_ws, heal=False,
                 ids=None, session_id="", aliases=None, owner_key="", session_uuid="",
                 adopted=False, stream=False, watch_ack=None):
        self.name, self.cmd, self.cwd = name, cmd or "", cwd or DEFAULT_CWD
        self.session_id, self.aliases, self.ids = resolve_session_identity(
            self.cmd, session_id, aliases, ids
        )
        self.session_uuid = str(session_uuid or ("s-" + os.urandom(16).hex()))
        self.claim_paths = []
        self._launch_claim = None
        self.adopted = bool(adopted)
        self.external_owner = self.adopted
        self.heal = False if self.adopted else bool(heal)
        self.cols, self.rows = max(20, int(cols or 140)), max(8, int(rows or 40))
        self.created = time.time(); self.last_out = time.time()
        self.ring = collections.deque(); self.ring_len = 0
        self.ring_meta = collections.deque()    # per-chunk (raw_start, raw_end, first_ground, last_ground)
        self._ring_lock = threading.RLock()
        self.emap_strip = ElementMapStrip()     # ring-only: `pending` keeps the OSC verbatim
        self.replay_state = TerminalReplayState()
        # Positional replay coordinate: `stream_bytes` counts the raw bytes handed to the forward
        # queue (the same bytes the relay receives), and every ring chunk records the raw span it was
        # taken from. `stream_dirty` is set when the queue drops a prefix, which leaves a hole the
        # relay can never receive; positional replies are refused until a resync re-bases the stream.
        self.stream_bytes = 0
        self.stream_dirty = False
        self.ground = VtBoundaryTracker()
        self.dead = False; self.user_killed = False
        self.deaths = []
        self.loop, self.outq = loop, outq
        self.pending = bytearray(); self.plock = threading.Lock()
        self.wake = None       # asyncio.Event, bound at creation; ingest() wakes the pump directly
        self.local = set()
        self.local_sizes = {}
        self.remote_size_active = False
        self.owner_ws = owner_ws
        self.owner = True
        self.expected_owner = True
        # True only while the owner's websocket is live. The connection handler sets it on registration
        # and clears it in its teardown, so `ls` can tell a connected tab from a row whose socket is gone.
        self.owner_connected = False
        self.owner_key = str(owner_key or "")
        # A stream owner (spec section 6.2) is a teed local tab: muxd holds its raw VT in the ring and
        # reports kind "local-tab". It has no command muxd may relaunch, so it is never auto-healed.
        self.stream = bool(stream)
        # The tee's own answer capability, advertised in its hello: it replies to every `watch` with a
        # `watchAck` stating whether that watch sent a ring snapshot. Per-session because it describes THIS
        # owner binary - new tees set it, older ones in the same muxd do not, and the relay must not wait on
        # a snapshot from a tee that will never send one.
        self.watch_ack = bool(watch_ack) if watch_ack is not None else False
        self.heal = False if self.stream else self.heal
        # spec section 6.5: a stream owner's output is only forwarded while a relay viewer is watching,
        # and the owner is told so it can skip frames entirely on an unwatched tab. Non-stream owners
        # default watched=True so their forwarding is unchanged.
        self.watched = not self.stream
        # Bytes parked in the ring while unwatched never cross the relay, so the forwarded stream has
        # a hole the coordinate cannot describe; the first watch after one marks the stream dirty.
        self._parked_since_watch = 0
        # A resync is a truth snapshot handed out exactly once: history body, pos = start = base.
        self.resync_pending = False
        self.resync_body = b""
        self.identity_pending = False
        self.lifecycle = "active"
        self.last_alive_utc = ""
        self.custody_expires_utc = ""
        custody_refresh(self)
        self.child_pid = 0
        self.child_start_token = ""
        # The child app's own tab title (OSC 0/1/2, reported by the tee). Display only: `name` stays the
        # stable identity the relay and muxd address. Empty until the app sets one.
        self.title = ""
        self.stop_disposition = ""
        self.generation_id = "g" + os.urandom(16).hex()
        self.operation_key = ""
        self.operation_fingerprint = ""
        self.operation_created = False
        self.owner_exit_confirmed = False
        self.owner_stop_error = ""
        self.input_waiters = {}
        self.input_seq = 0
        # Grid ownership (GRID-OWNERSHIP-CONTRACT.md). `grid_owner` is "" while the local pane holds the
        # grid and a device id while a remote pin does; `grid_epoch` is the last epoch accepted, so a
        # request or ack at or behind it can never move the grid. `pane_cols/rows` is the last geometry
        # the tee reported for the physical pane, used to reclaim when a pin releases.
        self.grid_owner = ""
        self.grid_owner_label = ""
        self.grid_epoch = 0
        self.grid_pending = None          # {epoch, cols, rows, device, label, local, at}
        self.pane_cols, self.pane_rows = self.cols, self.rows
        self.grid_last_at = 0.0           # last device-request/ack time, for the pin TTL

    def ingest(self, data: bytes):
        if not data: return
        self.replay_state.ingest(data)
        with self.plock:
            raw_start = self.stream_bytes
            self.stream_bytes += len(data)
            raw_end = self.stream_bytes
            self.pending += data
            if len(self.pending) > 512_000:
                del self.pending[:len(self.pending) - 512_000]
                self.stream_dirty = True
        self._append_ring(data, raw_start, raw_end)
        self.wake_pump()

    def drain(self):
        if not self.pending: return None
        with self.plock:
            chunk = bytes(self.pending); self.pending = bytearray()
        return chunk

    def wake_pump(self):
        # Called from the PTY reader THREAD, so hand the wake to the loop thread. Sessions bind the
        # shared event at creation; if it is still None the pump's idle-window fallback drains it.
        ev = self.wake
        if ev is None: return
        try: self.loop.call_soon_threadsafe(ev.set)
        except Exception: pass

    def _append_ring(self, data, raw_start=None, raw_end=None):
        if raw_start is None:                      # direct call (tests): derive the span and advance
            raw_start = self.stream_bytes
            raw_end = raw_start + len(data)
            self.stream_bytes = raw_end
        with self._ring_lock:
            # The boundary scan and the append are one critical section: a reply taken between them
            # could name a `pos` in a chunk the snapshot does not yet hold, which is the one way a
            # positional cut could leave a gap.
            first_ground, last_ground = self.ground.feed(data, raw_start)
            # Ring-only element-map strip (see ElementMapStrip): history must never hold an OSC 21338
            # sequence, while the live `pending` copy of these same bytes is forwarded untouched. The
            # per-session carry holds a fragment a chunk boundary split, so base64 never leaks into a
            # replay. A stream that carries no frame is unchanged byte for byte.
            data = self.emap_strip.strip(data)
            if not data:
                self.last_out = time.time()
                return
            if len(data) >= RING_CAP:
                retained = data[-RING_CAP:]
                self.ring.clear(); self.ring_meta.clear()
                # The retained tail of a post-strip slice has no exact raw start (bytes were stripped
                # out of it), so it reports no first boundary: `start` falls through to the next chunk
                # that has one. Its end and last boundary are exact.
                self.ring.append(retained)
                self.ring_meta.append((max(raw_start, raw_end - len(retained)), raw_end, None, last_ground))
                self.ring_len = len(retained)
                self.last_out = time.time()
                return
            self.ring.append(data)
            self.ring_meta.append((raw_start, raw_end, first_ground, last_ground))
            self.ring_len += len(data)
            self.last_out = time.time()
            while self.ring_len > RING_CAP:
                old = self.ring.popleft()
                self.ring_meta.popleft()
                self.ring_len -= len(old)

    def _ring_snapshot(self):
        with self._ring_lock:
            return tuple(self.ring)

    def _send_owner(self, obj):
        try:
            asyncio.run_coroutine_threadsafe(self.owner_ws.send(json.dumps(obj)), self.loop)
        except Exception as e:
            log(f"[{self.name}] owner send failed: {e}")

    def write(self, data: bytes):
        self._send_owner({"t": "i", "d": base64.b64encode(data).decode("ascii")})

    async def write_confirmed(self, data: bytes, timeout=8):
        self.input_seq += 1
        rid = f"input-{self.input_seq}"
        future = self.loop.create_future()
        self.input_waiters[rid] = future
        try:
            await self.owner_ws.send(json.dumps({
                "t": "i",
                "rid": rid,
                "d": base64.b64encode(data).decode("ascii"),
            }))
            return await asyncio.wait_for(future, timeout)
        except Exception:
            return False, "visible terminal input failed"
        finally:
            self.input_waiters.pop(rid, None)

    def resize(self, cols, rows):
        # Remote viewers never own size for an owner-backed session. The sidecar reports
        # the visible terminal size, and web follows it.
        return

    def scrollback(self, limit=SB_SEND):
        try: limit = max(0, min(RING_CAP, int(limit)))
        except Exception: limit = SB_SEND
        out, n = [], 0
        for b in reversed(self._ring_snapshot()):
            out.append(b); n += len(b)
            if n >= limit: break
        return self.replay_state.prefix() + strip_replay_kitty(strip_replay_dsr(b"".join(reversed(out))))

    def scrollback_view(self, limit=SB_SEND):
        """The replay plus its positional cut: `pos`/`start` in the forwarded-raw coordinate.

        `pos` is the last ground-state boundary the forwarded stream has reached, so every raw byte
        below it is accounted for by the snapshot: the retained-ring body is painted, and a tail that
        was fully stripped (an element-map chunk that never entered the ring) produced no screen
        output. The body runs to the ring tail, not to `pos`, so a chunk that straddles `pos` is
        replayed whole; the relay paints the snapshot over [start,pos) and re-sends the post-`pos`
        interior live, which is exact because `pos` is a ground boundary. `start` is the first ground
        boundary at or after the raw start of the oldest chunk actually in this reply. A dirty stream
        (the forward queue dropped a prefix) reports `pos: null`, which the relay routes to the time
        cut exactly like an old muxd that sends no position at all.
        """
        try: limit = max(0, min(RING_CAP, int(limit)))
        except Exception: limit = SB_SEND
        with self._ring_lock:
            picked, n = [], 0
            for chunk, meta in reversed(list(zip(self.ring, self.ring_meta))):
                picked.append((chunk, meta)); n += len(chunk)
                if n >= limit: break
            picked.reverse()
            if getattr(self, "resync_pending", False):
                self.resync_pending = False
                body = getattr(self, "resync_body", b"")
                pos = start = 0
                resync = True
            else:
                body = b"".join(chunk for chunk, _ in picked)
                resync = False
                if self.stream_dirty:
                    pos = start = None
                else:
                    # The tracker has fed every forwarded byte, including a chunk stripped to nothing
                    # (a pure element-map chunk never enters the ring, so scanning `ring_meta` alone
                    # would leave `pos` behind a tail the relay already received - a cold attach would
                    # then be judged STALE and show the banner). Bytes between the ring tail and this
                    # boundary were element-map only: they produce no screen output, so the snapshot
                    # still represents everything below `pos`.
                    pos = self.ground.last_ground
                    for _, meta in reversed(list(zip(self.ring, self.ring_meta))):
                        if meta[3] is not None:
                            pos = max(pos, meta[3])
                            break
                    start = None
                    for _, meta in picked:
                        if meta[2] is not None:
                            start = meta[2]
                            break
                    if start is None or start > pos:
                        start = pos
        return {"d": self.replay_state.prefix() + strip_replay_kitty(strip_replay_dsr(body)),
                "pos": pos, "start": start, "resync": resync}

    def tail_text(self, nbytes=1600, lines=0):
        raw = bytearray()
        for b in reversed(self._ring_snapshot()):
            raw[:0] = b
            if len(raw) >= nbytes: break
        s = clean_terminal_text(bytes(raw[-nbytes:]).decode("utf-8", "replace"))
        if lines: return "\n".join(s.split("\n")[-lines:]).rstrip()
        return s[-900:]

    def alive(self):
        return not self.dead

    def kill(self, by_user=True):
        self.user_killed = by_user
        self.owner_stop_error = ""
        self._send_owner({"t": "kill"})

    def set_watched(self, watched: bool):
        # spec section 6.5: the relay tells us when a viewer attaches or leaves. We forward that to the
        # owner so muxtee can stop enqueueing entirely on an unwatched tab, and we gate our own `o`
        # forwarding on it. Idempotent - a repeated watch from a second viewer is a no-op.
        watched = bool(watched)
        if watched == self.watched:
            return
        self.watched = watched
        if watched and self._parked_since_watch:
            # Those bytes are in the ring but never crossed the relay, so the forwarded coordinate no
            # longer describes what the relay received. A resync (replace_history) re-bases and clears it.
            self.stream_dirty = True
            self._parked_since_watch = 0
        self._send_owner({"t": "watch" if watched else "unwatch"})

    def note_parked(self, count: int):
        if count > 0:
            self._parked_since_watch += count

    def replace_history(self, data: bytes):
        # spec section 6.1, kind 0x03: the owner's screen and our ring have diverged, so the ring is
        # replaced wholesale rather than appended to. The same resync-the-viewers machinery the overflow
        # path uses does the second half (relay paints CLEAR + scrollback), so there is one repaint path.
        # A resync is a new stream: any fragment the previous stream left in the strip carry belongs to
        # bytes that are now gone, so the stripper starts fresh and only the ring copy is stripped (the
        # DECSET tracker must still see the raw bytes, exactly as it does on a live ingest).
        self.emap_strip = ElementMapStrip()
        # A snapshot from an evicting ring can start inside a body. That tail has no introducer, so the
        # stripper would honour 2a and keep it as text; drop it here, where the snapshot is known to be
        # one, before it becomes part of the ring.
        history = self.emap_strip.strip(drop_leading_element_map_tail(data))
        with self.plock:
            # Re-base and drop the forward queue in one step. The resync frame below is queued after
            # this, so no post-resync byte can reach the relay before it re-bases its own counter.
            self.pending = bytearray()
            self.stream_bytes = 0
            self.stream_dirty = False
        with self._ring_lock:
            # The history snapshot is below the new base: it carries a zero-width span so the live
            # coordinate starts at 0 and the body still paints the whole screen.
            self.ground.reset(0)
            self.ring.clear(); self.ring_meta.clear()
            self.ring.append(history)
            self.ring_meta.append((0, 0, 0, 0))
            self.ring_len = len(history)
            self.resync_body = history
            self.resync_pending = True
        self.replay_state = TerminalReplayState()
        if data:
            self.replay_state.ingest(data)
        self.last_out = time.time()
        self.outq.put_nowait(("resync", self.name, b""))
        self.wake_pump()

async def handle_owner_binary(owner, frame: bytes):
    # The owner link's binary path (spec section 6.1). First byte is the kind, the rest is raw VT.
    received_at = time.perf_counter() if MUX_INSTRUMENT else 0
    kind, payload = frame[0], frame[1:]
    if kind == OWNER_FRAME_INGEST:
        owner.ingest(payload)
    elif kind == OWNER_FRAME_RESYNC:
        owner.replace_history(payload)
    elif kind == OWNER_FRAME_INPUT:
        # Remote input to a stream owner (spec section 6.4). Authorization happens on the relay-facing
        # input path before anything reaches the owner link, so this only carries bytes a lease already
        # approved - the same contract the text `t:"i"` path holds. write_confirmed is used so a failed
        # remote write is visible rather than silently dropped.
        if payload:
            await owner.write_confirmed(payload)
            if MUX_INSTRUMENT:
                confirmed_at = time.perf_counter()
                # Same muxd monotonic clock; relay/client absolute times are separate clock domains.
                instr({"path": "input", "muxdReceiveMs": received_at * 1000,
                       "ptyWriteConfirmedMs": confirmed_at * 1000,
                       "muxdWriteMs": (confirmed_at - received_at) * 1000})

sessions = {}          # name -> Session
# The relay's last stated viewer interest, keyed by session name. It has to outlive the session object:
# reconcile_owner_disconnect POPS a stream owner's row, so a muxtee reconnect is a brand-new OwnerSession
# that starts unwatched. The relay states its interest only on a transition (`syncWatch` early-returns
# when its own flag already matches), so without this the relay still believes the tab is watched while
# the new owner has never been told - the tab reconnects, the screen freezes, and nothing ever re-arms it.
DESIRED_WATCH = {}     # name -> (watched: bool, stated_at: epoch seconds)
DESIRED_WATCH_MAX = 512
intent_records = {}    # scope:type:intentId -> durable request/outcome tombstone
INTENT_TERMINAL_RETENTION_SECONDS = 180 * 24 * 60 * 60
INTENT_TERMINAL_LIMIT = 20000

def live_session_names():
    names = []
    for name, sess in list(sessions.items()):
        try:
            if sess.alive():
                names.append(name)
        except Exception:
            pass
    return names


def remember_desired_watch(name, watched):
    """Record what the relay last said it wants, so a rebuilt owner can be re-armed from it."""
    now = time.time()
    DESIRED_WATCH[name] = (bool(watched), now)
    if len(DESIRED_WATCH) > DESIRED_WATCH_MAX:
        # Nothing can consult an entry for a name that has no session and has not been restated in an
        # hour; pruning only those keeps a long-lived muxd from accumulating one row per tab ever seen.
        for key in [k for k, (_w, at) in DESIRED_WATCH.items()
                    if k not in sessions and now - at > 3600]:
            DESIRED_WATCH.pop(key, None)


def restore_local_session_size(session):
    sizes = list(getattr(session, "local_sizes", {}).values())
    if not sizes:
        return
    cols, rows = max(sizes, key=lambda value: (int(value[0]), int(value[1])))
    session.resize(cols, rows)


def update_local_session_size(session, viewer, cols, rows):
    size = (int(cols), int(rows))
    session.local_sizes[viewer] = size
    if not session.remote_size_active:
        session.resize(*size)


def apply_remote_session_size(session, message):
    if message.get("active") is False:
        session.remote_size_active = False
        restore_local_session_size(session)
        return
    session.remote_size_active = True
    session.resize(message.get("cols", 140), message.get("rows", 40))


def clear_remote_size_ownership():
    for session in list(sessions.values()):
        if not getattr(session, "remote_size_active", False):
            continue
        session.remote_size_active = False
        restore_local_session_size(session)


# ---- grid ownership (GRID-OWNERSHIP-CONTRACT.md) ------------------------------------------------
# A teed local tab has one committed geometry. The local pane holds it by default; a device may take
# it with an epoch, and the tee's sizeAck is what commits. These helpers are pure state machines over
# an OwnerSession so a test can drive them without a socket.
GRID_MAX_COLS, GRID_MAX_ROWS = 1000, 300
GRID_PIN_TTL_S = 300.0        # a device pin with no traffic releases the grid back to the pane
# A request the tee has not applied is refused, never left pending. Kept well under the relay's grid
# wait (GRID_ACK_MS, 6 s by default): the relay's own timer fires 'The PC did not confirm the grid' and
# drops the pin, so a refusal that only arrives after it is a race the relay always loses (live
# 2026-01-02: the 5 s timeout was evaluated only inside sess_list()'s 5 s pump, so the refusal could
# land up to 10 s after the request).
GRID_ACK_TIMEOUT_S = min(6.0, max(0.5, float(ENV.get("GRID_ACK_TIMEOUT_S", "3.0"))))
# The sweep that enforces GRID_ACK_TIMEOUT_S / GRID_PIN_TTL_S runs on this cadence on its own task,
# not only when the 5 s status pump reads sess_list().
GRID_TICK_INTERVAL_S = min(5.0, max(0.25, float(ENV.get("GRID_TICK_INTERVAL_S", "1.0"))))

def grid_clamp(cols, rows):
    try:
        c, r = int(cols), int(rows)
    except Exception:
        return None
    return max(20, min(GRID_MAX_COLS, c)), max(8, min(GRID_MAX_ROWS, r))

def _grid_refresh(owner):
    # The relay learns geometry from the session list, which otherwise trickles out on the 5 s pump.
    owner.outq.put_nowait(("dead", owner.name, ""))

def _grid_report(owner, epoch, ok, reason=""):
    owner.outq.put_nowait(("gridAck", owner.name, json.dumps({
        "t": "gridAck", "s": owner.name, "epoch": int(epoch or 0), "ok": bool(ok),
        # muxd's CURRENT epoch, so a relay whose pin record outlived a restart can retry one past it
        # instead of guessing from a stale session list.
        "gridEpoch": int(getattr(owner, "grid_epoch", 0) or 0),
        "reason": str(reason or "")[:200],
    })))

def _grid_next_epoch(owner):
    """The epoch a new commit would take: one past the committed epoch and any in-flight reservation."""
    cur = int(getattr(owner, "grid_epoch", 0) or 0)
    pending = getattr(owner, "grid_pending", None)
    if pending:
        cur = max(cur, int(pending.get("epoch", 0) or 0))
    return cur + 1

def owner_touch(owner):
    """Any traffic from the owning device keeps its pin alive; the TTL is for a GONE device."""
    if getattr(owner, "grid_owner", ""):
        owner.grid_last_at = time.time()

def owner_local_size(owner, cols, rows):
    """A tee `size` frame: the local pane is (again) the authority, applied before it is reported."""
    size = grid_clamp(cols, rows)
    if size is None:
        return False
    was_pinned = bool(getattr(owner, "grid_owner", ""))
    owner.pane_cols, owner.pane_rows = size
    # A redundant announcement (the connect-time one, or an unchanged pane) is not a commit: it must
    # not bump the epoch and must not wake the relay.
    if not was_pinned and size == (owner.cols, owner.rows):
        return False
    epoch = _grid_next_epoch(owner)
    owner.grid_owner = ""
    owner.grid_owner_label = ""
    owner.grid_pending = None
    owner.grid_epoch = epoch
    owner.grid_last_at = 0.0
    owner.cols, owner.rows = size
    if was_pinned:
        log(f"[{owner.name}] owner=local reason=size")
    _grid_refresh(owner)
    return True

def owner_reclaim_local(owner, reason="activity"):
    """Local activity or an explicit release: ask the tee to restore the pane, commit on its ack.

    Nothing moves here except the reservation: until the tee has actually resized the child PTY, the
    committed grid is still the device's, and advertising it as local would have viewers paint a
    remote grid under a local label.
    """
    if not getattr(owner, "grid_owner", ""):
        return False
    pending = getattr(owner, "grid_pending", None)
    if pending and pending.get("local"):
        return False                       # a reclaim is already in flight
    if pending:
        # A DEVICE request (a take, or a viewport re-measure) is in flight and this local activity wins.
        # The superseded request still has to be ANSWERED: its epoch is what the relay is waiting on, and
        # an unanswered epoch left the relay's pending record stuck forever, silently dropping every
        # later request for that session. Refuse it with a reason the relay must not retry.
        _grid_report(owner, pending.get("epoch", 0), False, "superseded by local reclaim")
        log(f"[{owner.name}] superseded device request epoch={pending.get('epoch')} reason={reason}")
    size = (int(owner.pane_cols), int(owner.pane_rows))
    epoch = _grid_next_epoch(owner)
    owner.grid_pending = {"epoch": epoch, "cols": size[0], "rows": size[1],
                          "device": "", "label": "", "local": True, "at": time.time()}
    # Release carries no geometry: only the tee can read the pane, and this is the same restore path as
    # the first-local-key reclaim (contract section 5a). The ack brings the pane geometry back.
    owner._send_owner({"t": "resize", "epoch": epoch, "owner": "local"})
    # The transition itself is the rate limit: once the reclaim is in flight a typing burst is a
    # no-op and logs nothing, so this line appears at most once per reclaim.
    log(f"[{owner.name}] owner=local reason={reason}")
    return True

def owner_request_grid(owner, cols, rows, epoch, device, label=""):
    """A device takes the grid. G and the epoch do not move until the tee's sizeAck commits them."""
    size = grid_clamp(cols, rows)
    device = str(device or "").strip()[:64]
    if size is None or not device:
        return False
    try:
        want = int(epoch)
    except Exception:
        want = _grid_next_epoch(owner)
    # G4/T3: an epoch at or behind the last COMMITTED one, or behind an in-flight reservation, can
    # never move the grid.
    current = int(getattr(owner, "grid_epoch", 0) or 0)
    pending = getattr(owner, "grid_pending", None)
    if pending:
        current = max(current, int(pending.get("epoch", 0) or 0))
    if want <= current:
        return False
    owner.grid_pending = {"epoch": want, "cols": size[0], "rows": size[1],
                          "device": device, "label": str(label or "")[:64], "at": time.time(),
                          **({"instrReceivedAt": time.perf_counter()} if MUX_INSTRUMENT else {})}
    owner._send_owner({"t": "resize", "epoch": want, "cols": size[0], "rows": size[1]})
    log(f"[{owner.name}] resize req epoch={want} cols={size[0]} rows={size[1]} owner={device}")
    return True

def owner_size_ack(owner, message):
    """Commit a resize the tee actually applied. Returns True only when G moved."""
    try:
        epoch = int(message.get("epoch"))
    except Exception:
        return False
    pending = getattr(owner, "grid_pending", None)
    if not pending or epoch != int(pending.get("epoch", -1)):
        return False                       # G4: an ack for a superseded request never rolls G back
    owner.grid_pending = None
    if MUX_INSTRUMENT and pending.get("instrReceivedAt"):
        replied_at = time.perf_counter()
        instr({"path": "grid", "epoch": epoch, "muxdReceiveMs": pending["instrReceivedAt"] * 1000,
               "ownerGridReplyMs": replied_at * 1000,
               "muxdGridReplyMs": (replied_at - pending["instrReceivedAt"]) * 1000})
    ok = bool(message.get("ok"))
    if not ok:
        log(f"[{owner.name}] resize ack epoch={epoch} cols={pending['cols']} rows={pending['rows']} ok=false")
        _grid_report(owner, epoch, False, message.get("reason", "the tee could not apply the resize"))
        return False                       # a refusal leaves G, the epoch and the owner exactly as they were
    size = grid_clamp(message.get("cols", pending["cols"]), message.get("rows", pending["rows"]))
    if size is None:
        size = (int(pending["cols"]), int(pending["rows"]))
    owner.cols, owner.rows = size
    owner.grid_epoch = epoch
    if pending.get("local"):
        owner.grid_owner = ""
        owner.grid_owner_label = ""
    else:
        owner.grid_owner = str(pending.get("device") or "")
        owner.grid_owner_label = str(pending.get("label") or "")
        owner.grid_last_at = time.time()
    # The ack is the tee's own report of the pane, so it can re-anchor a later reclaim.
    if message.get("paneCols") and message.get("paneRows"):
        pane = grid_clamp(message.get("paneCols"), message.get("paneRows"))
        if pane: owner.pane_cols, owner.pane_rows = pane
    log(f"[{owner.name}] resize ack epoch={epoch} cols={size[0]} rows={size[1]} ok=true")
    # G4: the commit itself is acked with its epoch. Without this a relay could only learn about a
    # success from the session list, which left its pending-request record set forever and silently
    # dropped every later request for the session (a viewport change while owning looked like a no-op).
    _grid_report(owner, epoch, True)
    _grid_refresh(owner)
    return True

def owner_grid_tick(owner, now=None):
    """Timeout an unapplied request, and release a pin whose device has gone quiet (G5 TTL)."""
    now = time.time() if now is None else now
    changed = False
    pending = getattr(owner, "grid_pending", None)
    if pending and now - float(pending.get("at") or now) > GRID_ACK_TIMEOUT_S:
        # Pure report: the request never moved G, the epoch or the owner, so there is nothing to undo.
        owner.grid_pending = None
        _grid_report(owner, pending.get("epoch", 0), False, "the tee did not acknowledge the resize")
        changed = True
    if getattr(owner, "grid_owner", "") and owner.grid_last_at and now - owner.grid_last_at > GRID_PIN_TTL_S:
        changed = owner_reclaim_local(owner, reason="disconnect") or changed
    return changed


def grid_tick_all(now=None):
    """Sweep every stream owner's grid state on its own cadence (see GRID_TICK_INTERVAL_S).

    Returns the owners whose state changed; each one is also announced so the relay sees the result
    without waiting for the next 5 s status pump. sess_list() keeps calling owner_grid_tick too - it
    is idempotent, so a second sweep in the same second changes nothing.
    """
    now = time.time() if now is None else now
    changed = []
    for s in list(sessions.values()):
        if not isinstance(s, OwnerSession):
            continue
        try:
            if owner_grid_tick(s, now):
                changed.append(s)
                _grid_refresh(s)
        except Exception as e:
            log(f"[{getattr(s, 'name', '?')}] grid tick failed: {e}")
    return changed


def dump_thread_stacks(reason):
    try:
        frames = sys._current_frames()
        lines = [time.strftime("%m-%d %H:%M:%S") + " " + reason]
        for th in threading.enumerate():
            lines.append(f"\n--- thread {th.name} ident={th.ident} daemon={th.daemon} ---")
            frame = frames.get(th.ident)
            if frame is None:
                lines.append("(no frame)")
            else:
                lines.extend(traceback.format_stack(frame))
        path = LOG + ".stacks"
        with open(path, "a", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
        log(f"[watchdog] dumped thread stacks to {path}")
    except Exception as e:
        log(f"[watchdog] stack dump failed: {e}")

def start_watchdog_thread():
    global WATCHDOG_STARTED
    if WATCHDOG_STARTED:
        return
    WATCHDOG_STARTED = True

    def run():
        last_report = 0.0
        while True:
            time.sleep(2)
            snap = watch_snapshot()
            stale = time.monotonic() - float(snap.get("last_tick", 0.0))
            if stale < LOOP_WATCHDOG_WARN:
                continue
            now = time.monotonic()
            if now - last_report < 30:
                continue
            last_report = now
            live = live_session_names()
            reason = f"[watchdog] event loop has not ticked for {stale:.1f}s; live={live}"
            log(reason)
            dump_thread_stacks(reason)
            if stale >= LOOP_WATCHDOG_EXIT:
                log("[watchdog] auto-restart disabled; leaving muxd running so lag cannot reset session state")

    threading.Thread(target=run, name="muxd-watchdog", daemon=True).start()

def custody_now(now=None):
    return time.time() if now is None else float(now)

def custody_stamp(epoch):
    return datetime.fromtimestamp(float(epoch), timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def custody_epoch(stamp):
    # 0.0 means "no custody stamp" — that is NOT the same as expired (see custody_expired).
    text = str(stamp or "").strip()
    if not text:
        return 0.0
    try:
        parsed = datetime.fromisoformat(text[:-1] + "+00:00" if text.endswith("Z") else text)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return float(parsed.timestamp())
    except Exception:
        return 0.0

def _custody_field(record, key, attr, default=None):
    if isinstance(record, dict):
        return record.get(key, default)
    return getattr(record, attr, default)

def custody_deadline(record):
    return custody_epoch(_custody_field(record, "custodyExpiresUtc", "custody_expires_utc", ""))

def custody_refresh(session, now=None, ttl=None):
    at = custody_now(now)
    session.last_alive_utc = custody_stamp(at)
    session.custody_expires_utc = custody_stamp(at + float(CUSTODY_TTL_SECONDS if ttl is None else ttl))
    return session.custody_expires_utc

def custody_seed(session, now=None, ttl=None):
    # A record persisted before custody existed carries no deadline. Seeding it a full TTL means the
    # first boot after the upgrade lists every dormant tab exactly as before instead of eating them.
    if custody_deadline(session) > 0:
        return False
    custody_refresh(session, now=now, ttl=ttl)
    return True

def custody_expired(record, now=None):
    deadline = custody_deadline(record)
    return deadline > 0 and custody_now(now) >= deadline

def custody_protected(record, now=None):
    alive = _custody_field(record, "alive", "alive", None)
    if callable(alive):
        try:
            alive = bool(alive())
        except Exception:
            alive = False
    if bool(alive):
        return True
    if _custody_field(record, "_launch_claim", "_launch_claim", None) is not None:
        return True
    if list(_custody_field(record, "claimPaths", "claim_paths", []) or []):
        return True
    if bool(_custody_field(record, "identityPending", "identity_pending", False)):
        return custody_now(now) < custody_deadline(record) + CUSTODY_IDENTITY_GRACE_SECONDS
    return False

def custody_reclaimable(record, now=None):
    """The one predicate: a reclaimable record is GC'd AND never emitted, so the relay can never
    see a row muxd is about to delete. Only parked lifecycles are ever reclaimable."""
    lifecycle = str(_custody_field(record, "lifecycle", "lifecycle", "active") or "active")
    if lifecycle not in ("dormant", "failed"):
        return False
    return custody_expired(record, now) and not custody_protected(record, now)

def refresh_live_custody(source=None, now=None, ttl=None):
    source = sessions if source is None else source
    refreshed = []
    for name, s in list(source.items()):
        try:
            alive = bool(s.alive())
        except Exception:
            alive = False
        if alive:
            custody_refresh(s, now=now, ttl=ttl)
            refreshed.append(name)
    return refreshed

def gc_expired_custody(source=None, now=None):
    source = sessions if source is None else source
    reclaimed = [name for name, s in list(source.items()) if custody_reclaimable(s, now)]
    for name in reclaimed:
        source.pop(name, None)
    return reclaimed

def restore_manifest_sessions(records, target=None, loop=None, outq=None, now=None):
# Boot's manifest rehydration, lifted out of main() so tests can drive the REAL restore path:
    # boot runs inside main() behind a live relay link and has no unit-test seam. Behaviour is
    # unchanged from the inline loop it replaces.
    target = sessions if target is None else target
    restored_names = []
    for name, m in records.items():
        if not strict_mux_name(name) or name in target:
            continue
        heal = bool(m.get("heal"))
        mcmd = m.get("cmd", "")
        ids = m.get("ids") if isinstance(m.get("ids"), list) else []
        aliases = m.get("aliases") if isinstance(m.get("aliases"), list) else []
        try:
            restored = Session(
                name, mcmd, m.get("cwd", ""), m.get("cols", 140), m.get("rows", 40),
                loop, outq, heal=heal, spawn_now=False, ids=ids,
                session_id=m.get("sessionId", ""), aliases=aliases,
                session_uuid=m.get("sessionUuid", "")
            )
            restored.expected_owner = bool(m.get("owner"))
            restored.owner_key = str(m.get("ownerKey", "") or "")
            restored.adopted = bool(m.get("adopted", False))
            restored.external_owner = bool(m.get("externalOwner", restored.adopted))
            # A stream owner is a teed local tab. It has no command muxd may relaunch, so it is never
            # healed - a restored one is a dormant row the owner re-registers against (spec section 6.2).
            restored.stream = bool(m.get("stream", False))
            restored.watch_ack = bool(m.get("watchAck", False))
            if restored.adopted or restored.stream:
                restored.heal = False
            restored.identity_pending = bool(m.get("identityPending"))
            restored.lifecycle = str(m.get("lifecycle", "active") or "active")
            if restored.lifecycle not in ("active", "dormant", "starting", "stopping", "failed"):
                restored.lifecycle = "failed"
            restored.child_pid = int(m.get("childPid", 0) or 0)
            restored.child_start_token = str(m.get("childStartToken", "") or "")
            restored.stop_disposition = str(m.get("stopDisposition", "") or "")
            if restored.stop_disposition not in ("", "remove", "replace"):
                restored.stop_disposition = ""
            restored.user_killed = bool(m.get("userKilled", False))
            restored.generation_id = str(m.get("generationId", "") or restored.generation_id)
            # A restored epoch must stay monotonic across the restart: if the record cannot supply one
            # ahead of wall time, wall time does, so a relay holding a pre-restart epoch cannot win.
            restored.grid_epoch = max(
                int(m.get("gridEpoch", 0) or 0) if str(m.get("gridEpoch", "")).lstrip("-").isdigit() else 0,
                int(time.time()),
            )
            restored.grid_owner = ""
            restored.grid_owner_label = ""
            restored.grid_pending = None
            restored.operation_key = str(m.get("operationKey", "") or "")
            restored.operation_fingerprint = str(m.get("operationFingerprint", "") or "")
            restored.operation_created = bool(m.get("operationCreated", False))
            restored.last_alive_utc = str(m.get("lastAliveUtc", "") or "")
            restored.custody_expires_utc = str(m.get("custodyExpiresUtc", "") or "")
            custody_seed(restored, now=now)   # pre-custody record: full TTL, not instant reclamation
            restored.deaths = [
                float(value)
                for value in (m.get("deaths") if isinstance(m.get("deaths"), list) else [])
                if isinstance(value, (int, float))
            ][-16:]
        except Exception as error:
            raise RuntimeError(f"could not restore durable session {name}") from error
        target[name] = restored
        restored_names.append(name)
    return restored_names

def boot_removes_record(restored):
    # A durable stop intent that boot must complete: the user killed it, or it was mid-`stopping`
    # with a `remove` disposition. Separate from custody GC, and it runs first.
    return bool(getattr(restored, "user_killed", False)) or (
        str(getattr(restored, "lifecycle", "active") or "active") == "stopping"
        and str(getattr(restored, "stop_disposition", "") or "") == "remove"
    )

def session_records_payload(source=None):
    source = sessions if source is None else source
    return {
        n: {"cmd": s.cmd, "cwd": s.cwd, "cols": s.cols, "rows": s.rows, "heal": s.heal,
            # The grid epoch rides with the geometry: a relay carrying an epoch from before a restart
            # must never win, so the two are written in the same record and restored together.
            "gridEpoch": int(getattr(s, "grid_epoch", 0) or 0),
            "sessionId": getattr(s, "session_id", "") or "",
            "sessionUuid": getattr(s, "session_uuid", "") or "",
            "aliases": list(getattr(s, "aliases", []) or []),
            "ids": list(getattr(s, "ids", []) or []),
            "owner": bool(getattr(s, "owner", False) or getattr(s, "expected_owner", False)),
            "ownerKey": str(getattr(s, "owner_key", "") or ""),
            "adopted": bool(getattr(s, "adopted", False)),
            "externalOwner": bool(getattr(s, "external_owner", False)),
            "stream": bool(getattr(s, "stream", False)),
            # The tee's answer capability, persisted with the row so a restored link keeps it. Without
            # this, an muxd restart would forget which tabs can answer `watch` and fall back for all of
            # them - the same silent downgrade this session was fixed for.
            "watchAck": bool(getattr(s, "watch_ack", False)),
            "identityPending": bool(getattr(s, "identity_pending", False)),
            "lifecycle": str(getattr(s, "lifecycle", "active") or "active"),
            "childPid": int(getattr(s, "child_pid", 0) or 0),
            "childStartToken": str(getattr(s, "child_start_token", "") or ""),
            "stopDisposition": str(getattr(s, "stop_disposition", "") or ""),
            "userKilled": bool(getattr(s, "user_killed", False)),
            "generationId": str(getattr(s, "generation_id", "") or ""),
            "operationKey": str(getattr(s, "operation_key", "") or ""),
            "operationFingerprint": str(getattr(s, "operation_fingerprint", "") or ""),
            "operationCreated": bool(getattr(s, "operation_created", False)),
            "lastAliveUtc": str(getattr(s, "last_alive_utc", "") or ""),
            "custodyExpiresUtc": str(getattr(s, "custody_expires_utc", "") or ""),
            "deaths": [float(value) for value in list(getattr(s, "deaths", []) or [])[-16:]]}
        for n, s in source.items()
    }

def manifest_payload(source=None):
    return {
        "version": 2,
        "sessions": session_records_payload(source),
        "intents": compact_intent_records(intent_records),
    }

def compact_intent_records(records, now=None):
    now = time.time() if now is None else float(now)
    live = {
        key: record
        for key, record in records.items()
        if record.get("status") not in ("completed", "failed")
    }
    terminal = sorted(
        (
            (key, record)
            for key, record in records.items()
            if record.get("status") in ("completed", "failed")
            and now - float(record.get("updatedAt", record.get("createdAt", 0)) or 0)
            <= INTENT_TERMINAL_RETENTION_SECONDS
        ),
        key=lambda item: float(item[1].get("updatedAt", item[1].get("createdAt", 0)) or 0),
        reverse=True,
    )[:INTENT_TERMINAL_LIMIT]
    return {**live, **dict(terminal)}

def valid_session_records(value):
    if not isinstance(value, dict):
        return False
    required = ("cmd", "cwd", "cols", "rows", "heal")
    lifecycles = {"active", "dormant", "starting", "stopping", "failed"}
    stop_dispositions = {"", "remove", "replace"}
    return all(
        strict_mux_name(name)
        and isinstance(record, dict)
        and all(field in record for field in required)
        and str(record.get("lifecycle", "active") or "active") in lifecycles
        and isinstance(record.get("childPid", 0), int)
        and isinstance(record.get("childStartToken", ""), str)
        and str(record.get("stopDisposition", "") or "") in stop_dispositions
        and isinstance(record.get("userKilled", False), bool)
        and isinstance(record.get("generationId", ""), str)
        and isinstance(record.get("sessionUuid", ""), str)
        and isinstance(record.get("operationKey", ""), str)
        and isinstance(record.get("operationFingerprint", ""), str)
        and isinstance(record.get("operationCreated", False), bool)
        and isinstance(record.get("adopted", False), bool)
        and isinstance(record.get("externalOwner", False), bool)
        and isinstance(record.get("lastAliveUtc", ""), str)
        and isinstance(record.get("custodyExpiresUtc", ""), str)
        for name, record in value.items()
    )

def valid_intent_records(value):
    statuses = {"accepted", "dispatching", "completed", "failed", "uncertain"}
    return isinstance(value, dict) and all(
        isinstance(key, str)
        and re.fullmatch(r"[A-Za-z0-9._:-]{1,320}", key)
        and isinstance(record, dict)
        and str(record.get("status", "")) in statuses
        and re.fullmatch(r"[a-f0-9]{64}", str(record.get("fingerprint", "")))
        and isinstance(record.get("kind", ""), str)
        and isinstance(record.get("session", ""), str)
        and isinstance(record.get("result", {}), dict)
        for key, record in value.items()
    )

def valid_manifest(value):
    if (
        isinstance(value, dict)
        and value.get("version") == 2
        and "sessions" in value
        and "intents" in value
    ):
        return valid_session_records(value.get("sessions")) and valid_intent_records(value.get("intents"))
    return valid_session_records(value)

def manifest_load():
    loaded = durable_json_load(MANIFEST, {}, validate=valid_manifest)
    if isinstance(loaded, dict) and loaded.get("version") == 2:
        intent_records.clear()
        intent_records.update(loaded.get("intents") or {})
        return loaded.get("sessions") or {}
    intent_records.clear()
    return loaded

_PERSISTED_SESSION_FIELDS = (
    "cmd",
    "cwd",
    "cols",
    "rows",
    "heal",
    "session_id",
    "session_uuid",
    "aliases",
    "ids",
    "owner",
    "expected_owner",
    "owner_key",
    "adopted",
    "external_owner",
    "stream",
    "identity_pending",
    "lifecycle",
    "child_pid",
    "child_start_token",
    "stop_disposition",
    "generation_id",
    "operation_key",
    "operation_fingerprint",
    "operation_created",
    "deaths",
    "user_killed",
    "last_alive_utc",
    "custody_expires_utc",
)

def persisted_session_snapshot(session):
    snapshot = {}
    for field in _PERSISTED_SESSION_FIELDS:
        value = getattr(session, field, None)
        if isinstance(value, list):
            value = list(value)
        elif isinstance(value, tuple):
            value = tuple(value)
        snapshot[field] = value
    snapshot["_launch_claim"] = getattr(session, "_launch_claim", None)
    snapshot["claim_paths"] = list(getattr(session, "claim_paths", []) or [])
    return snapshot

def restore_persisted_session(session, snapshot):
    for field in _PERSISTED_SESSION_FIELDS:
        setattr(session, field, snapshot[field])
    session._launch_claim = snapshot["_launch_claim"]
    session.claim_paths = list(snapshot["claim_paths"])

def prepare_session_stop(session, by_user):
    snapshot = persisted_session_snapshot(session)
    session.lifecycle = "stopping"
    session.stop_disposition = "remove" if by_user else "replace"
    # Persist the user's stop intent before process termination. If muxd dies after
    # that commit, boot completes the stop instead of accepting an owner reconnect.
    session.user_killed = bool(by_user)
    pty = getattr(session, "pty", None)
    session.child_pid = int(getattr(pty, "pid", 0) or getattr(session, "child_pid", 0) or 0)
    session.child_start_token = (
        _process_start_token(session.child_pid)
        or getattr(session, "child_start_token", "")
    )
    return snapshot

def relay_input_error_frame(outcome, session_name, frame, principal=None):
    response = {**outcome, "s": session_name}
    supplied = principal.intent_id if principal is not None else str(frame.get("intentId", "") or "")
    if supplied:
        response["intentId"] = supplied
    return response

def live_tabs_snapshot(now=None):
    out = {}
    for n, s in sessions.items():
        if custody_reclaimable(s, now):
            continue    # custody expired: filtered, never labelled — this record is about to be GC'd
        pid = 0
        try:
            p = getattr(s, "pty", None)
            if p is not None: pid = int(getattr(p, "pid", 0) or 0)
        except Exception:
            pid = 0
        try: alive = bool(s.alive())
        except Exception: alive = False
        out[n] = {
            "pid": pid,
            "generationId": str(getattr(s, "generation_id", "") or ""),
            "cwd": getattr(s, "cwd", "") or "",
            "alive": alive,
            "hasCommand": session_has_command(s),
            "sessionId": getattr(s, "session_id", "") or "",
            "identityPending": bool(getattr(s, "identity_pending", False)),
        }
    return out

def write_live_tabs(snapshot):
    try:
        durable_json_write(LIVE_TABS, snapshot)
    except Exception as e:
        log(f"live-tabs write failed: {e}")

SAFE = lambda s: re.sub(r"[^A-Za-z0-9_.-]", "", str(s or ""))[:48]

def strict_mux_name(value):
    raw = str(value or "").strip()
    # A leading "-" is a command-line flag, never a session name: the `mux` shim forwards its
    # arguments to `muxctl open`, so `mux --help` would otherwise create a session named "--help".
    return raw if raw and not raw.startswith("-") and SAFE(raw) == raw else ""

REMOTE_CREATE_FIELDS = {"t", "s", "rid", "cols", "rows", "relaunch", "heal"}
_RELAY_TLS_CONTEXT = None
_RELAY_TLS_CONTEXT_LOCK = threading.Lock()

def _load_relay_tls_context():
    global _RELAY_TLS_CONTEXT
    with _RELAY_TLS_CONTEXT_LOCK:
        if _RELAY_TLS_CONTEXT is None:
            _RELAY_TLS_CONTEXT = ssl.create_default_context()
        return _RELAY_TLS_CONTEXT

async def relay_tls_context(url):
    if not str(url or "").lower().startswith("wss://"):
        return None
    return await asyncio.get_running_loop().run_in_executor(None, _load_relay_tls_context)

def relay_link_failure_detail(endpoint, error):
    """Turn opaque websocket failures into an actionable host-link diagnosis."""
    kind = type(error).__name__
    status = getattr(error, "status_code", None)
    if status is None:
        response = getattr(error, "response", None)
        status = getattr(response, "status_code", None)
    if kind == "InvalidMessage":
        return (
            f"{endpoint}: websocket handshake returned an invalid HTTP response; "
            "verify the relay URL terminates at the /host WebSocket route and that the "
            "reverse proxy is forwarding Upgrade/Connection headers"
        )
    if status is not None:
        return (
            f"{endpoint}: relay rejected the websocket handshake with HTTP {status}; "
            "verify the relay service, proxy route, and /host token"
        )
    return f"{endpoint}: {kind}: {error}"

def remote_create_violation(frame):
    if not isinstance(frame, dict):
        return "create frame must be an object"
    extra = set(frame) - REMOTE_CREATE_FIELDS
    if extra:
        return "create frame contains forbidden fields: " + ",".join(sorted(map(str, extra)))
    if frame.get("t") != "create":
        return "not a create frame"
    if not strict_mux_name(frame.get("s", "")):
        return "invalid mux session name"
    rid = str(frame.get("rid", "") or "")
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,128}", rid):
        return "invalid create request id"
    for key, low, high in (("cols", 20, 500), ("rows", 8, 200)):
        if key not in frame:
            continue
        value = frame.get(key)
        if isinstance(value, bool):
            return f"invalid {key}"
        try:
            value = int(value)
        except (TypeError, ValueError):
            return f"invalid {key}"
        if value < low or value > high:
            return f"invalid {key}"
    for key in ("relaunch", "heal"):
        if key in frame and not isinstance(frame.get(key), bool):
            return f"invalid {key}"
    return ""

def normalized_cmd(cmd):
    return (cmd or "").strip()

def command_sig(cmd):
    cmd = normalized_cmd(cmd)
    return hashlib.sha256(cmd.encode("utf-8")).hexdigest()[:16] if cmd else ""

def intent_id(value):
    raw = str(value or "").strip()
    return raw if re.fullmatch(r"[A-Za-z0-9._-]{1,128}", raw) else ""


def input_identity_matches(frame, session):
    """True when an input frame names no identity, or names THIS session's exact identity.

    A teed local tab has no chat session id - it is '' by design - and its epoch (generationId) is the
    entire identity it has, so an exact match there means '' == '' plus a matching epoch. A chat session
    still has to name its own non-empty sessionId and current epoch. Unknown shapes fail closed.
    """
    if "sessionId" not in frame and "generationId" not in frame:
        return True
    supplied_sid = frame.get("sessionId")
    supplied_gen = frame.get("generationId")
    if not isinstance(supplied_sid, str) or not isinstance(supplied_gen, str) or not supplied_gen:
        return False
    return (supplied_sid == (getattr(session, "session_id", "") or "")
            and supplied_gen == getattr(session, "generation_id", ""))

def intent_fingerprint(frame):
    payload = {
        str(key): value
        for key, value in (frame or {}).items()
        if key not in ("intentId", "rid") and not str(key).startswith("_")
    }
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()

def intent_key(scope, kind, request_id):
    return f"{scope}:{kind}:{request_id}"

def session_has_command(sess):
    return bool(normalized_cmd(getattr(sess, "cmd", "")))

def fmt_age(seconds):
    try: seconds = max(0.0, float(seconds))
    except Exception: return "unknown"
    if seconds < 1.5: return "just now"
    if seconds < 60: return "%ds ago" % round(seconds)
    if seconds < 3600: return "%dm ago" % round(seconds / 60)
    return "%dh ago" % round(seconds / 3600)

def tail_looks_at_shell_prompt(tail):
    lines = [ln.strip() for ln in clean_terminal_text(tail).splitlines() if ln.strip()][-8:]
    for line in lines:
        if re.match(r"^(?:PS\s+)?[A-Za-z]:\\[^>]{0,180}>\s*$", line):
            return True
        if re.match(r"^[\w.\-]+@[\w.\-]+:[^#$]{0,180}[#$]\s*$", line):
            return True
    return False

def session_agent_status(sess, alive=None, tail=None, now=None):
    if now is None: now = time.time()
    if alive is None:
        try: alive = bool(sess.alive())
        except Exception: alive = False
    has_cmd = session_has_command(sess)
    if not alive:
        return {"agentState": "dormant", "agentLabel": "dormant",
                "agentDetail": "no shell or agent is running until you relaunch it",
                "agentConfidence": "high", "needsAttention": False}
    if not has_cmd:
        return {"agentState": "neutral", "agentLabel": "plain shell",
                "agentDetail": "live terminal, no agent command registered",
                "agentConfidence": "high", "needsAttention": False}
    if tail is None:
        try: tail = sess.tail_text(nbytes=4000)
        except Exception: tail = ""
    if tail_looks_at_shell_prompt(tail):
        return {"agentState": "stopped", "agentLabel": "agent stopped",
                "agentDetail": "the command-backed session returned to a shell prompt",
                "agentConfidence": "high", "needsAttention": True}
    last_out = float(getattr(sess, "last_out", 0) or 0)
    created = float(getattr(sess, "created", 0) or 0)
    last_age = (now - last_out) if last_out else float("inf")
    created_age = (now - created) if created else float("inf")
    if last_age <= AGENT_WORKING_FRESH or created_age <= AGENT_STARTING_GRACE:
        return {"agentState": "working", "agentLabel": "agent working",
                "agentDetail": "terminal output updated " + fmt_age(last_age),
                "agentConfidence": "medium", "needsAttention": False,
                "lastOutAgeMs": int(max(0.0, last_age) * 1000)}
    return {"agentState": "attention", "agentLabel": "waiting for you",
            "agentDetail": "no terminal output for " + fmt_age(last_age),
            "agentConfidence": "medium", "needsAttention": True,
            "lastOutAgeMs": int(max(0.0, last_age) * 1000)}

def owner_apply_title(owner, message):
    """Record the child app's own tab title (OSC 0/1/2, relayed by the tee).

    Display only: `name` stays the identity every request addresses. Bounded and stripped here as well as
    in the tee, because this is a value that crosses a process boundary. Returns True on a real change."""
    title = str(message.get("title", "") or "").strip()[:120]
    if not title or title == getattr(owner, "title", ""):
        return False
    owner.title = title
    return True


def session_payload(name, sess):
    alive = False
    try: alive = bool(sess.alive())
    except Exception: alive = False
    has_cmd = session_has_command(sess)
    owner = bool(getattr(sess, "owner", False))
    adopted = bool(getattr(sess, "adopted", False))
    external_owner = bool(getattr(sess, "external_owner", False))
    stream = bool(getattr(sess, "stream", False))
    # A stream owner reports "local-tab" (spec section 6.2): a teed local terminal the relay badges and
    # whose size follows the PC tab. Everything else keeps the existing ladder.
    if stream and alive:
        kind = "local-tab"
    else:
        kind = "adopted-local" if adopted and alive else ("command" if has_cmd else ("shell" if alive else "dormant"))
    tail = sess.tail_text()
    agent = session_agent_status(sess, alive=alive, tail=tail)
    # spec section 6.5: a local-tab with no bound agent identity carries no useful tail - the PC tab is
    # the screen of record and a stale text tail only invites the relay to paint behind it. Omit it so
    # the 5s list stays small; a stream owner that IS bound to an agent keeps its tail.
    if kind == "local-tab" and not has_cmd:
        tail = ""
    # Process truth is advisory and additive: it reports what the OS says about the
    # session's own process tree. It never overrides the heuristic ladder above - when
    # the probe is stale or failed, agentStateSource says 'heuristic' and agentState
    # stands on its own.
    try:
        agent_truth, agent_source = session_agent_truth(sess)
    except Exception:
        agent_truth, agent_source = dict(AGENT_TRUTH_UNKNOWN), "heuristic"
    return {"name": name, "title": str(getattr(sess, "title", "") or ""),
            "alive": alive, "created": int(sess.created * 1000),
            "lastOut": int(sess.last_out * 1000), "cols": sess.cols, "rows": sess.rows,
            # Grid ownership. `owner` above is the historical bool ("this row is owner-backed"), so the
            # committed grid authority is ADDITIVE under distinct names: the relay reads these and a
            # reader that does not know them sees exactly today's record.
            "gridOwner": ("pin" if getattr(sess, "grid_owner", "") else "local"),
            "gridOwnerLabel": str(getattr(sess, "grid_owner_label", "") or ""),
            "gridEpoch": int(getattr(sess, "grid_epoch", 0) or 0),
            "gridPending": bool(getattr(sess, "grid_pending", None)),
            # Per-session, from the tee's own hello: this tab answers `watch` with a `watchAck`. The relay
            # uses it to decide whether a new viewer's history request may wait for a resync, because only
            # a tee that answers can tell it no snapshot is coming. Additive: an old relay ignores it.
            "watchAck": bool(getattr(sess, "watch_ack", False)),
            "tail": tail, "heal": sess.heal, "localViewers": len(sess.local),
            "localFirst": owner or len(sess.local) > 0, "owner": owner,
            "ownerConnected": bool(getattr(sess, "owner_connected", False)),
            "adopted": adopted, "externalOwner": external_owner,
            "hasCommand": has_cmd, "shellOnly": alive and not has_cmd,
            "sessionUuid": str(getattr(sess, "session_uuid", "") or ""),
            "ready": alive, "kind": kind,
            "sessionId": getattr(sess, "session_id", "") or "",
            "generationId": str(getattr(sess, "generation_id", "") or ""),
            # Forwarded-raw coordinate. The relay anchors its own counter on it at hello, so an
            # additive field: an old relay ignores it and keeps the time cut.
            "streamBytes": int(getattr(sess, "stream_bytes", 0) or 0),
            "aliases": list(getattr(sess, "aliases", []) or []),
            "identityPending": bool(getattr(sess, "identity_pending", False)),
            "lifecycle": str(getattr(sess, "lifecycle", "active") or "active"),
            "childPid": int(getattr(sess, "child_pid", 0) or 0),
            "agentState": agent["agentState"], "agentLabel": agent["agentLabel"],
            "agentDetail": agent["agentDetail"], "agentConfidence": agent["agentConfidence"],
            "needsAttention": agent["needsAttention"], "lastOutAgeMs": agent.get("lastOutAgeMs", 0),
            "agentTruth": agent_truth, "agentStateSource": agent_source}

def needs_relaunch_for_command(prev, requested_cmd):
    requested = normalized_cmd(requested_cmd)
    if not requested:
        return False
    try:
        if not prev.alive():
            return True
    except Exception:
        return True
    return command_sig(getattr(prev, "cmd", "")) != command_sig(requested)

def sess_list(now=None):
    # A pin whose device has gone quiet, or a request the tee never applied, is resolved here: this is
    # the one cadence that touches every session, and the list is what the relay reads to paint.
    for s in list(sessions.values()):
        if isinstance(s, OwnerSession):
            try: owner_grid_tick(s, time.time())
            except Exception as e: log(f"[{getattr(s, 'name', '?')}] grid tick failed: {e}")
    # Custody-expired records are dropped outright: the relay keeps showing every UNexpired dormant
    # row for relaunch, and never a row muxd has already written off.
    return [session_payload(n, s) for n, s in sessions.items() if not custody_reclaimable(s, now)]

async def spawn_session_off_loop(s):
    await asyncio.get_running_loop().run_in_executor(None, s.spawn)
    return s

async def new_session_off_loop(name, cmd, cwd, cols, rows, loop, outq, heal=False, ids=None,
                               session_id="", aliases=None):
    s = Session(
        name, cmd, cwd, cols, rows, loop, outq, heal=heal, spawn_now=False,
        ids=ids, session_id=session_id, aliases=aliases
    )
    await spawn_session_off_loop(s)
    return s


def release_session_claim(s):
    claim = getattr(s, "_launch_claim", None)
    if claim is not None:
        claim.release()
    s._launch_claim = None
    s.claim_paths = []


def owner_reconnect_target_alive(session):
    pid = int(getattr(session, "child_pid", 0) or 0)
    token = str(getattr(session, "child_start_token", "") or "")
    return pid > 0 and bool(token) and _same_process_instance(pid, token)


def finalize_confirmed_owner_exit(session):
    session.owner_exit_confirmed = True
    session.dead = True
    session.lifecycle = "dormant"
    session.expected_owner = False
    session.owner = False
    session.owner_key = ""
    session.child_pid = 0
    session.child_start_token = ""
    session.stop_disposition = ""
    release_session_claim(session)


async def reconcile_owner_disconnect(sessions, name, owner, save_manifest):
    if sessions.get(name) is not owner:
        return
    if bool(getattr(owner, "stream", False)):
        # A teed local tab (spec section 6.2) leaves nothing worth keeping once its link closes: muxtee
        # re-registers itself on reconnect, so a parked row would only ever be a dead tab the user cannot
        # clear. Remove it here rather than let the manifest accumulate ghosts a boot must then sweep.
        sessions.pop(name, None)
        await save_manifest(sessions)
        return
    target_alive = True
    if not str(getattr(owner, "owner_stop_error", "") or ""):
        target_alive = await asyncio.get_running_loop().run_in_executor(
            None,
            lambda: owner_reconnect_target_alive(owner),
        )
    if not target_alive:
        finalize_confirmed_owner_exit(owner)
        if owner.adopted:
            sessions.pop(name, None)
        await save_manifest(sessions)
    else:
        owner.dead = True
        owner.lifecycle = "dormant"


async def finalize_owner_connection(sessions, name, owner, save_manifest, outq):
    """Tear down a registered owner connection on EVERY exit path.

    The owner branch used to enter its try/finally only AFTER the registration handshake, so an owner
    whose socket dropped in the window between `coordinate_owner_registration` committing the row and
    the first `async for` read - e.g. the `owner-ok` reply raising on an already-closed socket - left
    its row behind with no one left to reap it: a local tab the user cannot clear and a boot cannot
    even name. This is that reap, reached from a finally that wraps the whole owner lifetime, so the
    row follows its socket no matter where the connection ends.
    """
    owner.owner_connected = False
    for waiter in list(owner.input_waiters.values()):
        if not waiter.done():
            waiter.set_result((False, "visible owner disconnected during input"))
    if sessions.get(name) is owner:
        await reconcile_owner_disconnect(sessions, name, owner, save_manifest)
        outq.put_nowait(("dead", name, ""))


async def serve_owner_connection(ws, first, sessions, outq, save_manifest, register_owner):
    """Own the whole visible-owner connection: register, handshake, pump, and reap on any exit.

    Kept at module scope (rather than inline in the local handler) so the exit-path reap is drivable
    from a test with a fake socket - the leak this replaces was only visible in the gap between the
    handshake and the read loop, which no constructed-session test could reach.
    """
    name = SAFE(first.get("s", ""))
    owner = None
    try:
        owner, detail = await register_owner(first, ws)
        if owner is None:
            await ws.send(json.dumps({"t": "err", "m": detail})); return
        owner.owner_connected = True
        await ws.send(json.dumps({"t": "owner-ok", "s": name, "alive": True}))
        outq.put_nowait(("dead", name, ""))  # force relay session-list refresh
        # A stream owner starts unwatched (section 6.5) and a reconnect rebuilds it from scratch, while
        # the relay only re-states its interest on a transition. Re-arm from the last stated interest or
        # every reconnect silently ends the mirror.
        wanted = DESIRED_WATCH.get(name)
        if owner.stream and wanted and wanted[0]:
            owner.set_watched(True)
        async for raw in ws:
            # Binary frames are the muxtee path (spec section 6.1) and dispatch on the first
            # byte before any JSON is attempted. Text frames stay exactly as they were, so
            # muxrun and the sidecar keep working unchanged.
            if isinstance(raw, (bytes, bytearray, memoryview)) and len(raw) and raw[0] in (
                    OWNER_FRAME_INGEST, OWNER_FRAME_RESYNC, OWNER_FRAME_INPUT):
                await handle_owner_binary(owner, bytes(raw))
                continue
            try:
                m = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8", "replace"))
            except Exception:
                continue
            mt = m.get("t")
            if mt == "o":
                owner.ingest(base64.b64decode(m.get("d", "")))
            elif mt == "title":
                # The tee saw the child app set OSC 0/1/2. Display only, so it is held in memory and
                # picked up by the next list push; no manifest fsync on a title change.
                owner_apply_title(owner, m)
            elif mt == "size":
                # The pane changed (or this is the connect-time announcement): a local-ownership
                # statement. It always bumps the epoch, so a late ack for a device pin cannot win.
                if owner_local_size(owner, m.get("cols"), m.get("rows")):
                    await save_manifest(sessions)
            elif mt == "sizeAck":
                # Only an ack can commit a device pin; a refusal leaves G and the owner untouched.
                if owner_size_ack(owner, m):
                    await save_manifest(sessions)
            elif mt == "activity":
                # A local key or mouse event. The physical keyboard always wins, silently (contract §9).
                if owner_reclaim_local(owner):
                    await save_manifest(sessions)
            elif mt == "child":
                child_pid = int(m.get("pid", 0) or 0)
                if child_pid <= 0:
                    continue
                owner.child_pid = child_pid
                owner.child_start_token = _process_start_token(child_pid)
                await save_manifest(sessions)
            elif mt == "watchAck":
                # The tee told us whether its `watch` produced a fresh ring snapshot. The relay holds an
                # attach's scrollback request waiting on this answer, so forward it verbatim and promptly:
                # `snapshot:true` means a resync is about to paint those viewers instead.
                owner.outq.put_nowait(("watchAck", owner.name, json.dumps({
                    "t": "watchAck", "s": owner.name, "snapshot": bool(m.get("snapshot")),
                })))
            elif mt == "inputResult":
                waiter = owner.input_waiters.get(str(m.get("rid", "")))
                if waiter is not None and not waiter.done():
                    waiter.set_result((
                        bool(m.get("ok")),
                        "" if m.get("ok") else "visible terminal rejected input",
                    ))
            elif mt == "killResult" and not bool(m.get("ok")):
                owner.owner_stop_error = str(
                    m.get("m") or "process-tree termination was not confirmed"
                )[:500]
            elif mt == "dead":
                finalize_confirmed_owner_exit(owner)
                if owner.adopted:
                    sessions.pop(name, None)
                await save_manifest(sessions)
                break
    finally:
        if owner is not None:
            await finalize_owner_connection(sessions, name, owner, save_manifest, outq)


async def terminate_session_off_loop(s, by_user=True, timeout=12, release_claim_on_success=True):
    """Stop a session and do not return success until its PTY process is confirmed gone."""
    if s is None:
        return True, "already stopped"
    s.user_killed = by_user
    try:
        alive = bool(s.alive())
    except Exception:
        alive = False
    if bool(getattr(s, "adopted", False)) and not alive:
        stop_error = str(getattr(s, "owner_stop_error", "") or "")
        if stop_error:
            return False, "visible local owner could not stop its process tree: " + stop_error
        pid = int(getattr(s, "child_pid", 0) or 0)
        token = str(getattr(s, "child_start_token", "") or "")
        target_alive = await asyncio.get_running_loop().run_in_executor(
            None,
            lambda: _same_process_instance(pid, token),
        )
        s.dead = True
        if release_claim_on_success:
            release_session_claim(s)
        if target_alive:
            return True, "adopted mirror removed; the local terminal and its agent are still running"
        return True, "adopted terminal already exited; mirror record removed"
    if isinstance(s, OwnerSession) and not alive:
        # No live owner socket: the tab was closed, or its link dropped and this row is a stale mirror.
        # There is no one to ask and nothing to wait for - the local terminal owns its own lifetime - so
        # drop the mirror at once. stop_input_writer() belongs to the PTY-owned Session, and reaching for
        # it on an owner is what used to throw out of the relay handler and take the whole link with it.
        s.dead = True
        s.owner_exit_confirmed = True
        if release_claim_on_success:
            release_session_claim(s)
        return True, "owner socket was gone; mirror record removed"
    if bool(getattr(s, "owner", False)):
        if bool(getattr(s, "stream", False)):
            # A teed local tab is the user's own terminal: the web may not close it, and muxtee ignores a
            # kill frame anyway, so asking and waiting the full timeout would only stall the caller.
            return False, "the local terminal owns this tab's lifetime"
        try:
            s.kill(by_user=by_user)
        except Exception as e:
            return False, f"owner stop request failed: {e}"
        deadline = time.monotonic() + max(0.1, timeout)
        while not bool(getattr(s, "owner_exit_confirmed", False)):
            stop_error = str(getattr(s, "owner_stop_error", "") or "")
            if stop_error:
                return False, "visible local owner could not stop its process tree: " + stop_error
            if time.monotonic() >= deadline:
                return False, "visible local owner did not confirm child-process exit"
            await asyncio.sleep(0.05)
        s.dead = True
        if release_claim_on_success:
            release_session_claim(s)
        return True, "owner exited"

    pty = getattr(s, "pty", None)
    pid = int(getattr(pty, "pid", 0) or 0) if pty is not None else 0
    if pty is None:
        writer_stopped = await asyncio.get_running_loop().run_in_executor(None, s.stop_input_writer)
        if not writer_stopped:
            log(f"[{getattr(s, 'name', '?')}] input writer did not stop after session exit")
        if release_claim_on_success:
            release_session_claim(s)
        return True, "already stopped"
    s.dead = True

    def terminate_and_verify():
        deadline = time.monotonic() + max(0.1, timeout)
        terminate_error = None
        try:
            pty.terminate(force=True)
        except Exception as e:
            terminate_error = e
        remaining = deadline - time.monotonic()
        if remaining <= 0 and _pid_alive(pid):
            return False, "process termination deadline expired", True
        stopped, detail = _terminate_pid_tree(pid, timeout=max(0.1, remaining))
        if not stopped:
            return False, detail, True
        if terminate_error is not None and pid <= 0:
            return False, f"PTY termination failed: {terminate_error}", True
        _release_pty_resources(pty, deadline=deadline)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False, "ConPTY host cleanup deadline expired", False
        if not _release_pty_conhosts(
            pty,
            getattr(s, "name", "?"),
            timeout=remaining,
        ):
            return False, "ConPTY host process is still alive after termination", False
        return True, "process exited", False

    result = await asyncio.get_running_loop().run_in_executor(
        None,
        terminate_and_verify,
    )
    if result[0]:
        if s.pty is pty:
            s.pty = None
        writer_stopped = await asyncio.get_running_loop().run_in_executor(None, s.stop_input_writer)
        if not writer_stopped:
            log(f"[{getattr(s, 'name', '?')}] input writer did not stop after process exit")
        if release_claim_on_success:
            release_session_claim(s)
    elif result[2] and s.pty is pty:
        s.dead = False
    return result[0], result[1]


# Idle wait of the output flush pump. It is an EVENT wait, not a sleep: output wakes it immediately
# from the reader thread, so this only bounds how often an idle pump re-checks. Windows' asyncio
# timer resolution is the ~15.6ms system tick, and a timeout shorter than one tick (the old 4ms) is
# treated as already expired — the pump then returns immediately on every iteration and spins a full
# CPU core. 250ms keeps idle iterations at ~4/s while active output still ships on its wake.
FLUSH_IDLE_WINDOW = 0.25

async def flush_output_loop(session_map, wake, outq):
    """The muxd output pump: wait for a reader wake (bounded by FLUSH_IDLE_WINDOW), drain every
    session, coalesce into frames. Extracted so tests drive the real loop, not a copy."""
    while True:
        try:
            await asyncio.wait_for(wake.wait(), FLUSH_IDLE_WINDOW)
        except asyncio.TimeoutError:
            pass
        wake.clear()
        for s in list(session_map.values()):
            if s.wake is None: s.wake = wake
            chunk = s.drain()
            if chunk:
                # spec section 6.5: an unwatched stream owner still drains (the ring and replay state
                # must stay current for the next attach), but its bytes do not cross the relay. A
                # normal session has no watcher concept and is always forwarded.
                if getattr(s, "watched", True):
                    outq.put_nowait(("o", s.name, chunk))
                else:
                    note_parked = getattr(s, "note_parked", None)
                    if note_parked:
                        note_parked(len(chunk))
                fanout_local_output(s, chunk)

async def main():
    start_watchdog_thread()
    threading.Thread(target=_guardian_keepalive, name="guardian-keepalive", daemon=True).start()
    loop = asyncio.get_running_loop()
    # Shared wake for the output flush pump. Bound to every session at CREATION (not only on the
    # pump's next pass) so a new session's first output wakes the pump at once instead of waiting
    # out the idle window.
    flush_wake = asyncio.Event()
    outq = RelayOutQueue()
    launch_locks = {}
    intent_locks = {}
    create_intent_locks = {}
    # Relay lanes run principal registrations concurrently; the registry file and endpoint are shared.
    principal_registration_lock = asyncio.Lock()
    state_lock = AsyncRLock()
    background_tasks = set()

    def state_mutation(func):
        async def serialized(*args, **kwargs):
            return await run_state_transaction(
                state_lock,
                lambda: func(*args, **kwargs),
            )
        return serialized

    async def manifest_save_async(source=None):
        async with state_lock:
            payload = manifest_payload(source)
            await asyncio.get_running_loop().run_in_executor(
                None,
                lambda: durable_json_write(MANIFEST, payload),
            )
            intent_records.clear()
            intent_records.update(payload["intents"])

    owner_manifest = OwnerManifestDebouncer(manifest_save_async)

    def launch_lock(name):
        lock = launch_locks.get(name)
        if lock is None:
            lock = asyncio.Lock()
            launch_locks[name] = lock
        return lock

    def operation_lock(key):
        lock = intent_locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            intent_locks[key] = lock
        return lock

    def create_intent_lock(name):
        lock = create_intent_locks.get(name)
        if lock is None:
            lock = asyncio.Lock()
            create_intent_locks[name] = lock
        return lock

    @state_mutation
    async def persist_intent(key, record):
        missing = object()
        prior = intent_records.get(key, missing)
        intent_records[key] = record
        try:
            await manifest_save_async(sessions)
        except Exception as error:
            if not getattr(error, "committed", False):
                if prior is missing:
                    intent_records.pop(key, None)
                else:
                    intent_records[key] = prior
            raise

    def stable_session_result(session):
        payload = session_payload(session.name, session)
        return {
            key: payload.get(key)
            for key in (
                "name", "alive", "created", "lastOut", "cols", "rows", "heal", "owner",
                "localFirst", "localViewers", "hasCommand", "shellOnly", "ready", "kind",
                "sessionId", "aliases", "identityPending",
            )
        } | {"generationId": str(getattr(session, "generation_id", "") or "")}

    def create_semantic_result(session, detail, created):
        if detail:
            return {
                "ok": False,
                "created": False,
                "detail": str(detail),
                "retryable": False,
                "session": {},
            }
        return {
            "ok": True,
            "created": bool(created),
            "detail": "",
            "retryable": False,
            "session": stable_session_result(session),
        }

    def create_error(detail, retryable=False):
        return {
            "ok": False,
            "created": False,
            "detail": str(detail),
            "retryable": bool(retryable),
            "session": {},
        }

    @state_mutation
    async def coordinate_create_intent(first, scope, spawn_if_missing, leave_unarmed_dormant=False):
        name = strict_mux_name(first.get("s", ""))
        if not name:
            return create_error("session name required")
        async with create_intent_lock(name):
            return await coordinate_create_intent_locked(
                first,
                scope,
                spawn_if_missing,
                leave_unarmed_dormant=leave_unarmed_dormant,
            )

    async def coordinate_create_intent_locked(first, scope, spawn_if_missing, leave_unarmed_dormant=False):
        supplied = first.get("intentId") if "intentId" in first else first.get("rid")
        request_id = intent_id(supplied)
        if supplied and not request_id:
            return create_error("invalid intent id")
        if not request_id:
            session, detail, created = await coordinate_session_request(
                first,
                spawn_if_missing,
                leave_unarmed_dormant=leave_unarmed_dormant,
            )
            return create_semantic_result(session, detail, created)

        key = intent_key(scope, "create", request_id)
        fingerprint = intent_fingerprint(first)
        name = strict_mux_name(first.get("s", ""))
        async with operation_lock(key):
            record = intent_records.get(key)
            if record is not None:
                if record.get("fingerprint") != fingerprint:
                    return create_error("intent id is already bound to a different payload")
                if record.get("status") in ("completed", "failed"):
                    return dict(record.get("result") or {})
                applied = sessions.get(name)
                if (
                    applied is not None
                    and getattr(applied, "operation_key", "") == key
                    and getattr(applied, "operation_fingerprint", "") == fingerprint
                    and getattr(applied, "lifecycle", "") == "active"
                    and applied.alive()
                ):
                    result = create_semantic_result(
                        applied,
                        "",
                        bool(getattr(applied, "operation_created", False)),
                    )
                    await persist_intent(key, {**record, "status": "completed", "result": result, "updatedAt": time.time()})
                    return result
            else:
                unresolved = [
                    (other_key, other)
                    for other_key, other in intent_records.items()
                    if other_key != key
                    and other.get("kind") == "create"
                    and other.get("session") == name
                    and other.get("status") == "accepted"
                ]
                for other_key, other in unresolved:
                    applied = sessions.get(name)
                    if (
                        applied is not None
                        and getattr(applied, "operation_key", "") == other_key
                        and getattr(applied, "operation_fingerprint", "") == other.get("fingerprint")
                        and getattr(applied, "lifecycle", "") == "active"
                        and applied.alive()
                    ):
                        old_result = create_semantic_result(
                            applied,
                            "",
                            bool(getattr(applied, "operation_created", False)),
                        )
                        old_status = "completed"
                    else:
                        old_result = create_error(
                            "accepted create intent was abandoned before its outcome became durable"
                        )
                        old_status = "failed"
                    try:
                        await persist_intent(other_key, {
                            **other,
                            "status": old_status,
                            "result": old_result,
                            "updatedAt": time.time(),
                        })
                    except Exception as error:
                        return create_error(
                            "could not reconcile an abandoned create intent: " + str(error),
                            retryable=True,
                        )
                record = {
                    "kind": "create",
                    "session": name,
                    "fingerprint": fingerprint,
                    "status": "accepted",
                    "result": {},
                    "createdAt": time.time(),
                    "updatedAt": time.time(),
                }
                try:
                    await persist_intent(key, record)
                except Exception as error:
                    return create_error(
                        "could not durably accept create intent: " + str(error),
                        retryable=True,
                    )

            session, detail, created = await coordinate_session_request(
                first,
                spawn_if_missing,
                leave_unarmed_dormant=leave_unarmed_dormant,
                operation_key=key,
                operation_fingerprint=fingerprint,
            )
            applied = sessions.get(name)
            if (
                detail
                and applied is not None
                and getattr(applied, "operation_key", "") == key
                and getattr(applied, "operation_fingerprint", "") == fingerprint
                and getattr(applied, "lifecycle", "") == "active"
                and applied.alive()
            ):
                session = applied
                detail = ""
                created = bool(getattr(applied, "operation_created", False))
            result = create_semantic_result(session, detail, created)
            terminal = {
                **record,
                "status": "completed" if result["ok"] else "failed",
                "result": result,
                "updatedAt": time.time(),
            }
            try:
                await persist_intent(key, terminal)
            except Exception as error:
                return create_error(
                    "create outcome persistence failed: " + str(error),
                    retryable=True,
                )
            return result

    async def execute_input_intent(first, session, data, scope="local", principal=None):
        received_at = time.perf_counter() if MUX_INSTRUMENT else 0
        instrument_rid = (str(first.get("rid") or (first.get("auth") or {}).get("intentId") or "")
                          if MUX_INSTRUMENT else "")
        # A verified principal replaces the caller-declared scope outright. `scope="relay"` said
        # "the relay asked for this", which is not an identity; `principal:<id>` names who
        # authorized it, so two principals can never collide on one intent id.
        if principal is not None:
            scope = principal.intent_scope
        supplied = first.get("intentId") if principal is None else principal.intent_id
        request_id = intent_id(supplied)
        if supplied and not request_id:
            return {"t": "err", "m": "invalid intent id"}
        if not request_id:
            if session is None or not session.alive():
                return {"t": "err", "m": "session is not live: " + strict_mux_name(first.get("s", ""))}
            if "sessionId" in first or "generationId" in first:
                if sessions.get(session.name) is not session or not input_identity_matches(first, session):
                    return {"t": "err", "m": "input destination identity changed"}
            if isinstance(session, OwnerSession):
                ok, detail = await session.write_confirmed(data)
            else:
                ok, detail = await asyncio.get_running_loop().run_in_executor(
                    None, lambda: session.write_confirmed(data)
                )
            if MUX_INSTRUMENT:
                confirmed_at = time.perf_counter()
                # muxd durations share this monotonic clock; relay/client absolute times are other clocks.
                instr({"path": "input", "rid": instrument_rid,
                       "muxdDispatchToPtyWriteMs": (confirmed_at - received_at) * 1000, "ok": bool(ok)})
            return {"t": "input-ok", "s": session.name} if ok else {"t": "err", "m": detail}

        return await execute_durable_input_intent(
            first,
            session,
            data,
            scope,
            request_id,
            principal,
        )

    @state_mutation
    async def execute_durable_input_intent(first, session, data, scope, request_id, principal=None):
        key = intent_key(scope, "input", request_id)
        received_at = time.perf_counter() if MUX_INSTRUMENT else 0
        instrument_rid = (str(first.get("rid") or (first.get("auth") or {}).get("intentId") or "")
                          if MUX_INSTRUMENT else "")
        # For a signed intent the replay identity is the authorized tuple
        # (principalId, keyId, sessionUuid, intentId, bodySha256) — not the frame shape. A
        # reconnect re-signs with a fresh issuedAtMs, and that is the same operation; different
        # bytes under the same intent id are not, and still fail closed below.
        fingerprint = principal.intent_fingerprint if principal is not None else intent_fingerprint(first)
        async with operation_lock(key):
            _, settled = host_input_intent.replay_decision(intent_records.get(key), fingerprint)
            if settled is not None:
                return settled

            if session is None or not session.alive():
                return {"t": "err", "m": "session is not live: " + strict_mux_name(first.get("s", ""))}
            if "sessionId" in first or "generationId" in first:
                if sessions.get(session.name) is not session or not input_identity_matches(first, session):
                    return {"t": "err", "m": "input destination identity changed"}
            record = {
                "kind": "input",
                "session": session.name,
                "fingerprint": fingerprint,
                "status": "dispatching",
                "result": {},
                "createdAt": time.time(),
                "updatedAt": time.time(),
            }
            # Who authorized the bytes is persisted with the outcome, so an exact replay can be
            # settled from the record alone without re-consulting a possibly-revoked principal.
            if principal is not None:
                record["principal"] = principal.journal_record("dispatching")
            try:
                await persist_intent(key, record)
            except Exception as error:
                return {"t": "err", "m": "could not durably reserve input intent: " + str(error)}

            if isinstance(session, OwnerSession):
                ok, detail = await session.write_confirmed(data)
            else:
                ok, detail = await asyncio.get_running_loop().run_in_executor(
                    None, lambda: session.write_confirmed(data)
                )
            if MUX_INSTRUMENT:
                confirmed_at = time.perf_counter()
                instr({"path": "input", "rid": instrument_rid,
                       "muxdDispatchToPtyWriteMs": (confirmed_at - received_at) * 1000, "ok": bool(ok)})
            result = {"t": "input-ok", "s": session.name} if ok else {"t": "err", "m": detail}
            terminal = {
                **record,
                "status": "completed" if ok else "failed",
                "result": result,
                "updatedAt": time.time(),
            }
            if principal is not None:
                terminal["principal"] = principal.journal_record(terminal["status"])
            try:
                await persist_intent(key, terminal)
            except Exception as error:
                return {
                    "t": "err",
                    "m": "input was dispatched but its outcome is uncertain and will not be replayed: " + str(error),
                }
            return result

    @state_mutation
    async def remove_session(name, by_user, expected_session_id=None, expected_generation_id=None):
        async with launch_lock(name):
            current = sessions.get(name)
            if current is None:
                return False, "no such session: " + name
            if expected_session_id is not None or expected_generation_id is not None:
                actual_session_id = str(getattr(current, "session_id", "") or "")
                actual_generation_id = str(getattr(current, "generation_id", "") or "")
                if expected_session_id is None or not expected_generation_id:
                    return False, "fenced kill requires sessionId and generationId"
                if actual_session_id != expected_session_id:
                    return False, "fenced kill session identity mismatch"
                if actual_generation_id != expected_generation_id:
                    return False, "fenced kill generation mismatch"
            snapshot = prepare_session_stop(current, by_user)
            try:
                await manifest_save_async(sessions)
            except Exception as e:
                if not getattr(e, "committed", False):
                    restore_persisted_session(current, snapshot)
                    return False, "could not durably record session stop: " + str(e)
            ok, detail = await terminate_session_off_loop(current, by_user=by_user)
            if not ok:
                restore_persisted_session(current, snapshot)
                try:
                    await manifest_save_async(sessions)
                except Exception as restore_error:
                    return False, detail + "; active-state rollback failed: " + str(restore_error)
                return False, detail
            candidate = dict(sessions)
            candidate.pop(name, None)
            try:
                await manifest_save_async(candidate)
            except Exception as e:
                if getattr(e, "committed", False) and sessions.get(name) is current:
                    del sessions[name]
                return False, "process exited but durable tombstone cleanup is unconfirmed: " + str(e)
            if sessions.get(name) is current:
                del sessions[name]
            return True, detail

    async def reserve_launch_claim(name, cmd, candidate_ids, prev=None, ignored_live_override=None):
        if not cmd:
            return None, False, ""
        existing_claim = getattr(prev, "_launch_claim", None) if prev else None
        if existing_claim is not None and set(existing_claim.ids) == set(candidate_ids):
            return existing_claim, True, ""

        live = await asyncio.get_running_loop().run_in_executor(None, try_live_session_ids)
        ignored_live = dict(ignored_live_override or {})
        if prev and prev.alive() and ignored_live_override is None:
            owned_ok, ignored_live, owned_detail = await asyncio.get_running_loop().run_in_executor(
                None, lambda: session_owned_live_ids(prev, live)
            )
            if not owned_ok:
                return None, False, owned_detail or "could not verify current mux session ownership"
        claim, detail = await asyncio.get_running_loop().run_in_executor(
            None,
            lambda: acquire_launch_claim(
                cmd,
                candidate_ids,
                f"muxd session {name}",
                live=live,
                ignored_live=ignored_live,
            ),
        )
        return claim, False, detail

    @state_mutation
    async def coordinate_owner_registration(first, ws):
        if deployment_fenced():
            return None, "muxd deployment verification is in progress"
        name = strict_mux_name(first.get("s", ""))
        if not name:
            return None, "session name required"
        owner_key = str(first.get("ownerKey", "") or "")
        if len(owner_key) < 24:
            return None, "visible owner registration requires a reconnect key"
        adopted = bool(first.get("adopted") or first.get("externalOwner"))
        # A stream owner (spec section 6.2) is a teed local tab with a plain shell and no command muxd
        # may relaunch. It registers with an empty cmd and no identity, and must NOT take a duplicate-writer
        # launch claim: there is no writer race to arbitrate, because muxtee is the tab's only child and the
        # tab is the only writer. A claim would also block a later agent binding in the same tab.
        stream = bool(first.get("stream"))
        child_pid = int(first.get("childPid", 0) or 0)
        if adopted and child_pid <= 0:
            return None, "adopted owner registration requires a target pid"
        if adopted and not _process_start_token(child_pid):
            return None, "adopted target process is not alive"

        async with launch_lock(name):
            prev = sessions.get(name)
            cmd = (first.get("cmd", "") or "").strip() or (prev.cmd if prev else "")
            ids = first.get("ids") if isinstance(first.get("ids"), list) else []
            requested_aliases = first.get("aliases") if isinstance(first.get("aliases"), list) else []
            requested_session_id = _safe_identity(first.get("sessionId", ""))
            canonical_id, identity_aliases, candidate_ids = resolve_session_identity(
                cmd,
                requested_session_id or (getattr(prev, "session_id", "") if prev else ""),
                requested_aliases or (getattr(prev, "aliases", ()) if prev else ()),
                ids or (prev.ids if prev else None),
            )
            if adopted and not candidate_ids:
                return None, "adopted owner registration requires a verified session identity"
            live_owner_reconnect = bool(
                prev
                and getattr(prev, "owner", False)
                and not prev.alive()
                and getattr(prev, "owner_key", "") == owner_key
            )
            restored_owner_reconnect = bool(
                prev
                and getattr(prev, "expected_owner", False)
                and not getattr(prev, "owner", False)
                and not prev.alive()
                and getattr(prev, "owner_key", "") == owner_key
            )
            adopted_owner_reconnect = adopted_owner_reconnect_matches(prev, adopted, child_pid)
            reconnect = live_owner_reconnect or restored_owner_reconnect or adopted_owner_reconnect
            if prev and prev.alive():
                return None, "session already has a visible local owner: " + name
            if prev and (getattr(prev, "owner", False) or getattr(prev, "expected_owner", False)) and not reconnect:
                return None, "visible owner reconnect key did not match: " + name
            if reconnect and (
                normalized_cmd(getattr(prev, "cmd", "")) != normalized_cmd(cmd)
                or set(getattr(prev, "ids", []) or []) != set(candidate_ids)
                or bool(getattr(prev, "adopted", False)) != adopted
            ):
                return None, "visible owner reconnect identity changed: " + name

            ignored_live_override = None
            if adopted and candidate_ids and (
                not reconnect or getattr(prev, "_launch_claim", None) is None
            ):
                live = await asyncio.get_running_loop().run_in_executor(None, try_live_session_ids)
                owned_ok, ignored_live_override, owned_detail = await asyncio.get_running_loop().run_in_executor(
                    None,
                    lambda: adopted_owner_ignored_live(candidate_ids, child_pid, live),
                )
                if not owned_ok:
                    return None, owned_detail or "could not verify adopted visible owner"
            elif restored_owner_reconnect and candidate_ids:
                live = await asyncio.get_running_loop().run_in_executor(None, try_live_session_ids)
                owned_ok, ignored_live_override, owned_detail = await asyncio.get_running_loop().run_in_executor(
                    None,
                    lambda: owner_reconnect_ignored_live(candidate_ids, child_pid, live),
                )
                if not owned_ok:
                    return None, owned_detail or "could not verify reconnecting visible owner"

            if stream and not candidate_ids:
                # No command identity yet: skip the launch claim entirely (see the stream comment above).
                # `prev` keeps any claim it already holds, so binding an agent later can still take one.
                claim, preserve_existing_claim, claim_detail = None, True, ""
            else:
                claim, preserve_existing_claim, claim_detail = await reserve_launch_claim(
                    name, cmd, candidate_ids, prev, ignored_live_override=ignored_live_override
                )
            existing_claim = getattr(prev, "_launch_claim", None) if prev else None
            if candidate_ids and claim is None:
                return None, claim_detail or "could not reserve visible owner"

            tombstoned = False
            if prev and not reconnect:
                previous_snapshot = persisted_session_snapshot(prev)
                prev.lifecycle = "stopping"
                prev.stop_disposition = "replace"
                prev.child_pid = int(getattr(prev, "child_pid", 0) or first.get("childPid", 0) or 0)
                prev.child_start_token = (
                    _process_start_token(prev.child_pid)
                    or getattr(prev, "child_start_token", "")
                )
                try:
                    await manifest_save_async(sessions)
                    tombstoned = True
                except Exception as e:
                    if getattr(e, "committed", False):
                        tombstoned = True
                    else:
                        restore_persisted_session(prev, previous_snapshot)
                        if claim is not existing_claim and claim is not None:
                            claim.release()
                        return None, "could not durably reserve owner replacement: " + str(e)
                ok, detail = await terminate_session_off_loop(
                    prev,
                    by_user=False,
                    release_claim_on_success=not preserve_existing_claim,
                )
                if not ok:
                    restore_persisted_session(prev, previous_snapshot)
                    try:
                        await manifest_save_async(sessions)
                    except Exception as restore_error:
                        detail += "; active-state rollback failed: " + str(restore_error)
                    if claim is not getattr(prev, "_launch_claim", None) and claim is not None:
                        claim.release()
                    return None, "previous session did not exit: " + detail
            if prev and preserve_existing_claim:
                prev._launch_claim = None
                prev.claim_paths = []

            owner = OwnerSession(
                name,
                cmd,
                first.get("cwd", "") or (prev.cwd if prev else ""),
                int(first.get("cols") or 140),
                int(first.get("rows") or 40),
                loop,
                outq,
                ws,
                heal=bool(first.get("heal")) if "heal" in first else bool(prev.heal if prev else False),
                ids=candidate_ids,
                session_id=canonical_id,
                aliases=identity_aliases,
                owner_key=owner_key,
                adopted=adopted,
                stream=stream,
                watch_ack=bool(first.get("watchAck", False)),
            )
            owner.wake = flush_wake
            owner._launch_claim = claim
            owner.claim_paths = list(claim.paths) if claim is not None else []
            # A reconnect inherits the epoch its row carried, and never goes below wall time, so a relay
            # request minted before a muxd restart can never outrank this process's commits.
            owner.grid_epoch = max(
                int(getattr(prev, "grid_epoch", 0) or 0) if prev is not None else 0,
                int(time.time()),
            )
            owner.pane_cols, owner.pane_rows = owner.cols, owner.rows
            owner.child_pid = child_pid
            owner.child_start_token = _process_start_token(owner.child_pid)
            candidate = dict(sessions)
            candidate[name] = owner
            try:
                await manifest_save_async(candidate)
            except Exception as e:
                if getattr(e, "committed", False):
                    sessions[name] = owner
                    if existing_claim is not None and existing_claim is not claim:
                        existing_claim.release()
                    return None, "visible owner registration committed but durability is unconfirmed: " + str(e)
                if claim is not existing_claim and claim is not None:
                    claim.release()
                if preserve_existing_claim and prev is not None:
                    prev._launch_claim = existing_claim
                    prev.claim_paths = list(existing_claim.paths) if existing_claim is not None else []
                return None, "could not durably register visible owner: " + str(e)
            sessions[name] = owner
            return owner, ""

    @state_mutation
    async def coordinate_session_request(
        first,
        spawn_if_missing,
        leave_unarmed_dormant=False,
        operation_key="",
        operation_fingerprint="",
    ):
        if deployment_fenced():
            return None, "muxd deployment verification is in progress", False
        name = SAFE(first.get("s", ""))
        if not name:
            return None, "session name required", False
        if name.startswith("-"):
            return None, "session name must not start with '-'", False
        async with launch_lock(name):
            prev = sessions.get(name)
            requested_cmd = (first.get("cmd", "") or "").strip()
            requested_ids = first.get("ids") if isinstance(first.get("ids"), list) else []
            requested_aliases = first.get("aliases") if isinstance(first.get("aliases"), list) else []
            requested_session_id = _safe_identity(first.get("sessionId", ""))
            requested_relaunch = bool(first.get("relaunch"))
            requested_cwd = first.get("cwd", "") or ""
            requested_heal = bool(first.get("heal")) if ("heal" in first) else bool(prev.heal if prev else False)
            requested_identity_pending = (
                bool(first.get("identityPending"))
                if "identityPending" in first
                else bool(getattr(prev, "identity_pending", False) if prev else False)
            )
            cols = int(first.get("cols") or (prev.cols if prev else 140))
            rows = int(first.get("rows") or (prev.rows if prev else 40))
            cmd = requested_cmd or (prev.cmd if prev else "")
            cwd = requested_cwd or (prev.cwd if prev else "")
            canonical_id, identity_aliases, candidate_ids = resolve_session_identity(
                cmd,
                requested_session_id or (getattr(prev, "session_id", "") if prev else ""),
                requested_aliases or (getattr(prev, "aliases", ()) if prev else ()),
                requested_ids or (prev.ids if prev else None),
            )
            if canonical_id:
                requested_identity_pending = False
            if requested_identity_pending and requested_heal:
                return None, "cannot arm auto-resume until the fresh session identity is captured", False

            if first.get("resumeOnly") and prev and not requested_relaunch:
                if (not requested_session_id
                        or requested_session_id != getattr(prev, "session_id", "")
                        or (prev.alive() and needs_relaunch_for_command(prev, requested_cmd))):
                    return None, "resume destination is occupied by a different identity or command", False

            if prev and prev.alive() and not requested_relaunch and not needs_relaunch_for_command(prev, requested_cmd):
                claim, _, claim_detail = await reserve_launch_claim(name, cmd, candidate_ids, prev)
                if candidate_ids and claim is None:
                    return None, claim_detail or "could not reserve running session ownership", False
                snapshot = persisted_session_snapshot(prev)
                old_claim = snapshot["_launch_claim"]
                prev.heal = requested_heal
                if requested_cmd and requested_cmd != prev.cmd:
                    prev.cmd = requested_cmd
                prev.ids = candidate_ids
                prev.session_id = canonical_id
                prev.aliases = identity_aliases
                prev.identity_pending = requested_identity_pending
                prev.operation_key = operation_key
                prev.operation_fingerprint = operation_fingerprint
                prev.operation_created = False
                if claim is not None:
                    prev._launch_claim = claim
                    prev.claim_paths = list(claim.paths)
                if requested_cwd:
                    prev.cwd = requested_cwd
                if first.get("cols"):
                    prev.cols = cols
                    prev.rows = rows
                try:
                    await manifest_save_async()
                except Exception as e:
                    if getattr(e, "committed", False):
                        if old_claim is not None and old_claim is not claim:
                            old_claim.release()
                        return None, "session update committed but durability is unconfirmed: " + str(e), False
                    restore_persisted_session(prev, snapshot)
                    if claim is not None and claim is not old_claim:
                        claim.release()
                    return None, "could not durably update session: " + str(e), False
                if old_claim is not None and old_claim is not claim:
                    old_claim.release()
                if first.get("cols"):
                    prev.resize(cols, rows)
                return prev, "", False
            if prev and not spawn_if_missing:
                return prev, "", False
            if not prev and not spawn_if_missing:
                return None, "no such session: " + name, False
            if (
                leave_unarmed_dormant
                and prev
                and prev.dead
                and not prev.heal
                and not requested_heal
                and not requested_cmd
                and not requested_relaunch
            ):
                if first.get("cols"):
                    prev.cols = cols
                if first.get("rows"):
                    prev.rows = rows
                log(f"[{name}] attach to dormant unarmed session - left stopped")
                return prev, "", False

            if requested_relaunch and not cmd:
                return None, "no saved command for " + name, False
            if requested_relaunch and prev and getattr(prev, "identity_pending", False):
                return None, "fresh session identity has not been captured; refusing to start a different chat", False
            if prev and prev.alive() and bool(getattr(prev, "owner", False)):
                return None, "session has a visible local owner; close it explicitly before relaunch", False

            claim, preserve_existing_claim, claim_detail = await reserve_launch_claim(
                name, cmd, candidate_ids, prev
            )
            existing_claim = getattr(prev, "_launch_claim", None) if prev else None
            prior_deaths = list(getattr(prev, "deaths", []) or []) if prev else []
            replaced_prev = prev
            if candidate_ids and claim is None:
                return None, claim_detail or "could not reserve session launch", False

            if prev:
                previous_snapshot = persisted_session_snapshot(prev)
                prev.lifecycle = "stopping"
                prev.stop_disposition = "replace"
                prev.operation_key = operation_key
                prev.operation_fingerprint = operation_fingerprint
                prev.operation_created = True
                pty = getattr(prev, "pty", None)
                prev.child_pid = int(getattr(pty, "pid", 0) or getattr(prev, "child_pid", 0) or 0)
                prev.child_start_token = (
                    _process_start_token(prev.child_pid)
                    or getattr(prev, "child_start_token", "")
                )
                try:
                    await manifest_save_async(sessions)
                except Exception as e:
                    if not getattr(e, "committed", False):
                        restore_persisted_session(prev, previous_snapshot)
                        if claim is not existing_claim and claim is not None:
                            claim.release()
                        return None, "could not durably reserve session replacement: " + str(e), False
                ok, detail = await terminate_session_off_loop(
                    prev,
                    by_user=False,
                    release_claim_on_success=not preserve_existing_claim,
                )
                if not ok:
                    restore_persisted_session(prev, previous_snapshot)
                    try:
                        await manifest_save_async(sessions)
                    except Exception as restore_error:
                        detail += "; active-state rollback failed: " + str(restore_error)
                    if claim is not existing_claim and claim is not None:
                        claim.release()
                    return None, "previous session did not exit: " + detail, False
                if preserve_existing_claim:
                    prev._launch_claim = None
                    prev.claim_paths = []
                if sessions.get(name) is prev:
                    del sessions[name]

            created = Session(
                name, cmd, cwd, cols, rows, loop, outq, heal=requested_heal, spawn_now=False,
                ids=candidate_ids, session_id=canonical_id, aliases=identity_aliases
            )
            created.wake = flush_wake
            created._launch_claim = claim
            created.claim_paths = list(claim.paths) if claim is not None else []
            created.identity_pending = requested_identity_pending
            created.deaths = prior_deaths
            created.lifecycle = "starting"
            created.operation_key = operation_key
            created.operation_fingerprint = operation_fingerprint
            created.operation_created = True
            candidate = dict(sessions)
            candidate[name] = created
            try:
                await manifest_save_async(candidate)
            except Exception as e:
                if getattr(e, "committed", False):
                    sessions[name] = created
                else:
                    if replaced_prev is not None:
                        sessions[name] = replaced_prev
                    if claim is not None:
                        claim.release()
                return None, "could not durably reserve session start: " + str(e), False

            sessions[name] = created
            try:
                await spawn_session_off_loop(created)
            except Exception as e:
                stopped, stop_detail = await terminate_session_off_loop(created, by_user=False)
                created.lifecycle = "failed" if stopped else "stopping"
                created.stop_disposition = "" if stopped else "remove"
                created.child_pid = int(getattr(created.pty, "pid", 0) or created.child_pid or 0)
                created.child_start_token = (
                    _process_start_token(created.child_pid)
                    or getattr(created, "child_start_token", "")
                )
                created.dead = stopped
                try:
                    await manifest_save_async(sessions)
                except Exception as persist_error:
                    return None, "spawn failed and failure state could not be persisted: " + str(persist_error), False
                return None, "spawn failed: " + str(e) + "; stop=" + stop_detail, False

            created.lifecycle = "active"
            created.child_pid = int(getattr(created.pty, "pid", 0) or 0)
            created.child_start_token = (
                _process_start_token(created.child_pid)
                or getattr(created, "child_start_token", "")
            )
            try:
                await manifest_save_async(sessions)
            except Exception as e:
                if getattr(e, "committed", False):
                    return None, "spawned session is active but manifest durability is unconfirmed: " + str(e), False
                stopped, stop_detail = await terminate_session_off_loop(created, by_user=False)
                created.lifecycle = "failed" if stopped else "stopping"
                created.stop_disposition = "" if stopped else "remove"
                created.child_pid = int(getattr(created.pty, "pid", 0) or created.child_pid or 0)
                created.child_start_token = (
                    _process_start_token(created.child_pid)
                    or getattr(created, "child_start_token", "")
                )
                try:
                    await manifest_save_async(sessions)
                except Exception as persist_error:
                    return None, (
                        "active manifest commit failed; stop=" + stop_detail
                        + "; failure state persistence also failed: " + str(persist_error)
                    ), False
                return None, "could not durably activate spawned session; stop=" + stop_detail, False
            return created, "", True

    @state_mutation
    async def bind_session_identity(first):
        name = strict_mux_name(first.get("s", ""))
        if not name:
            return None, "session name required"
        cmd = (first.get("cmd", "") or "").strip()
        command_id = _safe_identity(_parse_resume_id(cmd))
        if not cmd or not command_id:
            return None, "identity binding requires a trusted resume command"
        requested_session_id = _safe_identity(first.get("sessionId", ""))
        aliases = first.get("aliases") if isinstance(first.get("aliases"), list) else []
        canonical_id, identity_aliases, candidate_ids = resolve_session_identity(
            cmd,
            requested_session_id,
            aliases,
            first.get("ids") if isinstance(first.get("ids"), list) else [],
        )
        if not canonical_id or not candidate_ids:
            return None, "identity binding did not contain an opaque session id"

        async with launch_lock(name):
            current = sessions.get(name)
            if current is None or not current.alive():
                return None, "session is not live: " + name
            expected_generation = first.get("generationId", "")
            if not isinstance(expected_generation, str) or not expected_generation or expected_generation != str(getattr(current, "generation_id", "") or ""):
                return None, "identity binding generation mismatch"
            if not getattr(current, "identity_pending", False):
                current_ids = {str(value).lower() for value in ([getattr(current, "session_id", "")] + list(getattr(current, "aliases", []) or [])) if value}
                if canonical_id.lower() in current_ids:
                    return current, ""
                # A session holding NO identity at all is not a conflict. identity_pending is only set by a
                # muxd-driven launch; when the agent is started INSIDE a plain shell (`cc --resume <id>` typed
                # at the tab), the tab stays kind="shell"/hasCommand=false with an empty session_id and
                # identity_pending false. Refusing that as "a different canonical identity" asserts an identity
                # that does not exist, so the bind is refused forever and the tab never becomes resumable.
                # Fall through to the pending path, which verifies this tab's OWN live descendant before
                # binding - so a stale or foreign proposal still cannot be attached.
                if current_ids:
                    return None, "session already has a different canonical identity"

            pty = getattr(current, "pty", None)
            root_pid = int(getattr(pty, "pid", 0) or 0) if pty is not None else 0
            live = await asyncio.get_running_loop().run_in_executor(None, try_live_session_ids)
            owned_ok, ignored_live, owned_detail = await asyncio.get_running_loop().run_in_executor(
                None,
                lambda: owner_reconnect_ignored_live(candidate_ids, root_pid, live),
            )
            if not owned_ok:
                return None, owned_detail or "could not verify pending session ownership"
            if not ignored_live:
                return None, "pending identity requires a verified live descendant"
            claim, _, claim_detail = await reserve_launch_claim(
                name,
                cmd,
                candidate_ids,
                current,
                ignored_live_override=ignored_live,
            )
            if claim is None:
                return None, claim_detail or "could not reserve captured session identity"

            snapshot = persisted_session_snapshot(current)
            old_claim = snapshot["_launch_claim"]
            current.cmd = cmd
            current.session_id = canonical_id
            current.aliases = identity_aliases
            current.ids = candidate_ids
            current._launch_claim = claim
            current.claim_paths = list(claim.paths)
            current.identity_pending = False
            try:
                await manifest_save_async()
            except Exception as e:
                if getattr(e, "committed", False):
                    if old_claim is not None and old_claim is not claim:
                        old_claim.release()
                    return None, "identity binding committed but durability is unconfirmed: " + str(e)
                restore_persisted_session(current, snapshot)
                if claim is not old_claim:
                    claim.release()
                return None, "could not durably bind session identity: " + str(e)
            if old_claim is not None and old_claim is not claim:
                old_claim.release()
            return current, ""

    @state_mutation
    async def set_session_heal(name, enabled):
        session = sessions.get(name)
        if session is None:
            return False, "no such session"
        if enabled and getattr(session, "identity_pending", False):
            return False, "fresh identity is pending"
        previous = session.heal
        session.heal = bool(enabled)
        try:
            await manifest_save_async()
        except Exception as error:
            if not getattr(error, "committed", False):
                session.heal = previous
            return False, str(error)
        return True, ""

    @state_mutation
    async def rename_session(name, target):
        session = sessions.get(name)
        if session is None or not target or target in sessions:
            return False, "invalid or conflicting session name"
        # Same tick as the payload build in manifest_save_async below (no await between them), and under
        # state_lock, which create/kill/heal/owner-registration also hold for their whole mutation: the
        # snapshot the save serialises cannot be older than the live dict.
        candidate = dict(sessions)
        candidate.pop(name)
        candidate[target] = session
        try:
            await manifest_save_async(candidate)
        except Exception as error:
            if getattr(error, "committed", False):
                sessions.pop(name, None)
                session.name = target
                sessions[target] = session
            return False, str(error)
        sessions.pop(name)
        session.name = target
        sessions[target] = session
        return True, ""

    async def loop_monitor():
        last = time.monotonic()
        last_warn = 0.0
        while True:
            await asyncio.sleep(0.5)
            now = time.monotonic()
            lag = max(0.0, now - last - 0.5)
            last = now
            with WATCH_LOCK:
                WATCH["last_tick"] = now
                WATCH["last_lag"] = lag
                WATCH["max_lag"] = max(float(WATCH.get("max_lag", 0.0)), lag)
            if lag >= LOOP_WATCHDOG_WARN and now - last_warn >= 30:
                last_warn = now
                log(f"[watchdog] event loop lag {lag:.3f}s")
    start_supervised_background(background_tasks, "loop-monitor", loop_monitor)

    async def grid_tick_loop():
        while True:
            await asyncio.sleep(GRID_TICK_INTERVAL_S)
            grid_tick_all()
    start_supervised_background(background_tasks, "grid-tick", grid_tick_loop)

    async def live_identity_projection():
        while True:
            snapshot = live_tabs_snapshot()
            await asyncio.get_running_loop().run_in_executor(None, write_live_tabs, snapshot)
            await asyncio.sleep(5)
    start_supervised_background(background_tasks, "live-identity-projection", live_identity_projection)

    async def conpty_orphan_reaper_tick():
        delay = CONPTY_REAPER_INTERVAL
        last_sig = None
        while True:
            await asyncio.sleep(delay)
            with _ORPHANED_CONPTY_LOCK:
                pending = bool(
                    _ORPHANED_CONPTY_HOSTS
                    or _PENDING_CONPTY_BASELINES
                )
            if not pending:
                # Nothing in custody: no executor dispatch at all, and the next record to
                # arrive gets reaped at the base interval rather than a backed-off one.
                delay = CONPTY_REAPER_INTERVAL
                last_sig = None
                continue
            retained = await asyncio.get_running_loop().run_in_executor(
                None,
                _reap_orphaned_conpty_hosts,
            )
            sig = _reaper_tick_signature(retained)
            delay = _reaper_backoff(last_sig, sig, delay)
            last_sig = sig
    start_supervised_background(
        background_tasks,
        "conpty-orphan-reaper",
        conpty_orphan_reaper_tick,
    )

    async def reap_unresolved_processes(restored):
        pids = set()
        if _same_process_instance(restored.child_pid, restored.child_start_token):
            pids.add(restored.child_pid)
        elif restored.child_pid > 0 and _pid_alive(restored.child_pid):
            log(
                f"[boot] ignored unverified persisted pid {restored.child_pid} for {restored.name}; "
                "the process-instance token did not match"
            )
        candidate_ids = launch_candidate_ids(restored.cmd, restored.ids)
        if candidate_ids:
            live = await asyncio.get_running_loop().run_in_executor(None, try_live_session_ids)
            if not live[0]:
                return False, live[2] or "could not inspect live agent processes"
            for session_id in candidate_ids:
                pid = (live[1] or {}).get(session_id.lower())
                if pid and int(pid) not in pids:
                    return False, (
                        f"matching live agent {session_id} has pid {pid}, but muxd cannot prove "
                        "that process belongs to this interrupted lifecycle"
                    )
        for pid in pids:
            if bool(getattr(restored, "adopted", False)):
                ok, detail = await asyncio.get_running_loop().run_in_executor(
                    None,
                    lambda target=pid, token=restored.child_start_token:
                        _terminate_adopted_process_tree(target, token),
                )
            else:
                ok, detail = await asyncio.get_running_loop().run_in_executor(
                    None, lambda target=pid: _terminate_pid_tree(target)
                )
            if not ok:
                return False, detail
        return True, "unresolved child processes are stopped"

    # Reap abandoned launch claims BEFORE boot-arming: a PC reboot or a muxd crash leaves claim files
    # behind whose owner pid is long gone, and an unswept one would refuse the very session it was
    # protecting. Off-loop — the sweep stats pids and touches disk.
    swept = await asyncio.get_running_loop().run_in_executor(None, lambda: maybe_sweep_launch_claims(True))
    if swept and (swept[0] or swept[1]):
        log(f"[boot] launch-claim sweep: {len(swept[0])} removed, {len(swept[1])} quarantined, {len(swept[2])} kept")

    # boot policy (user-specified): agents NEVER auto-start on a fresh boot unless the session was
    # ARMED (auto-resume on). Armed -> recreate + resume now. Unarmed -> a dead placeholder tab that
    # stays dormant until an explicit create/relaunch sends a non-empty resume command.
    # liveness runs a PowerShell CIM query (blocking) — NEVER call it on the event-loop thread or muxd
    # freezes and hosted sessions drop. Always hop to a worker thread.
    boot_manifest = manifest_load()
    boot_names = restore_manifest_sessions(boot_manifest, sessions, loop, outq)
    # Restored rows are constructed before the flush pump starts; bind them now so any boot-healed
    # spawn's first output wakes the pump immediately rather than waiting out the idle window.
    for s in list(sessions.values()):
        s.wake = flush_wake

    # Reconcile only after every durable record is represented in memory. Any save below is therefore
    # authoritative for the whole manifest and cannot erase entries that happened to sort later.
    for name in boot_names:
        restored = sessions.get(name)
        if restored is None:
            continue
        m = boot_manifest[name]
        if bool(m.get("stream")) or bool(getattr(restored, "stream", False)):
            # A stream row that survived a restart is by definition a tab that is not connected - muxtee
            # registers itself on connect - so it is a ghost the user cannot clear. Drop it here, through
            # the same lifecycle the live disconnect path uses, rather than leave it for the relay to list.
            sessions.pop(name, None)
            await manifest_save_async(sessions)
            log(f"[boot] dropped persisted stream tab: {name}")
            continue
        heal = bool(m.get("heal"))
        ids = m.get("ids") if isinstance(m.get("ids"), list) else []
        try:
            if restored.user_killed or (
                not restored.expected_owner
                and restored.lifecycle in ("active", "starting", "stopping")
            ):
                interrupted_lifecycle = restored.lifecycle
                reaped, detail = await reap_unresolved_processes(restored)
                if not reaped:
                    raise RuntimeError(
                        f"could not reconcile unresolved {restored.lifecycle} session {name}: {detail}"
                    )
                if boot_removes_record(restored):
                    sessions.pop(name, None)
                    await manifest_save_async(sessions)
                    log(f"[boot] completed durable stop intent for {name}")
                    continue
                restored.lifecycle = "failed" if restored.lifecycle == "starting" else "dormant"
                restored.child_pid = 0
                restored.child_start_token = ""
                restored.stop_disposition = ""
                restored.user_killed = False
                await manifest_save_async(sessions)
                log(f"[boot] reconciled unresolved lifecycle for {name}; left dormant")
                if interrupted_lifecycle != "active":
                    continue
            if restored.lifecycle == "failed":
                log(f"[boot] failed lifecycle for {name}; left dormant")
                continue
            if restored.expected_owner:
                target_alive = await asyncio.get_running_loop().run_in_executor(
                    None,
                    lambda current=restored: owner_reconnect_target_alive(current),
                )
                if not target_alive:
                    finalize_confirmed_owner_exit(restored)
                    if restored.adopted:
                        sessions.pop(name, None)
                        await manifest_save_async(sessions)
                        log(f"[boot] removed exited adopted owner: {name}")
                    else:
                        await manifest_save_async(sessions)
                        log(f"[boot] visible owner target exited; left dormant: {name}")
                    continue
                log(f"[boot] waiting for visible owner reconnect: {name}")
                continue
            if restored.identity_pending:
                log(f"[boot] fresh identity was not captured for {name}; left dormant")
                continue
            if heal and not restored.user_killed:
                _session, detail, created = await coordinate_session_request(
                    {"t": "create", "s": name, "relaunch": True, "heal": True, "ids": ids},
                    True,
                )
                if detail:
                    log(f"[boot] REFUSED auto-resume of {name}: {detail}; left dormant")
                elif created:
                    log(f"[boot] recreated + resumed (armed): {name}")
                continue
            log(f"[boot] listed as dormant (unarmed - explicit relaunch required): {name}")
        except Exception as e:
            log(f"[boot] {name} failed: {e}")

    # Custody GC runs AFTER reconciliation, so a record only faces the TTL once its real lifecycle is
    # settled: a `starting` tab that boot demoted to dormant is judged as dormant, not as whatever the
    # crash left behind. Anything reclaimed here was already invisible to the relay (the same
    # `custody_reclaimable` predicate filters live_tabs_snapshot and sess_list).
    reclaimed_at_boot = gc_expired_custody(sessions)
    if reclaimed_at_boot:
        await manifest_save_async(sessions)
        log(f"[boot] custody expired; reclaimed {len(reclaimed_at_boot)}: {', '.join(reclaimed_at_boot)}")

    async def custody_gc_tick():
        # muxd can stay up for weeks — a boot-only sweep would let dormant records accrue the whole
        # time. Same predicate, same protections, just on a timer.
        while True:
            await asyncio.sleep(CUSTODY_GC_INTERVAL_SECONDS)
            reclaimed = gc_expired_custody(sessions)
            if reclaimed:
                await manifest_save_async(sessions)
                log(f"[custody] reclaimed {len(reclaimed)} expired: {', '.join(reclaimed)}")

    async def self_heal_tick():
        # a session whose SHELL died (pty EOF) is useless — recreate + re-run its resume (max 3/10min).
        while True:
            await asyncio.sleep(15)
            for s in list(sessions.values()):
                if (
                    s.dead
                    and not s.user_killed
                    and getattr(s, "lifecycle", "active") in ("active", "dormant")
                    and s.cmd
                    and s.heal
                    and not getattr(s, "expected_owner", False)
                    and not getattr(s, "identity_pending", False)
                ):   # opt-in only: unarmed and externally-owned sessions stay down
                    now = time.time()
                    s.deaths = [t for t in s.deaths if now - t < 600]
                    if len(s.deaths) >= 3: continue
                    s.deaths.append(now)
                    _session, detail, created = await coordinate_session_request(
                        {"t": "create", "s": s.name, "relaunch": True, "heal": True, "ids": s.ids},
                        True,
                    )
                    if detail:
                        log(f"[heal] SKIP respawn of {s.name}: {detail}")
                    elif created:
                        log(f"[heal] {s.name} shell died -> respawned + resume queued")
    start_supervised_background(background_tasks, "self-heal", self_heal_tick)
    start_supervised_background(background_tasks, "custody-gc", custody_gc_tick)

    async def flush_out():
        # Output coalescing, wake-driven rather than tick-driven. The old shape slept a fixed 12ms and
        # then shipped whatever had arrived (a 12ms sleep rounds up to the Windows ~15.6ms timer). Now
        # output wakes the pump immediately and a burst is merged at drain time. The idle wait is
        # FLUSH_IDLE_WINDOW: a wait shorter than the Windows timer tick is treated as already expired
        # and spins the loop on a full core.
        wake = flush_wake
        # Bind every current session's wake to the shared event; new sessions get it at creation.
        for s in list(sessions.values()):
            s.wake = wake
        await flush_output_loop(sessions, wake, outq)
    start_supervised_background(background_tasks, "output-flush", flush_out)

    # ---- LOCAL attach server (muxctl): loopback-only, no token — a raw console client streams a session
    # exactly like a web viewer, so you get `tmux attach`-style parity from a Windows Terminal on the PC.
    async def local_serve():
        import websockets as _ws
        async def ensure_local_session(first, spawn_if_missing):
            if not spawn_if_missing:
                name = SAFE(first.get("s", ""))
                if not name:
                    return None, "session name required", False
                session = sessions.get(name)
                if session is None:
                    return None, "no such session: " + name, False
                return session, "", False
            return await coordinate_session_request(first, spawn_if_missing)

        async def handler(ws):
            headers = getattr(ws, "request_headers", None)
            if headers is None:
                headers = getattr(getattr(ws, "request", None), "headers", None)
            if headers is not None and headers.get("Origin"):
                log("[local] rejected browser-origin websocket")
                await ws.close(code=1008, reason="browser origins are not allowed")
                return
            peer = str(getattr(ws, "remote_address", ""))
            started = time.perf_counter()
            req_t = "?"
            failed = False
            with WATCH_LOCK:
                WATCH["local_active"] += 1
                WATCH["local_total"] += 1
            try:
                try:
                    raw_first = await asyncio.wait_for(ws.recv(), LOCAL_FIRST_TIMEOUT)
                    first = json.loads(raw_first if isinstance(raw_first, str) else raw_first.decode("utf-8", "replace"))
                    req_t = str(first.get("t", "?"))
                except asyncio.TimeoutError:
                    failed = True
                    log(f"[local] first frame timeout from {peer}")
                    return
                except Exception as e:
                    failed = True
                    log(f"[local] invalid first frame from {peer}: {type(e).__name__}: {e}")
                    return

                if first.get("t") == "info":
                    snap = watch_snapshot()
                    with _AGENT_TRUTH_LOCK:
                        abandoned_probes = _AGENT_TRUTH_ABANDONED
                    info = {"t": "info", "protocol": PROTOCOL, "caps": CAPS,
                            "host": HOST_IDENTITY,
                            "instanceId": PRINCIPAL_ENDPOINT.instance_id,
                            "sessions": len(sessions), "pid": os.getpid(),
                            "uptimeSec": int(time.time() - STARTED),
                            "loopLagMs": round(float(snap.get("last_lag", 0.0)) * 1000, 1),
                            "maxLoopLagMs": round(float(snap.get("max_lag", 0.0)) * 1000, 1),
                            # Process drift, reported so a caller can see the stall coming rather
                            # than inferring it from a black terminal. abandonedProbes counts probe
                            # threads wedged in kernel calls; threadCount is the direct evidence that
                            # the process is not reaping them.
                            "abandonedProbes": abandoned_probes,
                            "threadCount": threading.active_count(),
                            # The scheduling class this process actually holds. A caller that sees
                            # lag it cannot explain should look here first: a BelowNormal muxd is
                            # starved by any Normal-priority load on the box, and that presents as
                            # a black terminal with an idle-looking main thread.
                            "priorityClass": current_priority_class(),
                            "localActive": max(0, int(snap.get("local_active", 0)) - 1),
                            "localTotal": snap.get("local_total", 0),
                            "localErrors": snap.get("local_errors", 0),
                            "lastLocalMs": round(float(snap.get("last_local_ms", 0.0)), 1),
                            "lastLocalT": snap.get("last_local_t", "")}
                    if PROFILE.name != "production":
                        info["profile"] = PROFILE_ID
                    await ws.send(json.dumps(info)); return
                if first.get("t") == "ls":
                    await ws.send(json.dumps({"t": "ls", "list": sess_list()})); return
                if first.get("t") == "kill":
                    name = SAFE(first.get("s", ""))
                    if not name or name not in sessions:
                        await ws.send(json.dumps({"t": "err", "m": "no such session: " + name})); return
                    fenced = "sessionId" in first or "generationId" in first
                    if fenced and (not isinstance(first.get("sessionId"), str)
                                   or _safe_identity(first["sessionId"]) != first["sessionId"]
                                   or not isinstance(first.get("generationId"), str) or not first["generationId"]
                                   or _safe_identity(first["generationId"]) != first["generationId"]):
                        await ws.send(json.dumps({"t": "err", "m": "fenced kill requires exact sessionId and generationId"})); return
                    ok, detail = await remove_session(
                        name, by_user=True,
                        expected_session_id=_safe_identity(first.get("sessionId", "")) if fenced else None,
                        expected_generation_id=_safe_identity(first.get("generationId", "")) if fenced else None,
                    )
                    if fenced and not ok:
                        await ws.send(json.dumps({"t": "err", "m": detail})); return
                    if not ok:
                        await ws.send(json.dumps({"t": "err", "m": detail})); return
                    await ws.send(json.dumps({"t": "killed", "s": name})); return
                if first.get("t") == "owner":
                    try:
                        await serve_owner_connection(
                            ws, first, sessions, outq, owner_manifest.schedule, coordinate_owner_registration
                        )
                    finally:
                        # Flush on every exit, including a raised one: pending manifest state must land.
                        await owner_manifest.flush()
                    return
                if first.get("t") == "bind":
                    s, detail = await bind_session_identity(first)
                    if s is None:
                        await ws.send(json.dumps({"t": "err", "m": detail})); return
                    outq.put_nowait(("dead", s.name, ""))  # force relay session-list refresh
                    await ws.send(json.dumps({"t": "bind-ok", "s": s.name, "sessionId": s.session_id})); return
                if first.get("t") == "create":
                    result = await coordinate_create_intent(first, "local", True)
                    if not result.get("ok"):
                        await ws.send(json.dumps({
                            "t": "err", "m": result.get("detail", "create failed"),
                            "retryable": bool(result.get("retryable", True)),
                        })); return
                    session = result.get("session") or {}
                    await ws.send(json.dumps({
                        "t": "created",
                        "s": session.get("name", strict_mux_name(first.get("s", ""))),
                        "created": bool(result.get("created")),
                        "alive": bool(session.get("alive")),
                        "generationId": session.get("generationId", ""),
                    })); return
                if first.get("t") == "input":
                    name = SAFE(first.get("s", ""))
                    s = sessions.get(name)
                    try:
                        data = base64.b64decode(first.get("d", ""), validate=True)
                    except Exception:
                        await ws.send(json.dumps({"t": "err", "m": "invalid input payload"})); return
                    if not data:
                        await ws.send(json.dumps({"t": "err", "m": "input payload is empty"})); return
                    result = await execute_input_intent(first, s, data)
                    await ws.send(json.dumps(result)); return
                if first.get("t") == "open":
                    s, err, _created = await ensure_local_session(first, True)
                else:
                    s, err, _created = await ensure_local_session(first, False)
                if err:
                    await ws.send(json.dumps({"t": "err", "m": err})); return
                lq = LocalViewerQueue(); s.local.add(lq)
                if first.get("cols"):
                    update_local_session_size(s, lq, first.get("cols"), first.get("rows") or 40)
                try:
                    sb_limit = int(first.get("sb") if first.get("sb") is not None else LOCAL_SB_SEND)
                    replay = await asyncio.get_running_loop().run_in_executor(
                        None, lambda: attach_replay_payload(s, sb_limit)
                    )
                    if replay:
                        await ws.send(replay)
                    # A visible owner needs an explicit snapshot; PTY resize nudges only work for headless sessions.
                    if isinstance(s, OwnerSession):
                        s._send_owner({"t": "redraw"})
                    else:
                        await asyncio.get_running_loop().run_in_executor(None, repaint_viewer, s)
                    pt = asyncio.create_task(pump_local_viewer(ws, s, lq))
                    try:
                        async for raw in ws:
                            if isinstance(raw, (bytes, bytearray)):
                                s.write(bytes(raw)); continue
                            try: m = json.loads(raw)
                            except Exception: continue
                            if m.get("t") == "i": s.write(base64.b64decode(m.get("d", "")))
                            elif m.get("t") == "resize":
                                update_local_session_size(
                                    s, lq, m.get("cols", 140), m.get("rows", 40)
                                )
                    finally: pt.cancel()
                finally:
                    s.local.discard(lq)
                    s.local_sizes.pop(lq, None)
                    if not s.remote_size_active:
                        restore_local_session_size(s)
            except _ws.exceptions.ConnectionClosedOK:
                pass
            except Exception as e:
                failed = True
                log(f"[local] {req_t} handler failed for {peer}: {type(e).__name__}: {e}")
                try:
                    await ws.send(json.dumps({"t": "err", "m": f"local handler failed: {type(e).__name__}"}))
                except Exception:
                    pass
            finally:
                elapsed_ms = (time.perf_counter() - started) * 1000
                with WATCH_LOCK:
                    WATCH["local_active"] = max(0, int(WATCH.get("local_active", 0)) - 1)
                    WATCH["last_local_ms"] = elapsed_ms
                    WATCH["last_local_t"] = req_t
                    WATCH["last_local_peer"] = peer
                    if failed:
                        WATCH["local_errors"] += 1
                if failed or (req_t in ("info", "ls", "kill", "create") and elapsed_ms > 1000):
                    log(f"[local] {req_t} from {peer} finished in {elapsed_ms:.1f}ms failed={failed}")
        # Auto-rebind loop: if the local attach server ever fails to bind or its task exits (which used to
        # leave `mux` locally dead until a full muxd restart), keep retrying so it self-heals.
        while True:
            try:
                async with _ws.serve(handler, "127.0.0.1", LOCAL_PORT, ping_interval=20,
                                     ping_timeout=10, close_timeout=2, max_queue=32,
                                     max_size=LOCAL_MAX_MESSAGE):
                    log(f"local attach server listening on 127.0.0.1:{LOCAL_PORT}")
                    await asyncio.Future()
            except Exception as e:
                log(f"local attach server failed on :{LOCAL_PORT}: {e}; retrying in 3s")
                await asyncio.sleep(3)
    start_supervised_background(background_tasks, "local-server", local_serve)

    import websockets
    backoff = 1
    while True:
        url = None
        for cand in RELAYS:
            url = cand + ("&" if "?" in cand else "?") + "token=" + urllib.parse.quote(TOKEN, safe="")
            try:
                tls_context = await relay_tls_context(url)
                async with websockets.connect(
                    url,
                    ssl=tls_context,
                    max_size=8_000_000,
                    ping_interval=20,
                    ping_timeout=15,
                    open_timeout=8,
                ) as ws:
                    backoff = 1
                    log(f"connected to relay {cand}")
                    stale_frames = 0
                    while True:
                        try:
                            outq.get_nowait()
                            stale_frames += 1
                        except asyncio.QueueEmpty:
                            break
                    if stale_frames or outq.dropped:
                        log(
                            f"relay backlog reset on reconnect: stale={stale_frames} "
                            f"dropped={outq.dropped}; session rings remain available for scrollback"
                        )
                        outq.dropped = 0
                    hello = {"t": "hello", "host": HOST_IDENTITY,
                             "protocol": PROTOCOL, "caps": CAPS,
                             "instanceId": PRINCIPAL_ENDPOINT.instance_id,
                             "sessions": sess_list()}
                    # The index the binary frames address by slot. Built from the SAME list the hello
                    # carries, so slot N is `sessions[N].name` on the relay too, and it is rebuilt on every
                    # reconnect because the session set can have changed while the link was down.
                    hello_sessions = hello["sessions"]
                    index_of = {str(s.get("name", "")): i for i, s in enumerate(hello_sessions)}
                    session_at = [str(s.get("name", "")) for s in hello_sessions]
                    if PROFILE.name != "production":
                        hello["profile"] = PROFILE_ID
                    await ws.send(json.dumps(hello))

                    async def pump_out():
                        while True:
                            kind, name, data = await outq.get()
                            if kind == "o":
                                frame = encode_host_binary("o", len(session_at), index_of.get(name, -1), data)
                                if frame is not None:
                                    await ws.send(frame)
                                else:
                                    # No slot: a session created after this hello reached the relay's list
                                    # through `sessions`, but its index is only in the NEXT hello. Rather
                                    # than drop output, fall back to the JSON frame the relay always reads.
                                    await ws.send(json.dumps({"t": "o", "s": name, "d": base64.b64encode(data).decode()}))
                            elif kind == "resync":
                                # This session alone blew its egress budget; its backlog was dropped at a
                                # frame boundary. Tell the relay to repaint from scrollback, not from a gap.
                                await ws.send(json.dumps({"t": "resync", "s": name}))
                            elif kind == "dead":
                                await ws.send(json.dumps({"t": "sessions", "list": sess_list()}))
                            elif kind == "gridAck":
                                # A grid request the tee refused or never answered. `data` is the frame.
                                await ws.send(data)
                            elif kind == "watchAck":
                                # The tee's answer to a `watch`: did it send a ring snapshot? The relay holds
                                # an attach's scrollback request on this, so it must not wait behind output.
                                await ws.send(data)

                    async def pump_status():
                        while True:
                            await asyncio.sleep(5)
                            refresh_live_custody()   # a session that is alive right now cannot go stale
                            # divided cadence: the pump ticks every 5s, the claim sweep self-throttles
                            # to CLAIM_SWEEP_SECONDS (~60s). Off-loop: it stats pids and touches disk.
                            try: await asyncio.get_running_loop().run_in_executor(None, maybe_sweep_launch_claims)
                            except Exception: pass
                            await ws.send(json.dumps({"t": "sessions", "list": sess_list()}))

                    async def lan_return():
                        # A2 #5: we're on a FALLBACK link (e.g. public wss) — periodically check if the
                        # preferred (LAN) relay is reachable again; if so, drop this link so the outer loop
                        # reconnects starting at RELAYS[0] and we stop paying the fallback latency tax.
                        while True:
                            await asyncio.sleep(LAN_RETURN_INTERVAL)
                            try:
                                lan = RELAYS[0] + ("&" if "?" in RELAYS[0] else "?") + "token=" + TOKEN
                                async with websockets.connect(lan, open_timeout=6) as p:
                                    await p.close()
                                log("preferred (LAN) relay reachable again → switching back")
                                await ws.close(); return
                            except Exception:
                                pass

                    tasks = [asyncio.create_task(pump_out()), asyncio.create_task(pump_status())]
                    if cand != RELAYS[0]:
                        tasks.append(asyncio.create_task(lan_return()))
                    try:
                        # Correlation id for the NEXT input on each session, carried by the relay in its
                        # own small frame. Keyed by session so two lanes can never steal each other's rid;
                        # the relay stamps `s` so this frame lands on the same lane as its input.
                        pending_instr = {}
                        livechat_fences = {}

                        async def consume_livechat_fence(fence_name, fence_session):
                            fence = livechat_fences.pop(fence_name, None)
                            if not fence:
                                return None, None, None
                            if time.monotonic() - float(fence.get("at") or 0) > 20.0:
                                return False, "livechat fence expired", fence
                            pid = int(getattr(fence_session, "child_pid", 0) or 0)
                            token = str(getattr(fence_session, "child_start_token", "") or "")
                            if pid <= 0 or not _same_process_instance(pid, token):
                                return False, "registered tab process changed", fence
                            try:
                                resolved = await asyncio.get_running_loop().run_in_executor(
                                    None, lambda: live_chat.resolve_transcript(pid)
                                )
                            except Exception as error:
                                return False, "resolve error: " + str(error)[:160], fence
                            if not isinstance(resolved, dict) or not resolved.get("ok"):
                                return False, str((resolved or {}).get("code") or "unresolved transcript"), fence
                            if not live_chat.fence_matches(resolved, fence.get("key"), fence.get("leaf")):
                                return False, "active leaf changed", fence
                            return True, None, fence

                        def livechat_fence_ack(fence, ok, code="", detail=""):
                            if not fence:
                                return None
                            return {
                                "t": "fencer", "s": fence.get("s", ""),
                                "rid": fence.get("rid", ""),
                                "channelId": fence.get("channelId", ""),
                                "ok": bool(ok), "code": code, "detail": detail,
                                "key": fence.get("key", ""), "leaf": fence.get("leaf", ""),
                            }

                        async def handle_relay_frame(raw):
                            try:
                                # One bad command must cost that command and nothing else. This link is
                                # the ONLY path from this box to the web UI, so an exception escaping
                                # the dispatch below is not one lost reply - it is every tab going dark
                                # until muxd reconnects. Keep the failure local to the frame that caused
                                # it; CancelledError is a BaseException and still propagates for shutdown.
                                # A binary frame is ours by construction: JSON frames always arrive as text,
                                # so an opcode byte is unambiguous. It carries kind+slot+payload; anything
                                # malformed is dropped rather than guessed at, exactly like a bad JSON frame.
                                if isinstance(raw, (bytes, bytearray, memoryview)):
                                    decoded = decode_host_binary(raw, len(session_at), session_at)
                                    if decoded is None:
                                        return
                                    bkind, bname, bpayload = decoded
                                    if bkind == "i":
                                        # muxd is a conduit for input too: a binary `i` may only carry bytes
                                        # for a session that has a live signed-input path. Unsigned input is
                                        # refused unless the legacy `d` proof path (enforce-mode) allows it, so
                                        # a binary frame here is treated exactly as a JSON `i` whose body is
                                        # the raw payload and whose proof it does not carry -- authorize_relay_input
                                        # decides, and in enforce mode it refuses.
                                        bm = {"t": "i", "s": bname, "d": base64.b64encode(bpayload).decode(),
                                              "rid": pending_instr.pop(bname, "")}
                                        bsession = sessions.get(bname)
                                        if bsession is None:
                                            return
                                        fence_ok, fence_err, bfence = await consume_livechat_fence(bname, bsession)
                                        if fence_ok is False:
                                            ack = livechat_fence_ack(bfence, False, "livechat-fence", fence_err)
                                            if ack:
                                                await ws.send(json.dumps(ack))
                                            await ws.send(json.dumps({
                                                "t": "err", "s": bname, "code": "livechat-fence",
                                                "error": "livechat-fence", "detail": fence_err,
                                            }))
                                            return
                                        bprincipal, bbody, brefusal = authorize_relay_input(bm, bsession)
                                        if brefusal is not None:
                                            refused = brefusal.frame(bname)
                                            await ws.send(json.dumps(refused))
                                            ack = livechat_fence_ack(bfence, False, brefusal.code, brefusal.detail)
                                            if ack:
                                                await ws.send(json.dumps(ack))
                                        else:
                                            boutcome = await execute_input_intent(bm, bsession, bbody, principal=bprincipal)
                                            if boutcome.get("t") == "err":
                                                await ws.send(json.dumps(relay_input_error_frame(boutcome, bname, bm, bprincipal)))
                                                ack = livechat_fence_ack(
                                                    bfence, False,
                                                    str(boutcome.get("code") or "input-refused"),
                                                    str(boutcome.get("m") or boutcome.get("detail") or "input refused"),
                                                )
                                                if ack:
                                                    await ws.send(json.dumps(ack))
                                            elif bfence:
                                                await ws.send(json.dumps(livechat_fence_ack(bfence, True)))
                                        return
                                    if bkind == "r" and bname in sessions:
                                        rsession = sessions[bname]
                                        if isinstance(rsession, OwnerSession):
                                            rsession._send_owner({"t": "redraw"})
                                        else:
                                            await asyncio.get_running_loop().run_in_executor(None, repaint_viewer, rsession)
                                        return
                                    return
                                try: m = json.loads(raw)
                                except Exception: return
                                t = m.get("t")
                                name = strict_mux_name(m.get("s", ""))
                                if t == "instr":
                                    # Correlation only; applied to the very next input on this session.
                                    if MUX_INSTRUMENT:
                                        pending_instr[name] = str(m.get("rid") or "")
                                    return
                                if t == "fence":
                                    # Composer leaf fence from the relay for the NEXT input on this session.
                                    # Stored one-shot; no PTY write happens here.
                                    if m.get("kind") == "livechat" and name in sessions:
                                        fkey = m.get("key")
                                        fleaf = m.get("leaf")
                                        if (isinstance(fkey, str) and isinstance(fleaf, str)
                                                and 0 < len(fkey) <= 512 and 0 < len(fleaf) <= 128):
                                            livechat_fences[name] = {
                                                "s": name,
                                                "rid": str(m.get("rid") or "")[:80],
                                                "channelId": str(m.get("channelId") or "")[:80],
                                                "key": fkey, "leaf": fleaf, "at": time.monotonic(),
                                            }
                                    return
                                if t == "create":
                                    violation = remote_create_violation(m)
                                    if violation:
                                        log(f"[relay] rejected create protocol frame: {violation}")
                                        await ws.close(code=1008, reason="create frame violated protocol")
                                        return
                                    request_id = str(m.get("rid", "") or "")
                                    result = await coordinate_create_intent(
                                        m, "relay", True, leave_unarmed_dormant=True
                                    )
                                    if not result.get("ok"):
                                        log(f"[{name}] create REFUSED: {result.get('detail', 'create failed')}")
                                        await ws.send(json.dumps({
                                            "t": "createResult",
                                            "rid": request_id,
                                            "s": name,
                                            "ok": False,
                                            "created": False,
                                            "detail": result.get("detail", "muxd refused the create request"),
                                            "retryable": bool(result.get("retryable")),
                                        }))
                                    else:
                                        await ws.send(json.dumps({
                                            "t": "createResult",
                                            "rid": request_id,
                                            "s": name,
                                            "ok": True,
                                            "created": bool(result.get("created")),
                                            "detail": "",
                                            "retryable": False,
                                            "session": result.get("session") or {},
                                        }))
                                        # The session now exists; say so on the list channel too, rather than
                                        # waiting for the next pump_status tick (up to 5 s). The relay's
                                        # create path queues the start over the app-command bridge and then
                                        # confirms with waitForHostState against ITS OWN hostSessions, which
                                        # only pump_status refreshes -- so a create that had already
                                        # succeeded still read as "not visible on muxd" for as long as the
                                        # timer had left to run. Pushing here makes the confirmation
                                        # immediate. Sent only on the success branch: a refusal has no new
                                        # list to announce.
                                        await ws.send(json.dumps({"t": "sessions", "list": sess_list()}))
                                    return
                                elif t == "principal":
                                    # Principal registration (§3.4). muxd owns the registry, its ACL
                                    # revision and its lease epoch; the relay only carries the request
                                    # here and the granted tuple back. The registration mutates the
                                    # endpoint muxd is already serving -- not a fresh load from disk --
                                    # so the instanceId `hello` advertised is the one persisted; see
                                    # host_input_intent.register_principal_pem.
                                    request_id = str(m.get("rid", "") or "")
                                    principal_session = sessions.get(name)
                                    if str(m.get("op", "")) != "register":
                                        await ws.send(json.dumps({
                                            "t": "principalResult", "rid": request_id, "s": name,
                                            "ok": False, "code": "principal-invalid",
                                            "detail": "unsupported principal operation",
                                        }))
                                    elif principal_session is None:
                                        await ws.send(json.dumps({
                                            "t": "principalResult", "rid": request_id, "s": name,
                                            "ok": False, "code": "principal-unknown-session",
                                            "detail": "no such session",
                                        }))
                                    else:
                                        try:
                                            # Lanes make this handler concurrent across sessions; the registry
                                            # file and endpoint are shared, so one registration at a time.
                                            # (The ordering with this session's input is the lane's job.)
                                            async with principal_registration_lock:
                                                grant = await asyncio.get_running_loop().run_in_executor(
                                                    None,
                                                    lambda current=principal_session, frame=m: host_input_intent.register_principal_pem(
                                                        frame.get("publicKeyPem"), frame.get("principalId"),
                                                        frame.get("keyId"), host_input_intent.session_uuid_of(current),
                                                        PRINCIPAL_ENDPOINT, _principal_registry_path(),
                                                        roles=frame.get("roles"),
                                                    ),
                                                )
                                        except Exception as error:
                                            code = getattr(error, "code", "principal-registration-failed")
                                            log(f"[{name}] principal registration refused: {code}: {error}")
                                            await ws.send(json.dumps({
                                                "t": "principalResult", "rid": request_id, "s": name,
                                                "ok": False, "code": code, "detail": str(error),
                                            }))
                                        else:
                                            log(f"[{name}] principal registered: {grant.get('principalId')}")
                                            await ws.send(json.dumps({
                                                "t": "principalResult", "rid": request_id, "s": name,
                                                "ok": True, **grant,
                                            }))
                                    return
                                elif t == "heal" and name in sessions:
                                    healed, detail = await set_session_heal(name, bool(m.get("on")))
                                    if not healed and detail == "fresh identity is pending":
                                        log(f"[{name}] refused auto-resume while fresh identity is pending")
                                    elif not healed:
                                        log(f"[{name}] heal persistence failed: {detail}")
                                        await ws.send(json.dumps({
                                            "t": "sessions",
                                            "list": sess_list(),
                                            "notice": "auto-resume policy was not persisted",
                                        }))
                                elif t in ("watch", "unwatch"):
                                    # Recorded even with no live session: a stream owner row is popped the
                                    # moment its link drops, so the relay's attach can land in exactly the
                                    # window where the tab is between reconnects. Dropping the statement
                                    # there is what used to leave a rebuilt owner permanently unwatched.
                                    wanted = t == "watch"
                                    if name:
                                        remember_desired_watch(name, wanted)
                                    session = sessions.get(name)
                                    if isinstance(session, OwnerSession):
                                        # muxd is the authority on whether a re-statement can produce a
                                        # snapshot. set_watched is idempotent, so when the owner is ALREADY
                                        # watching it forwards nothing - the tee never sees the frame and no
                                        # snapshot or ack can ever come. Answering here is what keeps a
                                        # relay that waits on this attach from idling into the banner.
                                        was_watched = bool(session.watched)
                                        session.set_watched(wanted)
                                        if (wanted and was_watched and session.stream
                                                and getattr(session, "watch_ack", False)):
                                            outq.put_nowait(("watchAck", name, json.dumps({
                                                "t": "watchAck", "s": name, "snapshot": False,
                                            })))
                                        if session.stream:
                                            log(f"[{name}] " + (
                                                "watched: forwarding owner output" if wanted
                                                else "unwatched: owner output parked in the ring"))
                                    elif wanted and session is not None:
                                        # R5: a viewer just attached to a headless session. An alt-screen
                                        # TUI answers the size wiggle; an inline app that enabled ?1004 is
                                        # asked to repaint with FOCUS_IN (redraw_nudge alone leaves it stale).
                                        await asyncio.get_running_loop().run_in_executor(None, repaint_viewer, session)
                                elif t == "i" and name in sessions:
                                    # A refusal returns before any write, so a frame without an
                                    # accepted proof performs zero PTY writes.
                                    rid_pending = pending_instr.pop(name, "")
                                    if not m.get("rid") and rid_pending:
                                        m["rid"] = rid_pending
                                    input_session = sessions[name]
                                    fence_ok, fence_err, fence = await consume_livechat_fence(name, input_session)
                                    if fence_ok is False:
                                        log(f"[{name}] input refused: livechat-fence: {fence_err}")
                                        ack = livechat_fence_ack(fence, False, "livechat-fence", fence_err)
                                        if ack:
                                            await ws.send(json.dumps(ack))
                                        await ws.send(json.dumps({
                                            "t": "err", "s": name, "code": "livechat-fence",
                                            "error": "livechat-fence", "detail": fence_err,
                                        }))
                                        return
                                    # Remote input is proof the owning device is still there: refresh the
                                    # pin TTL so an idle hands-on viewer does not lose the grid.
                                    owner_touch(input_session)
                                    principal, body, refusal = authorize_relay_input(m, input_session)
                                    if refusal is not None:
                                        log(f"[{name}] input refused: {refusal.code}: {refusal.detail}")
                                        refused = refusal.frame(name)
                                        refused["channelId"] = str(
                                            m.get("channelId")
                                            or ((m.get("auth") or {}).get("channelId") if isinstance(m.get("auth"), dict) else "")
                                            or ""
                                        )
                                        await ws.send(json.dumps(refused))
                                        ack = livechat_fence_ack(fence, False, refusal.code, refusal.detail)
                                        if ack:
                                            await ws.send(json.dumps(ack))
                                    else:
                                        outcome = await execute_input_intent(
                                            m, input_session, body, principal=principal
                                        )
                                        if outcome.get("t") == "err":
                                            await ws.send(json.dumps(relay_input_error_frame(
                                                outcome, name, m, principal
                                            )))
                                            ack = livechat_fence_ack(
                                                fence, False,
                                                str(outcome.get("code") or "input-refused"),
                                                str(outcome.get("m") or outcome.get("detail") or "input refused"),
                                            )
                                            if ack:
                                                await ws.send(json.dumps(ack))
                                        elif fence:
                                            await ws.send(json.dumps(livechat_fence_ack(fence, True)))
                                elif t == "resize" and name in sessions:
                                    session = sessions[name]
                                    if isinstance(session, OwnerSession) and getattr(session, "stream", False):
                                        # A teed local tab: the device either takes the grid (request
                                        # with an epoch) or releases it back to the pane.
                                        requester = str(m.get("owner") or "").strip()
                                        if m.get("active") is False or requester in ("", "local"):
                                            if owner_reclaim_local(session, reason="release"):
                                                # This dispatch runs inside main(), where the manifest
                                                # callable is manifest_save_async; save_manifest only
                                                # exists in serve_owner_connection's parameters.
                                                await manifest_save_async(sessions)
                                        else:
                                            # A viewport report from the owning device is also liveness.
                                            owner_touch(session)
                                            if owner_request_grid(
                                                session, m.get("cols"), m.get("rows"),
                                                m.get("epoch"), requester, m.get("label", ""),
                                            ):
                                                await manifest_save_async(sessions)
                                            else:
                                                # Tell the relay so it can retry once at the current
                                                # epoch + 1: its pin record outlives a relay restart.
                                                _grid_report(session, m.get("epoch"), False, "stale epoch")
                                    else:
                                        apply_remote_session_size(session, m)
                                elif t == "redraw" and name in sessions:
                                    session = sessions[name]
                                    if isinstance(session, OwnerSession):
                                        session._send_owner({"t": "redraw"})
                                    else:
                                        await asyncio.get_running_loop().run_in_executor(None, repaint_viewer, session)
                                elif t == "sb" and name in sessions:
                                    session = sessions[name]
                                    scrollback_limit = m.get("max", SB_SEND)
                                    scrollback_request_id = str(m.get("rid", "") or "")
                                    scrollback_received_at = time.perf_counter() if MUX_INSTRUMENT else 0
                                    view = await asyncio.get_running_loop().run_in_executor(
                                        None,
                                        lambda current=session, limit=scrollback_limit: current.scrollback_view(limit),
                                    )
                                    # The positional cut rides the same reply, additive: the body is
                                    # everything below `pos`, and `pos: null` (dirty) is distinct from
                                    # an old muxd that omits the key entirely.
                                    await ws.send(json.dumps({
                                        "t": "sb",
                                        "s": name,
                                        "rid": scrollback_request_id,
                                        "d": base64.b64encode(view["d"]).decode(),
                                        "pos": view["pos"],
                                        "start": view["start"],
                                        "generationId": str(getattr(session, "generation_id", "") or ""),
                                        "resync": bool(view["resync"]),
                                    }))
                                    if MUX_INSTRUMENT:
                                        replied_at = time.perf_counter()
                                        instr({"path": "attach", "rid": scrollback_request_id,
                                               "muxdReceiveMs": scrollback_received_at * 1000,
                                               "muxdSnapshotReplyMs": replied_at * 1000,
                                               "muxdSnapshotMs": (replied_at - scrollback_received_at) * 1000})
                                    # Byte replay can't rebuild a full-screen TUI on its own; nudge the app to
                                    # emit an authoritative full frame right after the replay.
                                    await asyncio.get_running_loop().run_in_executor(None, repaint_viewer, session)
                                elif t == "rename" and name in sessions:
                                    to = strict_mux_name(m.get("to", ""))
                                    if to and to not in sessions:
                                        renamed, detail = await rename_session(name, to)
                                        if not renamed:
                                            log(f"[{name}] rename persistence failed: {detail}")
                                            await ws.send(json.dumps({
                                                "t": "sessions",
                                                "list": sess_list(),
                                                "notice": "session rename durability is unconfirmed",
                                            }))
                                            return
                                        await ws.send(json.dumps({"t": "sessions", "list": sess_list()}))
                                elif t == "tail" and name in sessions:
                                    session = sessions[name]
                                    lines = int(m.get("lines") or 40)
                                    tail = await asyncio.get_running_loop().run_in_executor(
                                        None,
                                        lambda current=session, count=lines: current.tail_text(
                                            nbytes=200000,
                                            lines=count,
                                        ),
                                    )
                                    await ws.send(json.dumps({"t": "tailr", "rid": m.get("rid", ""), "text": tail}))
                                elif t == "livechat":
                                    # Structured Gateway event stream for a REGISTERED local tab. The tab
                                    # name is the only identity the relay may name; the transcript path is
                                    # resolved here from the PC's own process tree and gateway state, never
                                    # from the request. Read-only: no input path, no writes.
                                    rid = m.get("rid", "")
                                    session = sessions.get(name)
                                    if session is None:
                                        await ws.send(json.dumps({
                                            "t": "livechatr", "rid": rid, "ok": False,
                                            "code": "unknown-session", "detail": "session is not registered",
                                        }))
                                        return
                                    pid = int(getattr(session, "child_pid", 0) or 0)
                                    token = str(getattr(session, "child_start_token", "") or "")
                                    if pid <= 0 or not _same_process_instance(pid, token):
                                        await ws.send(json.dumps({
                                            "t": "livechatr", "rid": rid, "ok": False,
                                            "code": "stale-session",
                                            "detail": "registered tab process instance is gone or changed",
                                        }))
                                        return
                                    opts = {"after": m.get("after"), "before": m.get("before"),
                                            "key": m.get("key", ""), "gen": m.get("gen", ""),
                                            "sig": m.get("sig", "")}
                                    try:
                                        result = await asyncio.get_running_loop().run_in_executor(
                                            None,
                                            lambda: live_chat.handle_request(
                                                name, pid, opts, expected_start_token=token),
                                        )
                                    except Exception as error:
                                        result = {"ok": False, "code": "resolve-error",
                                                  "detail": str(error)[:200]}
                                    result = dict(result, t="livechatr", rid=rid)
                                    await ws.send(json.dumps(result))
                                elif t == "kill":
                                    session_id = m.get("sessionId")
                                    generation_id = m.get("generationId")
                                    reply = {"s": name, "rid": m.get("rid", ""),
                                             "sessionId": session_id, "generationId": generation_id}
                                    if (not isinstance(session_id, str) or _safe_identity(session_id) != session_id
                                            or not isinstance(generation_id, str) or not generation_id
                                            or _safe_identity(generation_id) != generation_id or not m.get("rid")):
                                        await ws.send(json.dumps({**reply, "t": "killResult", "ok": False,
                                                                 "detail": "exact sessionId, generationId and rid required"}))
                                        return
                                    ok, detail = await remove_session(name, by_user=True,
                                        expected_session_id=session_id, expected_generation_id=generation_id)
                                    if not ok:
                                        log(f"[{name}] remote stop failed: {detail}")
                                        await ws.send(json.dumps({**reply, "t": "killResult", "ok": False,
                                                                 "uncertain": True, "detail": detail}))
                                    else:
                                        await ws.send(json.dumps({**reply, "t": "killed"}))
                                    # Announce the new list IMMEDIATELY, not on the next pump_status tick.
                                    # pump_status is a fixed 5 s cadence, so without this the relay's
                                    # hostSessions still held the killed session when this very handler
                                    # returned, and the relay's confirmation poll (waitForHostState, 100 ms
                                    # interval) could not observe the removal for up to 5 s. That is the
                                    # "erasing a terminal takes a handful of seconds" delay: the removal had
                                    # already happened, and only its announcement was waiting on a timer.
                                    await ws.send(json.dumps({"t": "sessions", "list": sess_list()}))
                            except asyncio.CancelledError:
                                raise
                            except Exception as dispatch_error:
                                log(f"[relay] command dispatch raised, link kept up: {dispatch_error!r}")

                        def relay_dispatch_started(lane, wait):
                            # t_handler_start - t_ws_recv, local monotonic: how long a frame sat
                            # between the read loop taking it and its handler beginning.
                            instr({"path": "dispatch", "lane": lane, "waitMs": wait * 1000})

                        dispatcher = RelayDispatcher(
                            handle_relay_frame,
                            lambda raw: relay_frame_lanes(raw, session_at),
                            on_start=relay_dispatch_started if MUX_INSTRUMENT else None,
                        )
                        try:
                            # The read loop only enqueues; see RelayDispatcher for the ordering contract.
                            async for raw in ws:
                                try:
                                    dispatcher.submit(raw)
                                except RelayDispatchOverflow as overflow:
                                    log(f"[relay] dispatch lane {overflow} is backed up; dropping the link "
                                        f"so the relay resynchronises instead of losing a frame")
                                    await ws.close(code=1013, reason="relay dispatch lane overflow")
                                    break
                        finally:
                            # In-flight handlers finish (bounded) before the link state they use is torn down.
                            await dispatcher.close()
                    finally:
                        for tk in tasks: tk.cancel()
                        clear_remote_size_ownership()
            except Exception as e:
                log("relay link dropped/failed: " + relay_link_failure_detail(cand, e))
            # try next candidate immediately; back off only after all fail
        await asyncio.sleep(backoff)
        backoff = min(15, backoff * 2)

if __name__ == "__main__":
    os.makedirs(DIR, exist_ok=True)
    log("=== muxd starting ===")
    apply_process_priority()
    ok, detail = acquire_single_instance()
    if not ok:
        _log_now("FATAL: refusing to start duplicate muxd: " + detail)
        sys.exit(0)
    if not TOKEN or not RELAYS:
        log("FATAL: need MUX_HOST_TOKEN (keysafe-injected env, or muxd.env) and RELAY_LAN/RELAY_PUBLIC"); sys.exit(1)
    while True:                      # top-level crash guard: muxd must never die quietly
        try: asyncio.run(main())
        except KeyboardInterrupt: sys.exit(0)
        except Exception:
            log("CRASH:\n" + traceback.format_exc()); time.sleep(3)
