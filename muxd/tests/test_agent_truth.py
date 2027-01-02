"""Process truth: does muxd report whether the agent process is ACTUALLY alive?

The heuristic ladder in `session_agent_status` reads terminal bytes - it can only ever
guess. These tests drive the real thing: a real child process, really killed, and a
deliberately wedged probe. The load-bearing claims are (1) truth tracks the OS, and
(2) truth is never allowed to make a status call slow.
"""
import ctypes
import importlib
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from ctypes import wintypes


muxd = importlib.import_module("muxd")

POLL = 0.2


class TruthSession:
    """The parts of a mux session that `session_payload` actually touches."""

    def __init__(self, child_pid=0, child_start_token="", cmd="codex --resume", alive=True):
        self.name = "truth"
        self.cmd = cmd
        self.cwd = r"Z:\tmp"
        self.created = time.time() - 600
        self.last_out = time.time() - 600
        self.cols = 120
        self.rows = 30
        self.heal = False
        self.local = set()
        self.owner = False
        self.session_id = "truth-1"
        self.aliases = []
        self.identity_pending = False
        self.lifecycle = "active"
        self.child_pid = int(child_pid)
        self.child_start_token = str(child_start_token)
        self._alive = alive

    def alive(self):
        return self._alive

    def tail_text(self, nbytes=None):
        return "working on it\n"


def reset_truth_cache():
    with muxd._AGENT_TRUTH_LOCK:
        muxd._AGENT_TRUTH_CACHE.clear()
        muxd._AGENT_TRUTH_INFLIGHT = 0
        muxd._AGENT_TRUTH_ABANDONED_THREADS[:] = []
        muxd._AGENT_TRUTH_BACKOFF_UNTIL = 0.0


def drain_inflight(timeout=20.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with muxd._AGENT_TRUTH_LOCK:
            if muxd._AGENT_TRUTH_INFLIGHT <= 0:
                return True
        time.sleep(0.05)
    return False


def poll_payload(sess, predicate, timeout):
    """Repeatedly build a session payload until `predicate` holds. Returns the payload."""
    deadline = time.monotonic() + timeout
    payload = muxd.session_payload(sess.name, sess)
    while time.monotonic() < deadline:
        if predicate(payload):
            return payload
        time.sleep(POLL)
        payload = muxd.session_payload(sess.name, sess)
    return payload


class AgentTruthTests(unittest.TestCase):
    def setUp(self):
        reset_truth_cache()
        self.addCleanup(reset_truth_cache)

    # ---- the additive-only contract ------------------------------------------------

    def test_agent_truth_is_an_additive_capability_on_protocol_4(self):
        self.assertEqual(muxd.PROTOCOL, 4, "the relay tests protocol equality; a bump bricks pairing")
        self.assertIn("agentTruth", muxd.CAPS)

    def test_probe_budget_stays_inside_the_declared_discipline(self):
        self.assertGreaterEqual(muxd.AGENT_TRUTH_TTL, 10.0)
        self.assertLessEqual(muxd.AGENT_TRUTH_PROBE_TIMEOUT, 3.0)
        self.assertLessEqual(muxd._AGENT_TRUTH_EXECUTOR._max_workers, 4)

    def test_session_without_a_child_pid_reports_heuristic(self):
        payload = muxd.session_payload("truth", TruthSession(child_pid=0))
        self.assertEqual(payload["agentStateSource"], "heuristic")
        self.assertEqual(payload["agentTruth"]["procAlive"], False)
        self.assertEqual(payload["agentTruth"]["agentPid"], 0)
        self.assertEqual(payload["agentTruth"]["checkedUtc"], "")
        self.assertIn("agentState", payload)

    # ---- a real process, really alive, really killed --------------------------------

    def test_live_child_reads_as_process_truth_and_flips_false_when_killed(self):
        child = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(60)"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        self.addCleanup(lambda: child.poll() is None and child.kill())
        sess = TruthSession(child_pid=child.pid,
                            child_start_token=muxd._process_start_token(child.pid))
        self.assertTrue(sess.child_start_token, "could not fence the child pid by creation time")

        payload = poll_payload(sess, lambda p: p["agentStateSource"] == "process", timeout=20)
        self.assertEqual(payload["agentStateSource"], "process",
                         f"probe never landed: {payload.get('agentTruth')}")
        truth = payload["agentTruth"]
        self.assertTrue(truth["procAlive"], truth)
        self.assertTrue(truth["checkedUtc"].endswith("Z"), truth)
        self.assertIn("python", truth["exe"].lower(), truth)
        # With no descendants, the deepest non-conhost process is the root itself. A consumer that wants
        # "an agent UNDER this shell" compares agentPid with the session's own childPid and finds them
        # equal here, which is the bare-process case, not proof of a nested agent.
        self.assertEqual(truth["agentPid"], child.pid, truth)
        self.assertIsInstance(truth["cpuActiveRecent"], bool)
        # Truth is additive - the heuristic ladder still answers.
        self.assertIn(payload["agentState"], ("working", "attention", "stopped", "neutral", "dormant"))

        child.kill()
        child.wait(timeout=10)
        killed_at = time.monotonic()
        payload = poll_payload(sess, lambda p: p["agentTruth"]["procAlive"] is False,
                               timeout=muxd.AGENT_TRUTH_TTL + 15)
        self.assertFalse(payload["agentTruth"]["procAlive"],
                         "process truth still claims a killed process is alive")
        self.assertLessEqual(time.monotonic() - killed_at, muxd.AGENT_TRUTH_TTL + 15)
        self.assertTrue(drain_inflight())

    def test_agent_pid_names_a_descendant_below_the_shell(self):
        # The case a teed tab is stuck in: the tab's child is a plain shell and the agent was typed in
        # afterwards, so the agent is a DESCENDANT of the reported pid, not the pid itself. Process truth
        # must name that descendant, or a consumer cannot tell "agent running" from "prompt sitting".
        pidfile = os.path.join(tempfile.mkdtemp(), "grandchild.pid")
        code = (
            "import subprocess,sys,time;"
            "c=subprocess.Popen([sys.executable,'-c','import time;time.sleep(60)']);"
            "open(sys.argv[1],'w').write(str(c.pid));"
            "time.sleep(60)"
        )
        child = subprocess.Popen(
            [sys.executable, "-c", code, pidfile],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        self.addCleanup(lambda: subprocess.run(
            ["taskkill", "/PID", str(child.pid), "/T", "/F"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False))
        grandchild_pid = 0
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            try:
                if os.path.getsize(pidfile):
                    with open(pidfile) as handle:
                        grandchild_pid = int(handle.read().strip() or 0)
                    if grandchild_pid:
                        break
            except OSError:
                pass
            time.sleep(0.05)
        self.assertGreater(grandchild_pid, 0, "the launcher never reported its child pid")

        sess = TruthSession(child_pid=child.pid,
                            child_start_token=muxd._process_start_token(child.pid))
        self.assertTrue(sess.child_start_token, "could not fence the child pid by creation time")
        payload = poll_payload(sess, lambda p: p["agentStateSource"] == "process", timeout=20)
        truth = payload["agentTruth"]
        self.assertEqual(payload["agentStateSource"], "process", truth)
        self.assertTrue(truth["procAlive"], truth)
        self.assertEqual(truth["agentPid"], grandchild_pid,
                         "truth must name the descendant agent, not the shell that launched it")
        self.assertNotEqual(truth["agentPid"], child.pid)
        self.assertTrue(drain_inflight())

    def test_results_are_cached_so_repeated_payloads_do_not_reprobe(self):
        calls = []
        real = muxd._agent_truth_probe

        def counting_probe(pid, start_token, previous=None):
            calls.append(pid)
            return {"procAlive": True, "cpuActiveRecent": False, "exe": "agent.exe",
                    "checkedUtc": "2026-07-23T00:00:00Z"}, 1, int(pid)

        muxd._agent_truth_probe = counting_probe
        self.addCleanup(lambda: setattr(muxd, "_agent_truth_probe", real))
        sess = TruthSession(child_pid=os.getpid(), child_start_token="")
        payload = poll_payload(sess, lambda p: p["agentStateSource"] == "process", timeout=10)
        self.assertEqual(payload["agentStateSource"], "process")
        for _ in range(25):
            muxd.session_payload(sess.name, sess)
        self.assertTrue(drain_inflight())
        self.assertEqual(len(calls), 1, f"cache did not hold for {muxd.AGENT_TRUTH_TTL}s: {calls}")

    # ---- fault injection: a probe that never returns ---------------------------------

    def test_hung_probe_leaves_status_responsive_and_degrades_to_heuristic(self):
        released = threading.Event()
        entered = threading.Event()
        real = muxd._agent_truth_probe

        def hung_probe(pid, start_token, previous=None):
            entered.set()
            released.wait(60)          # wedged: the OS never answers
            return dict(muxd.AGENT_TRUTH_UNKNOWN), 0, 0

        muxd._agent_truth_probe = hung_probe
        self.addCleanup(drain_inflight)
        self.addCleanup(released.set)
        self.addCleanup(lambda: setattr(muxd, "_agent_truth_probe", real))

        sess = TruthSession(child_pid=os.getpid(), child_start_token="")
        started = time.monotonic()
        payload = muxd.session_payload(sess.name, sess)
        first = time.monotonic() - started
        self.assertTrue(entered.wait(5), "the probe was never scheduled onto the executor")

        # The probe is now wedged in a worker thread. Every further status call must be
        # instant, and must say so honestly.
        started = time.monotonic()
        for _ in range(50):
            payload = muxd.session_payload(sess.name, sess)
        elapsed = time.monotonic() - started

        self.assertLess(first, 1.0, f"the first status call blocked on a probe ({first:.3f}s)")
        self.assertLess(elapsed, 1.0, f"status calls blocked behind a wedged probe ({elapsed:.3f}s)")
        self.assertEqual(payload["agentStateSource"], "heuristic")
        self.assertEqual(payload["agentTruth"], dict(muxd.AGENT_TRUTH_UNKNOWN))
        # The heuristic answer is untouched and still usable.
        self.assertTrue(payload["agentLabel"])
        with muxd._AGENT_TRUTH_LOCK:
            self.assertLessEqual(muxd._AGENT_TRUTH_INFLIGHT, muxd.AGENT_TRUTH_MAX_INFLIGHT)


    # ---- timeout enforcement: capacity recovery without manual release ----------

    def test_hung_probe_recovers_capacity_after_timeout(self):
        """Two hung probes must not permanently exhaust the executor.

        After AGENT_TRUTH_PROBE_TIMEOUT the inflight count must recover on its
        own -- no manual event release -- so a fresh session can still be probed.
        This is the contract the adversarial review called out: a genuinely hung
        syscall must not starve every other session forever.
        """
        released = threading.Event()
        entered1 = threading.Event()
        entered2 = threading.Event()
        real = muxd._agent_truth_probe

        def hung_probe(pid, start_token, previous=None):
            if not entered1.is_set():
                entered1.set()
            elif not entered2.is_set():
                entered2.set()
            released.wait(60)          # wedged; never returns until cleanup
            return dict(muxd.AGENT_TRUTH_UNKNOWN), 0, 0

        muxd._agent_truth_probe = hung_probe
        self.addCleanup(drain_inflight)
        self.addCleanup(released.set)
        self.addCleanup(lambda: setattr(muxd, "_agent_truth_probe", real))

        # Session 1 -- trigger first hung probe
        sess1 = TruthSession(child_pid=os.getpid(), child_start_token="tok1")
        muxd.session_payload(sess1.name, sess1)
        self.assertTrue(entered1.wait(5), "first probe was never scheduled")

        # Session 2 (different cache key) -- trigger second hung probe
        sess2 = TruthSession(child_pid=os.getpid() + 1, child_start_token="tok2")
        muxd.session_payload(sess2.name, sess2)
        self.assertTrue(entered2.wait(5), "second probe was never scheduled")

        # Both executor workers are now wedged.  A third unique session
        # can not even be scheduled until inflight drops below the cap.
        with muxd._AGENT_TRUTH_LOCK:
            self.assertEqual(muxd._AGENT_TRUTH_INFLIGHT, 2,
                             "expected both inflight slots consumed")

        # Wait for the probe timeout + a small buffer.  The timeout is
        # enforced by _agent_truth_refresh's daemon-thread .join, so
        # inflight MUST recover here without anyone calling released.set().
        time.sleep(muxd.AGENT_TRUTH_PROBE_TIMEOUT + 1.0)

        with muxd._AGENT_TRUTH_LOCK:
            self.assertEqual(muxd._AGENT_TRUTH_INFLIGHT, 0,
                             "inflight count did not recover after probe timeout -- "
                             "the timeout is not enforced or the counter is stuck")

        # Now restore the real probe and verify a fresh session works. The timeouts also arm the
        # re-probe backoff (a probe that wedges must not respawn one thread per status read); this
        # test is about capacity recovery, so clear that cooldown rather than wait it out.
        muxd._agent_truth_probe = real
        with muxd._AGENT_TRUTH_LOCK:
            muxd._AGENT_TRUTH_BACKOFF_UNTIL = 0.0
        sess3 = TruthSession(child_pid=os.getpid(), child_start_token="tok3")
        payload3 = poll_payload(
            sess3, lambda p: p["agentStateSource"] == "process", timeout=20)
        self.assertEqual(payload3["agentStateSource"], "process",
                         "a fresh session could not be probed after timeout recovery")
        self.assertTrue(drain_inflight())

    def test_a_timed_out_probe_backs_off_and_caps_wedged_threads(self):
        """A stuck probe must not respawn a thread on every status read.

        Live 2026-01-02: Process32NextW wedged probes accumulated (8-10 abandoned, each holding a
        Toolhelp snapshot handle) and the event loop stalled for 30-142s. The timeout enforced by
        the daemon-thread join freed the executor slot, but the still-stale cache entry let the
        next status read spawn a fresh thread at once. The backoff and the live-thread ceiling stop
        that without turning agent truth off for good: once the wedged threads drain (or the
        cooldown expires) a later session is probed again.
        """
        released = threading.Event()
        entered = threading.Event()
        real = muxd._agent_truth_probe

        def hung_probe(pid, start_token, previous=None):
            entered.set()
            released.wait(60)
            return dict(muxd.AGENT_TRUTH_UNKNOWN), 0, 0

        muxd._agent_truth_probe = hung_probe
        self.addCleanup(drain_inflight)
        self.addCleanup(released.set)
        self.addCleanup(lambda: setattr(muxd, "_agent_truth_probe", real))

        sess = TruthSession(child_pid=os.getpid(), child_start_token="")
        muxd.session_payload(sess.name, sess)
        self.assertTrue(entered.wait(5), "the probe was never scheduled")
        # Let the join time out so the thread is abandoned and the backoff armed.
        time.sleep(muxd.AGENT_TRUTH_PROBE_TIMEOUT + 0.6)
        with muxd._AGENT_TRUTH_LOCK:
            self.assertGreater(muxd._AGENT_TRUTH_BACKOFF_UNTIL, time.monotonic(),
                               "a timed-out probe must arm the re-probe backoff")
            self.assertGreaterEqual(
                len([t for t in muxd._AGENT_TRUTH_ABANDONED_THREADS if t.is_alive()]), 1,
                "the abandoned probe thread is tracked while it is still alive")
        # While the backoff holds, repeated status reads must not schedule another probe.
        for _ in range(25):
            payload = muxd.session_payload(sess.name, sess)
        self.assertEqual(payload["agentStateSource"], "heuristic")
        self.assertEqual(muxd._AGENT_TRUTH_INFLIGHT, 0, "no new probe was scheduled during the backoff")

        # The live-wedged ceiling holds after the cooldown too: with a full set of alive abandoned
        # threads, a fresh session is not scheduled even with the backoff cleared.
        class _Alive:
            def is_alive(self):
                return True
        with muxd._AGENT_TRUTH_LOCK:
            muxd._AGENT_TRUTH_BACKOFF_UNTIL = 0.0
            muxd._AGENT_TRUTH_ABANDONED_THREADS[:] = [
                _Alive() for _ in range(muxd._AGENT_TRUTH_MAX_ABANDONED)
            ]
        called = []
        muxd._agent_truth_probe = lambda pid, tok, previous=None: (
            called.append(pid) or (dict(muxd.AGENT_TRUTH_UNKNOWN), 0, 0))
        fresh = TruthSession(child_pid=os.getpid() + 1, child_start_token="tok-cap")
        payload = muxd.session_payload(fresh.name, fresh)
        self.assertEqual(payload["agentStateSource"], "heuristic")
        self.assertEqual(called, [], "a full ceiling of wedged probe threads blocks new probes")

        # When those threads are no longer alive (they drained), probing resumes.
        class _Dead:
            def is_alive(self):
                return False
        with muxd._AGENT_TRUTH_LOCK:
            muxd._AGENT_TRUTH_ABANDONED_THREADS[:] = [_Dead()]
        muxd.session_payload(fresh.name, fresh)
        self.assertTrue(drain_inflight())
        self.assertEqual(called, [os.getpid() + 1], "probing resumes once the wedged threads drain")


class SnapshotIsTakenOncePerTickTests(unittest.TestCase):
    """The snapshot must cost ONE call per status read, not one per SESSION in it.

    This is the per-session latency, and it is the difference between a responsive terminal and a
    multi-second one. `sess_list()` -> `session_payload()` -> `session_agent_truth()` reaches
    `_process_rows()` once for every session, and one snapshot over ~570 processes costs 17.2 ms p50
    on this box. Measured live: `ls`/`create`/`kill` ran 1.2-1.7 s p50 with a 43-48 s tail, while the
    identical call with ZERO sessions returned in 4.6 ms -- the per-session term is the whole delay.

    It reaches further than the read: the relay confirms a create by polling `ls` every 100 ms
    (relay/server.js waitForHostState), so a per-session cost inside `ls` is a per-session cost
    inside create.

    These tests drive the REAL function and count real snapshots through the fake kernel32, so a
    future edit that removes the cache fails here rather than silently restoring the delay.
    """

    def setUp(self):
        self._saved = (
            muxd.PROCESS_ROWS_TTL, dict(muxd._process_rows_cache),
            muxd._process_rows_fetching, muxd._process_rows_failure_until,
            muxd.PROCESS_SNAPSHOT_ERROR_BACKOFF_S, muxd.PROCESS_SNAPSHOT_TIMEOUT_BACKOFF_S,
            muxd.PROCESS_SNAPSHOT_WEDGE_BACKOFF_S, muxd._fetch_process_rows,
        )
        muxd._process_rows_cache["at"] = 0.0
        muxd._process_rows_cache["rows"] = None
        muxd._process_rows_fetching = False
        muxd._process_rows_failure_until = 0.0
        muxd.PROCESS_SNAPSHOT_ERROR_BACKOFF_S = 0.0
        muxd.PROCESS_SNAPSHOT_TIMEOUT_BACKOFF_S = 0.0
        muxd.PROCESS_SNAPSHOT_WEDGE_BACKOFF_S = 0.0

        def restore():
            (muxd.PROCESS_ROWS_TTL, saved_cache, muxd._process_rows_fetching,
             muxd._process_rows_failure_until, muxd.PROCESS_SNAPSHOT_ERROR_BACKOFF_S,
             muxd.PROCESS_SNAPSHOT_TIMEOUT_BACKOFF_S, muxd.PROCESS_SNAPSHOT_WEDGE_BACKOFF_S,
             muxd._fetch_process_rows) = self._saved
            muxd._process_rows_cache.update(saved_cache)
        self.addCleanup(restore)

    def _count_fetches(self, rows=None, error=None):
        calls = []
        rows = rows if rows is not None else [(101, 1, "fake.exe"), (102, 1, "fake.exe")]
        def fetch():
            calls.append(1)
            if error is not None:
                raise error
            return rows
        muxd._fetch_process_rows = fetch
        return calls

    def test_many_calls_inside_one_tick_take_exactly_one_snapshot(self):
        """N per-session calls in one `sess_list()` must cost 1 snapshot, not N."""
        calls = self._count_fetches()
        for _ in range(20):
            rows = muxd._process_rows()
            self.assertEqual([r[0] for r in rows], [101, 102])
        self.assertEqual(len(calls), 1,
                         f"20 calls took {len(calls)} snapshots; the per-session cost is back")

    def test_the_cache_expires_so_the_process_table_is_never_frozen(self):
        """A TTL that never expires would report a stale process table forever.

        The rows must be re-read once the window passes -- a session that died is only noticed by
        taking a new snapshot.
        """
        calls = self._count_fetches()
        muxd.PROCESS_ROWS_TTL = 0.05
        muxd._process_rows()
        self.assertEqual(len(calls), 1)
        time.sleep(0.08)                       # past the window
        muxd._process_rows()
        self.assertEqual(len(calls), 2, "the cache never expired; the process table would freeze")

    def test_ttl_zero_restores_one_snapshot_per_call(self):
        """The kill switch must reproduce the pre-change behaviour exactly.

        If this passes with a cache still in place, the knob does not do what it says and an
        operator diagnosing a suspect cache has no way to turn it off.
        """
        calls = self._count_fetches()
        muxd.PROCESS_ROWS_TTL = 0.0
        for _ in range(5):
            muxd._process_rows()
        self.assertEqual(len(calls), 5, "PROCESS_ROWS_TTL=0 must take a snapshot every call")

    def test_a_failed_helper_degrades_to_none_and_caches_nothing(self):
        """A failed helper must never look like a valid empty process table."""
        calls = self._count_fetches(error=muxd._ProcessSnapshotError("boom"))
        self.assertIsNone(muxd._process_rows())
        self.assertEqual(len(calls), 1)
        self.assertIsNone(muxd._process_rows_cache["rows"],
                          "a failed helper left rows cached; the fault would be masked")

    def test_bad_helper_rows_are_rejected(self):
        for bad in ([], {}, None, [[True, 1, "x"]], [[1, -1, "x"]], [[1, 2, 3]], [[1, 2]]):
            with self.subTest(bad=bad):
                with self.assertRaises(muxd._ProcessSnapshotError):
                    muxd._validate_process_rows(bad)
        self.assertEqual(muxd._validate_process_rows([[1, 0, "x.exe"]]), [(1, 0, "x.exe")])


class MutationIsAnnouncedImmediatelyTests(unittest.TestCase):
    """A create or a kill must push the new session list at once, not on the next 5 s pump.

    `pump_status` refreshes the relay's `hostSessions` on a fixed 5 s cadence and is the ONLY thing
    that does. The relay's create and erase paths confirm against that map, so without an immediate
    push a mutation that had ALREADY happened stayed invisible for whatever was left of the timer:

      * erase - the relay's delete handler sends the kill and then polls `waitForHostState(...6000)`
        for the session to disappear. muxd removed it synchronously, then announced it up to 5 s
        later, which is the "erasing a terminal takes a handful of seconds" report.
      * create - the relay queues the start over the app-command bridge and then polls
        `waitForHostState(..., 15000)` for the session to APPEAR, again against its own map.

    Both handlers now push the list on the same websocket before returning, so the confirmation is
    immediate. Structural, because the timing is the whole point: driving a real relay link would
    test the transport, not the cadence this guards. The claim being pinned is the ORDER of the
    pushes inside each handler -- the list must be sent after the result frame, in the same branch.
    """

    @classmethod
    def setUpClass(cls):
        import pathlib
        cls.src = (pathlib.Path(__file__).resolve().parent.parent
                   / "muxd.py").read_text(encoding="utf-8")

    def _handler_span(self, start_marker, end_marker):
        start = self.src.index(start_marker)
        end = self.src.index(end_marker, start)
        return self.src[start:end]

    def test_the_kill_handler_announces_the_list_before_it_returns(self):
        span = self._handler_span('elif t == "kill":', "finally:\n                        for tk in tasks")
        killed = span.index('"t": "killed"')
        push = span.find('{"t": "sessions", "list": sess_list()}', killed)
        self.assertGreater(push, killed,
                           "the kill handler does not push the new list after reporting the kill; "
                           "the relay would wait out pump_status (up to 5 s) to see the removal")

    def test_the_create_handler_announces_the_list_on_success(self):
        span = self._handler_span('if t == "create":', 'elif t == "heal"')
        ok_branch = span.index('"t": "createResult"')
        push = span.find('{"t": "sessions", "list": sess_list()}', ok_branch)
        self.assertGreater(push, ok_branch,
                           "the create handler does not push the new list after a successful "
                           "create; the relay's waitForHostState would not see the session appear "
                           "until the next pump_status tick")

    def test_the_create_push_is_on_the_success_branch_only(self):
        """A refused create has no new list to announce, and must not pretend otherwise.

        Pushing on the refusal path would tell the relay a session exists that muxd just declined to
        create -- the relay's confirmation poll reads that list as authority.
        """
        span = self._handler_span('if t == "create":', 'elif t == "heal"')
        refusal = span.index('"ok": False')
        success = span.index('"ok": True')
        push = span.find('{"t": "sessions", "list": sess_list()}', refusal)
        self.assertGreater(push, success,
                           "the list push sits in the refusal branch; a refused create must not "
                           "announce a session list")


def _win_process_is_dead(pid):
    if os.name != "nt":
        return True
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    open_process = kernel32.OpenProcess
    open_process.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    open_process.restype = wintypes.HANDLE
    get_exit = kernel32.GetExitCodeProcess
    get_exit.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    get_exit.restype = wintypes.BOOL
    close_handle = kernel32.CloseHandle
    close_handle.argtypes = [wintypes.HANDLE]
    close_handle.restype = wintypes.BOOL
    handle = open_process(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return True
    try:
        code = wintypes.DWORD()
        if not get_exit(handle, ctypes.byref(code)):
            return False
        return int(code.value) != 259  # STILL_ACTIVE
    finally:
        close_handle(handle)


def _win_handle_count():
    if os.name != "nt":
        return 0
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    get_count = kernel32.GetProcessHandleCount
    get_count.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    get_count.restype = wintypes.BOOL
    count = wintypes.DWORD()
    if not get_count(kernel32.GetCurrentProcess(), ctypes.byref(count)):
        return -1
    return int(count.value)


class SnapshotHelperLifecycleTests(unittest.TestCase):
    """HAR-79: the snapshot lives in a killable helper, not a Toolhelp handle inside muxd."""

    def setUp(self):
        with muxd._PROCESS_SNAPSHOT_WEDGED_LOCK:
            saved_wedged = list(muxd._PROCESS_SNAPSHOT_WEDGED_HELPERS)
            muxd._PROCESS_SNAPSHOT_WEDGED_HELPERS[:] = []
        self._saved = (
            muxd.PROCESS_ROWS_TTL, dict(muxd._process_rows_cache),
            muxd._process_rows_fetching, muxd._process_rows_failure_until,
            muxd._process_rows_fetch_gen, muxd._process_rows_cache_gen,
            muxd.PROCESS_SNAPSHOT_HELPER_PATH, muxd.PROCESS_SNAPSHOT_HELPER_TIMEOUT,
            muxd.PROCESS_SNAPSHOT_ERROR_BACKOFF_S, muxd.PROCESS_SNAPSHOT_TIMEOUT_BACKOFF_S,
            muxd.PROCESS_SNAPSHOT_WEDGE_BACKOFF_S, muxd.PROCESS_SNAPSHOT_OUTPUT_MAX_BYTES,
            muxd._fetch_process_rows, saved_wedged,
        )
        muxd._process_rows_cache["at"] = 0.0
        muxd._process_rows_cache["rows"] = None
        muxd._process_rows_fetching = False
        muxd._process_rows_failure_until = 0.0
        muxd._process_rows_fetch_gen = 0
        muxd._process_rows_cache_gen = -1
        muxd.PROCESS_SNAPSHOT_ERROR_BACKOFF_S = 0.0
        muxd.PROCESS_SNAPSHOT_TIMEOUT_BACKOFF_S = 0.0
        muxd.PROCESS_SNAPSHOT_WEDGE_BACKOFF_S = 0.0
        self.tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmpdir.cleanup)

        def restore():
            (muxd.PROCESS_ROWS_TTL, saved_cache, muxd._process_rows_fetching,
             muxd._process_rows_failure_until, muxd._process_rows_fetch_gen,
             muxd._process_rows_cache_gen, muxd.PROCESS_SNAPSHOT_HELPER_PATH,
             muxd.PROCESS_SNAPSHOT_HELPER_TIMEOUT, muxd.PROCESS_SNAPSHOT_ERROR_BACKOFF_S,
             muxd.PROCESS_SNAPSHOT_TIMEOUT_BACKOFF_S, muxd.PROCESS_SNAPSHOT_WEDGE_BACKOFF_S,
             muxd.PROCESS_SNAPSHOT_OUTPUT_MAX_BYTES, muxd._fetch_process_rows,
             saved_wedged) = self._saved
            muxd._process_rows_cache.update(saved_cache)
            with muxd._PROCESS_SNAPSHOT_WEDGED_LOCK:
                muxd._PROCESS_SNAPSHOT_WEDGED_HELPERS[:] = saved_wedged
        self.addCleanup(restore)

    def _write_helper(self, name, body):
        path = os.path.join(self.tmpdir.name, name)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(body)
        return path

    def _reset_rows_state(self):
        with muxd._process_rows_cond:
            muxd._process_rows_cache["at"] = 0.0
            muxd._process_rows_cache["rows"] = None
            muxd._process_rows_fetching = False
            muxd._process_rows_failure_until = 0.0

    def _count_fetches(self, rows=None, error=None):
        calls = []
        rows = rows if rows is not None else [(101, 1, "fake.exe")]
        def fetch():
            calls.append(1)
            if error is not None:
                raise error
            return rows
        muxd._fetch_process_rows = fetch
        return calls

    def test_corrupt_or_empty_helper_output_degrades_to_none_without_caching(self):
        cases = [
            ("empty-output", b""),
            ("malformed-json", b"{not json"),
            ("non-list-json", b'{"x":1}'),
            ("bool-pid", b'[[true,1,"x"]]'),
            ("empty-list", b"[]"),
        ]
        for label, payload in cases:
            with self.subTest(case=label):
                self._reset_rows_state()
                script = (
                    "import sys\n"
                    f"sys.stdout.buffer.write({payload!r})\n"
                )
                muxd.PROCESS_SNAPSHOT_HELPER_PATH = self._write_helper(label + ".py", script)
                self.assertIsNone(muxd._process_rows(), label)
                self.assertIsNone(muxd._process_rows_cache["rows"],
                                  f"{label} left rows cached")
        # Oversized output is rejected against the byte cap before JSON parsing.
        self._reset_rows_state()
        muxd.PROCESS_SNAPSHOT_OUTPUT_MAX_BYTES = 32
        big = b'[[1,2,"' + b"A" * 100 + b'"]]'
        script = "import sys\n" f"sys.stdout.buffer.write({big!r})\n"
        muxd.PROCESS_SNAPSHOT_HELPER_PATH = self._write_helper("oversized.py", script)
        self.assertIsNone(muxd._process_rows())
        self.assertIsNone(muxd._process_rows_cache["rows"])

    def test_helper_hang_is_killed_without_thread_or_handle_growth(self):
        pidfile = os.path.join(self.tmpdir.name, "hang.pid")
        body = (
            "import os, sys, time\n"
            f"open({pidfile!r}, 'w').write(str(os.getpid()))\n"
            "sys.stdout.flush()\n"
            "time.sleep(30)\n"
        )
        muxd.PROCESS_SNAPSHOT_HELPER_PATH = self._write_helper("hang_helper.py", body)
        muxd.PROCESS_SNAPSHOT_HELPER_TIMEOUT = 0.3
        threads_before = threading.active_count()
        handles_before = _win_handle_count()
        for iteration in range(5):
            self._reset_rows_state()
            started = time.monotonic()
            rows = muxd._process_rows()
            elapsed = time.monotonic() - started
            self.assertIsNone(rows, f"iteration {iteration}: hanging helper returned rows")
            self.assertLess(elapsed, muxd.PROCESS_SNAPSHOT_HELPER_TIMEOUT + 0.9,
                            f"iteration {iteration}: hang exceeded bounded kill window")
            self.assertTrue(os.path.exists(pidfile), "helper did not start/write its pid")
            with open(pidfile, "r", encoding="utf-8") as fh:
                pid = int(fh.read().strip())
            deadline = time.monotonic() + 1.0
            while not _win_process_is_dead(pid) and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(_win_process_is_dead(pid), f"helper pid {pid} survived kill")
        time.sleep(0.05)
        self.assertEqual(threading.active_count(), threads_before,
                         "serializing/waiting on the helper leaked muxd threads")
        if os.name == "nt" and handles_before >= 0:
            handles_after = _win_handle_count()
            self.assertLessEqual(handles_after - handles_before, 1,
                                 f"helper timeout leaked muxd handles: {handles_before}->{handles_after}")

    def test_unkillable_helper_is_bounded_and_arms_wedge_backoff(self):
        class FakePopen:
            instances = []
            def __init__(self, cmd, **kwargs):
                self.cmd = cmd
                self.kwargs = kwargs
                self.pid = 424242
                self.kills = 0
                self.waits = []
                FakePopen.instances.append(self)
            def wait(self, timeout=None):
                self.waits.append(timeout)
                raise subprocess.TimeoutExpired(self.cmd, timeout)
            def kill(self):
                self.kills += 1
            def poll(self):
                return None
        real_popen = subprocess.Popen
        subprocess.Popen = FakePopen
        self.addCleanup(lambda: setattr(subprocess, "Popen", real_popen))
        muxd.PROCESS_SNAPSHOT_WEDGE_BACKOFF_S = 5.0
        self._reset_rows_state()
        started = time.monotonic()
        self.assertIsNone(muxd._process_rows())
        elapsed = time.monotonic() - started
        self.assertLess(elapsed, 1.0, "unkillable helper path blocked muxd")
        self.assertEqual(len(FakePopen.instances), 1)
        self.assertEqual(FakePopen.instances[0].kills, 1)
        self.assertGreaterEqual(len(FakePopen.instances[0].waits), 2)
        self.assertGreater(muxd._process_rows_failure_until, time.monotonic())
        self.assertIsNone(muxd._process_rows())
        self.assertEqual(len(FakePopen.instances), 1,
                         "wedge backoff did not stop repeated helper spawns")

    def test_unkillable_helper_is_retained_and_blocks_new_helpers_until_exit(self):
        class FakePopen:
            instances = []
            alive = True
            succeed = False
            def __init__(self, cmd, **kwargs):
                self.cmd = cmd
                self.kwargs = kwargs
                self.stdout = kwargs.get("stdout")
                self.pid = 434343 + len(FakePopen.instances)
                self.kills = 0
                self.closed = 0
                self.waits = []
                FakePopen.instances.append(self)
            def wait(self, timeout=None):
                self.waits.append(timeout)
                if FakePopen.alive:
                    raise subprocess.TimeoutExpired(self.cmd, timeout)
                if FakePopen.succeed:
                    self.stdout.write(b'[[7,1,"ok.exe"]]')
                    self.stdout.flush()
                    return 0
                return 0
            def kill(self):
                self.kills += 1
            def poll(self):
                return None if FakePopen.alive else 0
            def close(self):
                self.closed += 1
        real_popen = subprocess.Popen
        subprocess.Popen = FakePopen
        self.addCleanup(lambda: setattr(subprocess, "Popen", real_popen))
        muxd.PROCESS_SNAPSHOT_WEDGE_BACKOFF_S = 5.0
        self._reset_rows_state()
        self.assertIsNone(muxd._process_rows())
        first = FakePopen.instances[0]
        self.assertEqual(len(FakePopen.instances), 1)
        self.assertEqual(len(muxd._PROCESS_SNAPSHOT_WEDGED_HELPERS), 1,
                         "unkillable helper was dropped instead of retained for polling")
        # Repeated cooldown expiry while the helper is still alive must refuse new spawns.
        for _ in range(3):
            self._reset_rows_state()
            self.assertIsNone(muxd._process_rows())
            self.assertEqual(len(FakePopen.instances), 1,
                             "a new helper was spawned while the wedged helper was alive")
        self.assertEqual(len(muxd._PROCESS_SNAPSHOT_WEDGED_HELPERS), 1)
        # Once the retained handle reports exit, its handle is released and a new helper starts.
        FakePopen.alive = False
        FakePopen.succeed = True
        self._reset_rows_state()
        self.assertEqual(muxd._process_rows(), [(7, 1, "ok.exe")])
        self.assertEqual(len(FakePopen.instances), 2)
        self.assertEqual(first.closed, 1)
        self.assertEqual(muxd._PROCESS_SNAPSHOT_WEDGED_HELPERS, [])

    def test_timeout_backoff_blocks_spawn_storm_then_expiry_resumes(self):
        calls = self._count_fetches(error=muxd._ProcessSnapshotTimeout("slow"))
        muxd.PROCESS_SNAPSHOT_TIMEOUT_BACKOFF_S = 5.0
        self._reset_rows_state()
        self.assertIsNone(muxd._process_rows())
        self.assertEqual(len(calls), 1)
        self.assertGreater(muxd._process_rows_failure_until, time.monotonic())
        self.assertIsNone(muxd._process_rows())
        self.assertEqual(len(calls), 1, "backoff did not suppress a second helper spawn")
        with muxd._process_rows_cond:
            muxd._process_rows_failure_until = 0.0
        muxd._fetch_process_rows = lambda: calls.append(1) or [(7, 1, "fake.exe")]
        self.assertEqual(muxd._process_rows(), [(7, 1, "fake.exe")])
        self.assertEqual(len(calls), 2)

    def test_single_flight_coalesces_callers_and_honors_bounded_wait(self):
        started = threading.Event()
        release = threading.Event()
        self.addCleanup(release.set)
        calls = []
        rows = [(100, 1, "fake.exe"), (101, 100, "cmd.exe")]
        def fetch():
            calls.append(1)
            started.set()
            release.wait(5)
            return rows
        muxd._fetch_process_rows = fetch
        muxd.PROCESS_ROWS_TTL = 1.0
        self._reset_rows_state()
        owner_result = {}
        def owner():
            owner_result["rows"] = muxd._process_rows()
        t_owner = threading.Thread(target=owner)
        t_owner.start()
        self.assertTrue(started.wait(2), "owner fetch did not start")
        self.assertIsNone(muxd._process_rows(wait_timeout=0.0),
                          "non-waiting caller should return None while a fetch is in flight")
        self.assertEqual(len(calls), 1)
        waiter_result = {}
        def waiter():
            waiter_result["rows"] = muxd._process_rows(wait_timeout=1.0)
        t_waiter = threading.Thread(target=waiter)
        t_waiter.start()
        time.sleep(0.05)
        release.set()
        t_owner.join(3)
        t_waiter.join(3)
        self.assertFalse(t_owner.is_alive())
        self.assertFalse(t_waiter.is_alive())
        self.assertEqual(owner_result.get("rows"), rows)
        self.assertEqual(waiter_result.get("rows"), rows,
                         "bounded waiter did not share the in-flight result")
        self.assertEqual(len(calls), 1, "single-flight allowed more than one helper spawn")

    def test_direct_child_pids_waits_for_in_flight_fetch_instead_of_spurious_oserror(self):
        started = threading.Event()
        release = threading.Event()
        self.addCleanup(release.set)
        calls = []
        rows = [(200, 1, "fake.exe"), (201, 200, "cmd.exe"), (202, 200, "other.exe")]
        def fetch():
            calls.append(1)
            started.set()
            release.wait(5)
            return rows
        muxd._fetch_process_rows = fetch
        muxd.PROCESS_ROWS_TTL = 1.0
        self._reset_rows_state()
        t_owner = threading.Thread(target=lambda: muxd._process_rows())
        t_owner.start()
        self.assertTrue(started.wait(2))
        # Release slower than the old 0.25 s waiter budget: an in-flight helper that is merely
        # slow must not fail a ConPTY/process-tree spawn with a spurious "snapshot unavailable".
        timer = threading.Timer(0.4, release.set)
        timer.start()
        self.addCleanup(timer.cancel)
        self.assertEqual(muxd._direct_child_pids(200, "cmd.exe"), {201})
        t_owner.join(3)
        self.assertEqual(len(calls), 2,
                         "direct-child freshness must discard the pre-call in-flight capture "
                         "and request a newer snapshot")

    def test_fresh_caller_rejects_in_flight_snapshot_captured_before_it_started(self):
        started = threading.Event()
        release = threading.Event()
        self.addCleanup(release.set)
        calls = []
        rows_old = [(201, 200, "conhost.exe")]
        rows_new = [(204, 200, "conhost.exe")]

        def fetch():
            calls.append(1)
            if len(calls) == 1:
                started.set()
                release.wait(5)
                return rows_old
            return rows_new

        muxd._fetch_process_rows = fetch
        muxd.PROCESS_ROWS_TTL = 1.0
        self._reset_rows_state()
        owner_result = {}
        def owner():
            owner_result["rows"] = muxd._process_rows()
        t_owner = threading.Thread(target=owner)
        t_owner.start()
        self.assertTrue(started.wait(2), "old capture did not start")
        caller_result = {}
        def caller():
            caller_result["pids"] = muxd._conpty_host_pids(200)
        t_caller = threading.Thread(target=caller)
        t_caller.start()
        time.sleep(0.1)
        release.set()
        t_owner.join(3)
        t_caller.join(3)
        self.assertFalse(t_owner.is_alive())
        self.assertFalse(t_caller.is_alive())
        self.assertEqual(owner_result.get("rows"), rows_old)
        self.assertEqual(caller_result.get("pids"), {204},
                         "fresh caller accepted a snapshot captured before it started")
        self.assertEqual(len(calls), 2,
                         "fresh caller did not obtain a snapshot captured after it started")

    def test_process_tree_helpers_ignore_stale_snapshot_cache(self):
        old_rows = [(201, 200, "conhost.exe")]
        new_rows = [(204, 200, "conhost.exe")]
        calls = []

        def fetch():
            calls.append(1)
            return new_rows

        muxd._fetch_process_rows = fetch
        muxd.PROCESS_ROWS_TTL = 30.0
        self._reset_rows_state()
        muxd._process_rows_store(old_rows)
        self.assertEqual(muxd._conpty_host_pids(200), {204})
        self.assertEqual(muxd._direct_child_pids(200, "conhost.exe"), {204})
        self.assertEqual(len(calls), 2, "process-tree helpers reused the stale cached snapshot")

    def test_conpty_host_pids_uses_one_filtered_snapshot_and_raises_on_failure(self):
        rows = [
            (201, 200, "conhost.exe"),
            (202, 200, "notepad.exe"),
            (203, 199, "OpenConsole.exe"),
            (204, 200, "conhost.exe"),
            (205, 200, "winpty-agent.exe"),
        ]
        muxd._fetch_process_rows = lambda: rows
        muxd.PROCESS_ROWS_TTL = 1.0
        self._reset_rows_state()
        self.assertEqual(muxd._conpty_host_pids(200), {201, 204, 205})
        self._reset_rows_state()
        muxd._fetch_process_rows = lambda: (_ for _ in ()).throw(
            muxd._ProcessSnapshotError("snapshot down"))
        with self.assertRaises(OSError):
            muxd._conpty_host_pids(200)

    def test_helper_timeout_clamp_bounds(self):
        self.assertEqual(muxd._clamp_process_snapshot_timeout("99"), 2.0)
        self.assertEqual(muxd._clamp_process_snapshot_timeout("0"), 0.2)
        self.assertEqual(muxd._clamp_process_snapshot_timeout("-5"), 0.2)
        self.assertEqual(muxd._clamp_process_snapshot_timeout("1.5"), 1.5)
        self.assertLess(muxd.PROCESS_SNAPSHOT_HELPER_TIMEOUT, muxd.AGENT_TRUTH_PROBE_TIMEOUT)


class AbandonedProbePressureTests(unittest.TestCase):
    """A timed-out probe is unreapable, so it must at least be COUNTED.

    The counter is the only signal that muxd is drifting toward the stall that blacked out the
    terminals. Silently abandoning 400 probes over one run is how this went unnoticed for days.
    """

    def setUp(self):
        self._saved = (muxd._AGENT_TRUTH_ABANDONED, muxd._AGENT_TRUTH_ABANDONED_WARNED,
                       muxd.AGENT_TRUTH_PROBE_TIMEOUT, muxd._agent_truth_probe)
        muxd.AGENT_TRUTH_PROBE_TIMEOUT = 0.25     # keep the test fast; the guard is the join
        self.logs = []
        real_log = muxd.log
        muxd.log = lambda msg, *a, **k: self.logs.append(str(msg))
        def restore():
            (muxd._AGENT_TRUTH_ABANDONED, muxd._AGENT_TRUTH_ABANDONED_WARNED,
             muxd.AGENT_TRUTH_PROBE_TIMEOUT, muxd._agent_truth_probe) = self._saved
            muxd.log = real_log
        self.addCleanup(restore)
        reset_truth_cache()

    def _abandon_one_probe(self, pid):
        released = threading.Event()
        self.addCleanup(released.set)

        def hung_probe(p, start_token, previous=None):
            released.wait(30)
            return dict(muxd.AGENT_TRUTH_UNKNOWN), 0, 0

        muxd._agent_truth_probe = hung_probe
        muxd._agent_truth_refresh(("k", pid, "tok"), pid, "tok", None)

    def test_a_timed_out_probe_is_counted_and_reported(self):
        before = muxd._AGENT_TRUTH_ABANDONED
        self._abandon_one_probe(os.getpid())
        self.assertEqual(muxd._AGENT_TRUTH_ABANDONED, before + 1,
                         "a timed-out probe was abandoned without being counted")
        self.assertTrue(any("abandoned, not reaped" in m for m in self.logs),
                        f"the abandonment was not reported: {self.logs}")

    def test_the_pressure_warning_fires_once_per_step_not_per_probe(self):
        muxd._AGENT_TRUTH_ABANDONED = muxd._AGENT_TRUTH_ABANDONED_WARN_AT - 1
        muxd._AGENT_TRUTH_ABANDONED_WARNED = 0
        self._abandon_one_probe(os.getpid())
        warnings = [m for m in self.logs if "probe threads are accumulating" in m]
        self.assertEqual(len(warnings), 1, f"expected one warning at the threshold: {self.logs}")
        self.assertIn("MuxdSessionHost", warnings[0])

        self.logs.clear()
        self._abandon_one_probe(os.getpid() + 1)   # one step below WARN_STEP: stay quiet
        self.assertEqual([m for m in self.logs if "probe threads are accumulating" in m], [],
                         "the warning repeated per probe instead of per step")


if __name__ == "__main__":
    unittest.main()
