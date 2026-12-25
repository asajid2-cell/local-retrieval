import importlib
import asyncio
import ast
import collections
import json
import os
import queue
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock


muxd = importlib.import_module("muxd")


class FakeSession:
    def __init__(self, cmd="", alive=True, owner=False, tail="tail", last_out=120.0, created=100.0):
        self.name = "fake"
        self.cmd = cmd
        self.cwd = r"Z:\tmp"
        self.created = created
        self.last_out = last_out
        self.cols = 100
        self.rows = 30
        self.heal = False
        self.local = set()
        self.owner = owner
        self._alive = alive
        self._tail = tail

    def alive(self):
        return self._alive

    def tail_text(self):
        return self._tail


NO_PSUTIL = "psutil unavailable (test)"


def _without_psutil():
    """Take the psutil sweep out of the picture so the powershell/CIM branch is the one under test.

    `_try_agent_cmdlines` prefers the psutil sweep and only falls back to CIM, and psutil IS installed on
    this box -- so a test that patches `subprocess.run` to count CIM queries would observe ZERO calls and
    silently assert nothing. Forcing the fallback keeps those tests measuring the query they name.
    """
    return mock.patch.object(muxd, "_agent_cmdlines_psutil", return_value=(None, NO_PSUTIL))


class MuxdStateTests(unittest.TestCase):
    def test_relay_link_failure_detail_explains_invalid_handshake_response(self):
        detail = muxd.relay_link_failure_detail(
            "ws://lan.example/host",
            type("InvalidMessage", (Exception,), {})(),
        )

        self.assertIn("invalid HTTP response", detail)
        self.assertIn("/host WebSocket route", detail)
        self.assertIn("Upgrade/Connection", detail)

    def test_relay_link_failure_detail_explains_http_status(self):
        error = type("InvalidStatus", (Exception,), {"status_code": 502})()

        detail = muxd.relay_link_failure_detail("wss://public.example/host", error)

        self.assertIn("HTTP 502", detail)
        self.assertIn("relay service", detail)
        self.assertIn("/host token", detail)

    def test_deployment_fence_is_file_backed_and_dynamic(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            fence = os.path.join(temp_dir, "deploying.flag")
            with mock.patch.object(muxd, "DEPLOY_FENCE", fence):
                self.assertFalse(muxd.deployment_fenced())
                with open(fence, "w", encoding="utf-8") as stream:
                    stream.write("verify")
                self.assertTrue(muxd.deployment_fenced())
                os.remove(fence)
                self.assertFalse(muxd.deployment_fenced())

    def test_adopted_tree_termination_uses_pinned_fenced_muxrun_stop(self):
        muxrun = importlib.import_module("muxrun")
        events = []
        token = f"{1234:016x}"

        class FakeChild:
            def __init__(self, pid):
                self.pid = pid
                events.append(("open", pid))

            def creation_time(self):
                return 1234

            def close(self):
                events.append(("close", self.pid))

        with mock.patch.object(muxd, "_same_process_instance", return_value=True), \
             mock.patch.object(muxrun, "AttachedChild", FakeChild), \
             mock.patch.object(
                 muxrun,
                 "terminate_child_tree",
                 side_effect=lambda child: events.append(("tree", child.pid)) or True,
             ):
            stopped, detail = muxd._terminate_adopted_process_tree(4242, token)

        self.assertTrue(stopped, detail)
        self.assertEqual(
            [("open", 4242), ("tree", 4242), ("close", 4242)],
            events,
        )

    def test_redraw_nudge_only_resizes_an_alt_screen_pty(self):
        class Pty:
            def __init__(self):
                self.sizes = []

            def setwinsize(self, rows, cols):
                self.sizes.append((rows, cols))

        class Session:
            def __init__(self):
                self.cols, self.rows = 80, 24
                self.replay_state = muxd.TerminalReplayState()
                self.pty = Pty()
                self._last_nudge = 0

        session = Session()
        muxd.redraw_nudge(session)
        self.assertEqual(session.pty.sizes, [])
        session.replay_state.ingest(b'\x1b[?1049h')
        muxd.redraw_nudge(session)
        self.assertEqual(session.pty.sizes, [(23, 80), (24, 80)])
        muxd.redraw_nudge(session)
        self.assertEqual(len(session.pty.sizes), 2)

    def test_remote_size_ownership_blocks_local_resize_and_release_restores_it(self):
        class SizedSession:
            def __init__(self):
                self.local_sizes = {}
                self.remote_size_active = False
                self.resizes = []

            def resize(self, cols, rows):
                self.resizes.append((int(cols), int(rows)))

        session = SizedSession()
        local_viewer = object()
        muxd.update_local_session_size(session, local_viewer, 120, 30)
        muxd.apply_remote_session_size(
            session, {"active": True, "cols": 220, "rows": 52}
        )
        muxd.update_local_session_size(session, local_viewer, 132, 36)

        self.assertTrue(session.remote_size_active)
        self.assertEqual(session.resizes, [(120, 30), (220, 52)])

        muxd.apply_remote_session_size(session, {"active": False})
        self.assertFalse(session.remote_size_active)
        self.assertEqual(session.resizes[-1], (132, 36))

    def test_relay_disconnect_releases_remote_size_for_every_session(self):
        class SizedSession:
            def __init__(self, local_size):
                self.local_sizes = {object(): local_size}
                self.remote_size_active = True
                self.resizes = []

            def resize(self, cols, rows):
                self.resizes.append((int(cols), int(rows)))

        first = SizedSession((100, 28))
        second = SizedSession((140, 42))
        old_sessions = muxd.sessions
        try:
            muxd.sessions = {"first": first, "second": second}
            muxd.clear_remote_size_ownership()
        finally:
            muxd.sessions = old_sessions

        self.assertFalse(first.remote_size_active)
        self.assertFalse(second.remote_size_active)
        self.assertEqual(first.resizes, [(100, 28)])
        self.assertEqual(second.resizes, [(140, 42)])

    def test_terminal_replay_state_tracks_split_private_mode_sequences(self):
        state = muxd.TerminalReplayState()
        state.ingest(b"before\x1b[?10")
        state.ingest(b"49h\x1b[?2004h\x1b[?25l")
        self.assertEqual(
            state.prefix(),
            b"\x1b[?25l\x1b[?1049h\x1b[?2004h",
        )
        state.ingest(b"\x1b[?1049l\x1b[?2004l\x1b[?25h")
        self.assertEqual(state.prefix(), b"\x1b[?25h")

    def test_terminal_replay_state_is_safe_during_concurrent_ingest_and_prefix(self):
        state = muxd.TerminalReplayState()
        errors = []

        def mutate():
            try:
                for _ in range(5000):
                    state.ingest(b"\x1b[?1049h\x1b[?2004h\x1b[?1049l\x1b[?2004l")
            except Exception as error:
                errors.append(error)

        worker = threading.Thread(target=mutate)
        worker.start()
        try:
            while worker.is_alive():
                state.prefix()
        except Exception as error:
            errors.append(error)
        worker.join()

        self.assertEqual([], errors)

    def test_scrollback_reconstructs_active_terminal_modes_before_raw_suffix(self):
        loop = asyncio.new_event_loop()
        try:
            session = muxd.Session(
                "replay-mode-session",
                "",
                r"Z:\tmp",
                100,
                30,
                loop,
                asyncio.Queue(),
                spawn_now=False,
            )
            session.replay_state.ingest(b"\x1b[?1049h\x1b[?2004h")
            session._append_ring(b"CURRENT_TUI_FRAME")
            replay = session.scrollback()
            self.assertTrue(replay.startswith(b"\x1b[?1049h\x1b[?2004h"))
            self.assertTrue(replay.endswith(b"CURRENT_TUI_FRAME"))
        finally:
            loop.close()

    def test_strip_replay_dsr_removes_every_query_form_only(self):
        # Every query form goes; everything else in the stream survives byte-for-byte. The finals that
        # look like queries but are not - ?16n, ?6;1n - and kitty PUSH flags (>1u, a MODE SET) stay.
        mixed = (b"\x1b[?6n" b"\x1b[6n" b"keep" b"\x1b[2J"
                 b"\x1b[?1049h" b"\x1b[?16n" b"\x1b[?6;1n" b"\x1b[>0q"
                 b"\x1b[c" b"\x1b[0c" b"\x1b[>c" b"\x1b[>0c" b"\x1b[>q"
                 b"\x1b[?2026$p" b"\x1b[2026$p" b"\x1b[?u"
                 b"\x1b]11;?\x07" b"\x1b]10;?\x1b\\" b"\x1b]12;?\x07" b"\x1b]4;?\x07"
                 b"\x1b[>1u")
        self.assertEqual(
            muxd.strip_replay_dsr(mixed),
            b"keep\x1b[2J\x1b[?1049h\x1b[?16n\x1b[?6;1n\x1b[>1u",
        )
        # The common case (no query) is returned as the identical object, not a copy.
        plain = b"no probes here\x1b[?1000h"
        self.assertIs(muxd.strip_replay_dsr(plain), plain)

    def test_scrollback_drops_historical_probe_queries_but_keeps_modes_and_text(self):
        loop = asyncio.new_event_loop()
        try:
            session = muxd.Session(
                "probe-flood-session",
                "",
                r"Z:\tmp",
                100,
                30,
                loop,
                asyncio.Queue(),
                spawn_now=False,
            )
            # The app arms its mouse and probes repeatedly; the probes pile up in the ring forever.
            stream = (b"\x1b[?1049h\x1b[?1000h\x1b[?1006h"
                      b"CURRENT_TUI_FRAME"
                      b"\x1b[?6n\x1b[6n" b"\x1b[?6n\x1b[6n" b"\x1b[?6n\x1b[6n")
            session.replay_state.ingest(stream)
            session._append_ring(stream)

            replay = session.scrollback()
            self.assertNotIn(b"\x1b[?6n", replay, "replayed probe queries are what flood a fresh viewer")
            self.assertNotIn(b"\x1b[6n", replay)
            for mode in (b"\x1b[?1049h", b"\x1b[?1000h", b"\x1b[?1006h"):
                self.assertIn(mode, replay, "mode reassertion must survive the strip")
            self.assertIn(b"CURRENT_TUI_FRAME", replay, "the strip must not eat real output")
        finally:
            loop.close()

    def test_scrollback_carries_no_query_form_between_its_output(self):
        # Every query form the Gateway (or any app) can leave in the ring, interleaved with output. The
        # replay must carry none of them, and the output and mode sets must be byte-identical otherwise.
        queries = [
            b"\x1b[?6n", b"\x1b[6n",                  # CPR: DECXCPR / DSR
            b"\x1b[c", b"\x1b[0c",                    # DA1
            b"\x1b[>c", b"\x1b[>0c",                  # DA2
            b"\x1b[>q", b"\x1b[>0q",                  # XTVERSION
            b"\x1b[?2026$p", b"\x1b[2026$p",          # DECRQM (private / plain)
            b"\x1b[?u",                               # kitty keyboard query
            b"\x1b]11;?\x07", b"\x1b]10;?\x1b\\",     # OSC colour queries (BEL / ST)
            b"\x1b]12;?\x07", b"\x1b]4;?\x07",
        ]
        modes = b"\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[>1u"   # >1u is kitty PUSH flags: a mode set
        parts, expected = [modes], [modes]
        for i, q in enumerate(queries):
            line = f"line {i}\r\n".encode()
            parts += [line, q]
            expected.append(line)
        parts.append(b"tail\r\n")
        expected.append(b"tail\r\n")
        payload = b"".join(parts)

        loop = asyncio.new_event_loop()
        try:
            session = muxd.Session(
                "query-strip-session",
                "",
                r"Z:\tmp",
                100,
                30,
                loop,
                asyncio.Queue(),
                spawn_now=False,
            )
            session.replay_state.ingest(payload)
            session._append_ring(payload)
            prefix = session.replay_state.prefix()
            replay = session.scrollback()
        finally:
            loop.close()

        for q in queries:
            self.assertNotIn(q, replay, f"{q!r} survived into the replay")
        self.assertEqual(replay, prefix + b"".join(expected),
                         "the strip altered output or mode sets")

    def test_owner_scrollback_drops_historical_probe_queries_but_keeps_modes_and_text(self):
        owner = muxd.OwnerSession(
            "probe-flood-owner",
            "",
            r"Z:\tmp",
            100,
            30,
            None,
            None,
            None,
        )
        owner.ingest(b"\x1b[?1000h\x1b[?1006hOWNER_FRAME\x1b[?6n\x1b[6n\x1b[?6n\x1b[6n")
        replay = owner.scrollback()
        self.assertNotIn(b"\x1b[?6n", replay)
        self.assertNotIn(b"\x1b[6n", replay)
        self.assertTrue(replay.startswith(b"\x1b[?1000h\x1b[?1006h"))
        self.assertIn(b"OWNER_FRAME", replay)

    def test_all_pywinpty_spawns_are_inside_the_custody_critical_section(self):
        with open(muxd.__file__, encoding="utf-8") as stream:
            tree = ast.parse(stream.read())
        calls = []

        class SpawnVisitor(ast.NodeVisitor):
            def __init__(self):
                self.classes = []
                self.functions = []

            def visit_ClassDef(self, node):
                self.classes.append(node.name)
                self.generic_visit(node)
                self.classes.pop()

            def visit_FunctionDef(self, node):
                self.functions.append(node.name)
                self.generic_visit(node)
                self.functions.pop()

            def visit_Call(self, node):
                function = node.func
                if (
                    isinstance(function, ast.Attribute)
                    and function.attr == "spawn"
                    and isinstance(function.value, ast.Name)
                    and function.value.id == "PtyProcess"
                ):
                    calls.append(
                        (
                            self.classes[-1] if self.classes else "",
                            self.functions[-1] if self.functions else "",
                        )
                    )
                self.generic_visit(node)

        SpawnVisitor().visit(tree)

        self.assertEqual([("Session", "spawn"), ("Session", "spawn")], calls)

    def test_session_rings_hold_one_lock_for_mutation_and_snapshot_reads(self):
        class GuardedDeque(collections.deque):
            def __init__(self, lock, values=()):
                self.lock = lock
                super().__init__(values)

            def check(self):
                if not self.lock._is_owned():
                    raise AssertionError("session ring accessed without owning its lock")

            def append(self, value):
                self.check()
                return super().append(value)

            def popleft(self):
                self.check()
                return super().popleft()

            def __iter__(self):
                self.check()
                return super().__iter__()

            def __reversed__(self):
                self.check()
                return super().__reversed__()

        session = muxd.Session(
            "ring-lock-session",
            "",
            tempfile.gettempdir(),
            80,
            24,
            None,
            None,
            spawn_now=False,
        )
        session.ring = GuardedDeque(session._ring_lock, [b"a", b"b"])
        session.ring_len = 2
        session._append_ring(b"c")
        self.assertEqual(b"abc", session.scrollback())
        self.assertEqual("abc", session.tail_text())

        owner = muxd.OwnerSession(
            "ring-lock-owner",
            "",
            tempfile.gettempdir(),
            80,
            24,
            None,
            None,
            None,
        )
        owner.ring = GuardedDeque(owner._ring_lock, [b"x", b"y"])
        owner.ring_len = 2
        owner.ingest(b"z")
        self.assertEqual(b"xyz", owner.scrollback())
        self.assertEqual("xyz", owner.tail_text())

    def test_oversized_ring_chunk_keeps_the_newest_bounded_bytes(self):
        payload = b"a" + (b"b" * muxd.RING_CAP)
        session = muxd.Session(
            "oversized-ring-session",
            "",
            tempfile.gettempdir(),
            80,
            24,
            None,
            None,
            spawn_now=False,
        )
        owner = muxd.OwnerSession(
            "oversized-ring-owner",
            "",
            tempfile.gettempdir(),
            80,
            24,
            None,
            None,
            None,
        )

        session._append_ring(payload)
        owner.ingest(payload)

        self.assertEqual(muxd.RING_CAP, session.ring_len)
        self.assertEqual(b"b" * muxd.RING_CAP, session.scrollback(muxd.RING_CAP))
        self.assertEqual(muxd.RING_CAP, owner.ring_len)
        self.assertEqual(b"b" * muxd.RING_CAP, owner.scrollback(muxd.RING_CAP))

    def test_slow_local_viewer_drops_oldest_and_keeps_viewer(self):
        session = FakeSession()
        local_queue = muxd.LocalViewerQueue(maxsize=1)
        local_queue.put_nowait(b"old")
        session.local.add(local_queue)

        muxd.fanout_local_output(session, b"new")

        # A brief lag must NOT detach the viewer (that was the spurious "[muxctl] detached"): it stays
        # attached, the OLDEST chunk is dropped to make room, and the newest is delivered.
        self.assertIn(local_queue, session.local)
        self.assertEqual(b"new", local_queue.get_nowait())

    def test_supervised_background_task_is_retained_and_restarted(self):
        async def exercise():
            registry = set()
            restarted = asyncio.Event()
            attempts = 0

            async def worker():
                nonlocal attempts
                attempts += 1
                if attempts == 1:
                    raise RuntimeError("injected task failure")
                restarted.set()
                await asyncio.Future()

            task = muxd.start_supervised_background(
                registry,
                "test-worker",
                worker,
                restart_delay=0.01,
            )
            self.assertIn(task, registry)
            await asyncio.wait_for(restarted.wait(), timeout=1)
            self.assertEqual(2, attempts)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task

        asyncio.run(exercise())

    def test_intent_compaction_bounds_terminal_history_without_dropping_uncertain_work(self):
        now = 1_000_000.0
        records = {
            "local:create:old": {
                "status": "completed",
                "updatedAt": now - muxd.INTENT_TERMINAL_RETENTION_SECONDS - 1,
            },
            "local:create:recent": {
                "status": "failed",
                "updatedAt": now - 10,
            },
            "local:input:uncertain": {
                "status": "dispatching",
                "updatedAt": 1,
            },
            "relay:create:accepted": {
                "status": "accepted",
                "updatedAt": 1,
            },
        }

        compacted = muxd.compact_intent_records(records, now=now)

        self.assertNotIn("local:create:old", compacted)
        self.assertIn("local:create:recent", compacted)
        self.assertIn("local:input:uncertain", compacted)
        self.assertIn("relay:create:accepted", compacted)

    def test_durable_json_write_preserves_previous_state_on_precommit_failures(self):
        with tempfile.TemporaryDirectory(prefix="muxd-durable-") as root:
            path = os.path.join(root, "state.json")
            original = json.dumps({"version": 1}, separators=(",", ":")).encode("utf-8")
            with open(path, "wb") as stream:
                stream.write(original)

            for failed_stage in ("before_write", "before_file_fsync", "before_replace"):
                def fault(stage, _path, expected=failed_stage):
                    if stage == expected:
                        raise OSError("injected " + stage)

                with self.assertRaisesRegex(OSError, "injected " + failed_stage):
                    muxd.durable_json_write(path, {"version": 2}, fault=fault)
                with open(path, "rb") as stream:
                    self.assertEqual(original, stream.read())
                self.assertFalse(any(name.endswith(".tmp") for name in os.listdir(root)))

    def test_durable_json_write_fails_closed_after_replace_uncertainty(self):
        with tempfile.TemporaryDirectory(prefix="muxd-durable-") as root:
            path = os.path.join(root, "state.json")
            with open(path, "w", encoding="utf-8") as stream:
                json.dump({"version": 1}, stream)

            def fail_directory_fsync(stage, _path):
                if stage == "before_directory_fsync":
                    raise OSError("injected directory fsync")

            muxd.durable_json_write(path, {"version": 2}, fault=fail_directory_fsync)
            with open(path, encoding="utf-8") as stream:
                self.assertEqual({"version": 2}, json.load(stream))
            with open(path + ".bak", encoding="utf-8") as stream:
                self.assertEqual({"version": 1}, json.load(stream))

            def corrupt_readback(stage, _path):
                if stage == "before_readback":
                    with open(path, "w", encoding="utf-8") as stream:
                        json.dump({"version": 999}, stream)

            with self.assertRaisesRegex(OSError, "committed state did not read back identically"):
                muxd.durable_json_write(path, {"version": 3}, fault=corrupt_readback)
            with open(path + ".bak", encoding="utf-8") as stream:
                self.assertEqual({"version": 2}, json.load(stream))

    def test_durable_json_load_restores_corrupt_primary_from_backup(self):
        with tempfile.TemporaryDirectory(prefix="muxd-durable-") as root:
            path = os.path.join(root, "state.json")
            with open(path, "w", encoding="utf-8") as stream:
                stream.write('{"broken"')
            with open(path + ".bak", "w", encoding="utf-8") as stream:
                json.dump({"version": 7}, stream)

            self.assertEqual({"version": 7}, muxd.durable_json_load(path, {"version": 0}))
            with open(path, encoding="utf-8") as stream:
                self.assertEqual({"version": 7}, json.load(stream))

    def test_durable_json_load_restores_semantically_invalid_primary(self):
        with tempfile.TemporaryDirectory(prefix="muxd-durable-") as root:
            path = os.path.join(root, "state.json")
            with open(path, "w", encoding="utf-8") as stream:
                json.dump([], stream)
            with open(path + ".bak", "w", encoding="utf-8") as stream:
                json.dump({"valid": {"cmd": "", "cwd": "", "cols": 100, "rows": 30, "heal": False}}, stream)

            loaded = muxd.durable_json_load(path, {}, validate=muxd.valid_manifest)

            self.assertIn("valid", loaded)
            with open(path, encoding="utf-8") as stream:
                self.assertEqual(loaded, json.load(stream))

    def test_backup_commit_error_never_claims_primary_candidate_committed(self):
        with tempfile.TemporaryDirectory(prefix="muxd-durable-") as root:
            path = os.path.join(root, "state.json")
            with open(path, "w", encoding="utf-8") as stream:
                json.dump({"version": 1}, stream)

            def fail_backup(stage, _path):
                if stage == "before_directory_fsync":
                    raise OSError("backup durability uncertain")

            with self.assertRaisesRegex(OSError, "backup durability uncertain") as raised:
                muxd.durable_json_write(path, {"version": 2}, backup_fault=fail_backup)

            self.assertFalse(getattr(raised.exception, "committed", True))
            self.assertFalse(getattr(raised.exception, "primary_committed", True))
            with open(path, encoding="utf-8") as stream:
                self.assertEqual({"version": 1}, json.load(stream))

    def test_post_replace_verification_read_failure_never_rolls_primary_backward(self):
        with tempfile.TemporaryDirectory(prefix="muxd-durable-") as root:
            path = os.path.join(root, "state.json")
            with open(path, "w", encoding="utf-8") as stream:
                json.dump({"version": 1}, stream)

            original_open = open
            primary_reads = 0

            def failing_open(target, mode="r", *args, **kwargs):
                nonlocal primary_reads
                if target == path and "r" in mode:
                    primary_reads += 1
                    if primary_reads > 1:
                        raise OSError("verification read unavailable")
                return original_open(target, mode, *args, **kwargs)

            old_open = muxd.open if hasattr(muxd, "open") else None
            try:
                muxd.open = failing_open
                with self.assertRaises(OSError) as raised:
                    muxd.durable_json_write(path, {"version": 2})
            finally:
                if old_open is None:
                    delattr(muxd, "open")
                else:
                    muxd.open = old_open

            self.assertTrue(getattr(raised.exception, "unknown", False))
            self.assertFalse(getattr(raised.exception, "recovered", False))
            with open(path, encoding="utf-8") as stream:
                self.assertEqual({"version": 2}, json.load(stream))
            with open(path + ".bak", encoding="utf-8") as stream:
                self.assertEqual({"version": 1}, json.load(stream))

    def test_retry_failure_preserves_already_confirmed_committed_generation(self):
        with tempfile.TemporaryDirectory(prefix="muxd-durable-") as root:
            path = os.path.join(root, "state.json")
            with open(path, "w", encoding="utf-8") as stream:
                json.dump({"version": 1}, stream)

            def fail_initial(stage, _path):
                if stage == "before_directory_fsync":
                    raise OSError("initial durability uncertainty")

            def fail_retry(stage, _path):
                if stage == "before_write":
                    raise OSError("retry unavailable")

            with self.assertRaisesRegex(OSError, "retry unavailable") as raised:
                muxd.durable_json_write(
                    path,
                    {"version": 2},
                    fault=fail_initial,
                    retry_fault=fail_retry,
                )

            self.assertTrue(getattr(raised.exception, "committed", False))
            self.assertFalse(getattr(raised.exception, "mismatch", True))
            self.assertFalse(getattr(raised.exception, "unknown", True))
            with open(path, encoding="utf-8") as stream:
                self.assertEqual({"version": 2}, json.load(stream))

    def test_launch_claim_filename_matches_csharp_contract(self):
        self.assertEqual(
            "Parent-ID_123-76d41cbf4b150c76.claim.json",
            muxd.claim_file_name("Parent-ID_123"),
        )

    def test_process_start_token_fences_pid_reuse(self):
        token = muxd._process_start_token(os.getpid())

        self.assertTrue(token)
        self.assertTrue(muxd._same_process_instance(os.getpid(), token))
        self.assertFalse(muxd._same_process_instance(os.getpid(), token + "-stale"))
        self.assertFalse(muxd._same_process_instance(os.getpid(), ""))
        stopped, detail = muxd._terminate_process_instance(
            os.getpid(),
            token + "-stale",
            timeout=0.1,
        )
        self.assertTrue(stopped, detail)
        self.assertIn("different process instance", detail)

    def test_conpty_host_baseline_rejects_missing_creation_tokens(self):
        with mock.patch.object(
            muxd, "_conpty_host_pids", return_value={4242}
        ), mock.patch.object(
            muxd, "_process_start_token", return_value=""
        ):
            with self.assertRaisesRegex(OSError, "could not capture creation token"):
                muxd._conpty_host_process_records(os.getpid())

    def test_spawn_does_not_start_when_conpty_host_baseline_is_incomplete(self):
        session = muxd.Session(
            "incomplete-baseline",
            "",
            tempfile.gettempdir(),
            80,
            24,
            None,
            None,
            spawn_now=False,
        )

        with mock.patch.object(
            muxd,
            "_conpty_host_process_records",
            side_effect=OSError("snapshot failed"),
        ), mock.patch.object(muxd.PtyProcess, "spawn") as spawn:
            with self.assertRaisesRegex(OSError, "snapshot failed"):
                session.spawn()

        spawn.assert_not_called()

    @unittest.skipUnless(os.name == "nt", "Windows process handles are required")
    def test_fenced_termination_rejects_wait_failure_without_terminating(self):
        class Function(mock.Mock):
            argtypes = None
            restype = None

        kernel32 = type("Kernel32", (), {})()
        kernel32.OpenProcess = Function(return_value=123)

        def get_process_times(_handle, created, exited, kernel, user):
            created._obj.dwLowDateTime = 1
            created._obj.dwHighDateTime = 0
            return True

        kernel32.GetProcessTimes = Function(side_effect=get_process_times)
        kernel32.TerminateProcess = Function(return_value=True)
        kernel32.WaitForSingleObject = Function(return_value=0xFFFFFFFF)
        kernel32.CloseHandle = Function(return_value=True)

        with mock.patch.object(muxd.ctypes, "WinDLL", return_value=kernel32), \
             mock.patch.object(muxd.ctypes, "get_last_error", return_value=6):
            stopped, detail = muxd._terminate_process_instance(
                4242,
                "0000000000000001",
            )

        self.assertFalse(stopped)
        self.assertIn("could not query", detail)
        kernel32.TerminateProcess.assert_not_called()

    def test_failed_conpty_spawn_reaps_hosts_created_during_attempt(self):
        session = muxd.Session(
            "failed-spawn",
            "",
            tempfile.gettempdir(),
            80,
            24,
            None,
            None,
            spawn_now=False,
        )

        with muxd._ORPHANED_CONPTY_LOCK:
            muxd._ORPHANED_CONPTY_HOSTS.clear()
        try:
            with mock.patch.object(
                muxd, "_conpty_host_pids", side_effect=[{100}, {100, 200}]
            ), mock.patch.object(
                muxd.PtyProcess, "spawn", side_effect=RuntimeError("spawn failed")
            ), mock.patch.object(
                muxd, "_process_start_token", return_value="start-token"
            ), mock.patch.object(
                muxd, "_terminate_process_instance", return_value=(False, "still alive")
            ) as terminate:
                with self.assertRaisesRegex(RuntimeError, "spawn failed"):
                    session.spawn()

            terminate.assert_called_once()
            self.assertEqual((200, "start-token"), terminate.call_args.args)
            self.assertGreater(terminate.call_args.kwargs["timeout"], 0)
            self.assertLessEqual(terminate.call_args.kwargs["timeout"], 3)
            with muxd._ORPHANED_CONPTY_LOCK:
                self.assertIn((200, "start-token"), muxd._ORPHANED_CONPTY_HOSTS)
        finally:
            with muxd._ORPHANED_CONPTY_LOCK:
                muxd._ORPHANED_CONPTY_HOSTS.clear()

    @unittest.skipUnless(os.name == "nt", "ConPTY custody is Windows-specific")
    def test_successful_spawn_fails_closed_without_transport_host_custody(self):
        class Pty:
            pid = 3131

            def __init__(self):
                self.terminated = False

            def terminate(self, force=True):
                self.terminated = force

        session = muxd.Session(
            "uncustodied-spawn",
            "",
            tempfile.gettempdir(),
            80,
            24,
            None,
            None,
            spawn_now=False,
        )
        pty = Pty()

        with mock.patch.object(
            muxd, "_conpty_host_pids", return_value=set()
        ), mock.patch.object(
            muxd, "_new_conpty_host_processes", side_effect=[[], []]
        ), mock.patch.object(
            muxd.PtyProcess, "spawn", return_value=pty
        ), mock.patch.object(
            muxd, "_terminate_pid_tree", return_value=(True, "process exited")
        ) as terminate:
            with self.assertRaisesRegex(RuntimeError, "could not establish"):
                session.spawn()

        self.assertTrue(pty.terminated)
        terminate.assert_called_once_with(3131, timeout=3)
        self.assertIsNone(session.pty)

    def test_launch_claim_ids_reject_non_ascii_aliases(self):
        self.assertEqual(
            ["ascii-id"],
            muxd.launch_candidate_ids("", ["ascii-id", "ünicode-id"]),
        )

    def test_live_process_scan_includes_node_cli_shims(self):
        class Result:
            returncode = 0
            stdout = "[]"
            stderr = ""

        calls = []
        old_run = muxd.subprocess.run
        old_cache = muxd._AGENT_CMDLINES_CACHE.copy()
        try:
            muxd.subprocess.run = lambda args, **kwargs: calls.append(args) or Result()
            muxd._AGENT_CMDLINES_CACHE["at"] = 0.0
            muxd._AGENT_CMDLINES_CACHE["rows"] = None

            with _without_psutil():
                ok, values, detail = muxd._try_agent_cmdlines()
        finally:
            muxd.subprocess.run = old_run
            muxd._AGENT_CMDLINES_CACHE.update(old_cache)

        self.assertTrue(ok, detail)
        self.assertEqual([], values)
        self.assertIn("Name='node.exe'", " ".join(calls[0]))

    def test_agent_cmdline_query_is_paid_once_per_window_not_once_per_caller(self):
        """One session launch asks for live session ids up to three times.

        `reserve_launch_claim` (muxd.py:4289), then `acquire_launch_claim`'s own call
        (muxd.py:2014), then its second-live re-check (muxd.py:2074). Each was a whole
        `powershell.exe` -- measured 1.24 s p50 on a box already running 118 powershell.exe
        processes -- so a create carrying a command cost ~4 s live against ~1.2 s on an isolated
        instance of the same code, the difference being exactly these queries.

        Driven through the REAL function with a counting fake subprocess, so removing the cache
        fails here instead of silently restoring the delay.
        """

        class Result:
            returncode = 0
            stdout = "[]"
            stderr = ""

        calls = []
        old_run = muxd.subprocess.run
        old_ttl = muxd._AGENT_CMDLINES_CACHE.copy()
        try:
            muxd.subprocess.run = lambda args, **kwargs: calls.append(args) or Result()
            muxd._agent_cmdlines_ttl = lambda: 60.0
            muxd._AGENT_CMDLINES_CACHE["at"] = 0.0
            muxd._AGENT_CMDLINES_CACHE["rows"] = None

            for _ in range(3):
                with _without_psutil():
                    ok, values, detail = muxd._try_agent_cmdlines()
                self.assertTrue(ok, detail)
                self.assertEqual([], values)
        finally:
            muxd.subprocess.run = old_run
            muxd._AGENT_CMDLINES_CACHE.update(old_ttl)

        self.assertEqual(
            1, len(calls),
            f"3 callers inside one window spawned {len(calls)} powershell.exe processes")

    def test_agent_cmdline_failure_is_not_cached(self):
        """A failed scan means a resume conflict went unchecked; caching it would extend that.

        Only a successful answer may be reused, so the next caller must re-query.
        """

        class Result:
            returncode = 1
            stdout = ""
            stderr = "WMI unavailable"

        calls = []
        old_run = muxd.subprocess.run
        old_ttl = muxd._AGENT_CMDLINES_CACHE.copy()
        try:
            muxd.subprocess.run = lambda args, **kwargs: calls.append(args) or Result()
            muxd._agent_cmdlines_ttl = lambda: 60.0
            muxd._AGENT_CMDLINES_CACHE["at"] = 0.0
            muxd._AGENT_CMDLINES_CACHE["rows"] = None

            for _ in range(2):
                with _without_psutil():
                    ok, _, detail = muxd._try_agent_cmdlines()
                self.assertFalse(ok)
                self.assertIn("WMI unavailable", detail)
            self.assertIsNone(muxd._AGENT_CMDLINES_CACHE["rows"],
                              "a failed query must never be stored")
        finally:
            muxd.subprocess.run = old_run
            muxd._AGENT_CMDLINES_CACHE.update(old_ttl)

        self.assertEqual(2, len(calls), "a failure must be re-queried, not reused")

    def test_agent_cmdline_cache_expires(self):
        """A cache that never expires would let a resume conflict go unseen forever."""

        class Result:
            returncode = 0
            stdout = '[{"ProcessId": 4242, "CommandLine": "claude --resume x"}]'
            stderr = ""

        calls = []
        old_run = muxd.subprocess.run
        old_ttl = muxd._AGENT_CMDLINES_CACHE.copy()
        try:
            muxd.subprocess.run = lambda args, **kwargs: calls.append(args) or Result()
            muxd._agent_cmdlines_ttl = lambda: 0.05
            muxd._AGENT_CMDLINES_CACHE["at"] = 0.0
            muxd._AGENT_CMDLINES_CACHE["rows"] = None

            with _without_psutil():
                muxd._try_agent_cmdlines()
                time.sleep(0.08)
                muxd._try_agent_cmdlines()
        finally:
            muxd.subprocess.run = old_run
            muxd._AGENT_CMDLINES_CACHE.update(old_ttl)

        self.assertEqual(2, len(calls), "the query must be re-paid once the window passes")

    def test_agent_cmdline_scan_prefers_the_syscall_sweep_over_a_powershell_process(self):
        """The CIM form is a whole `powershell.exe` (measured 385-392 ms on this box); the psutil sweep is
        2.3-2.5 ms. The preference is what removes the ~460 ms tax a resume-carrying create paid, so if the
        sweep silently stops being used the click pays the powershell process again -- and nothing else in
        this file would notice, because every other test here forces the fallback."""
        rows = [(4242, "claude.exe --resume x")]
        calls = []

        def cim_must_not_run(args, **kwargs):
            calls.append(args)
            raise AssertionError("the CIM query ran even though the sweep answered")

        old_run = muxd.subprocess.run
        old_cache = muxd._AGENT_CMDLINES_CACHE.copy()
        try:
            muxd.subprocess.run = cim_must_not_run
            muxd._AGENT_CMDLINES_CACHE["at"] = 0.0
            muxd._AGENT_CMDLINES_CACHE["rows"] = None

            with mock.patch.object(muxd, "_agent_cmdlines_psutil", return_value=(rows, "")):
                ok, values, detail = muxd._try_agent_cmdlines()
        finally:
            muxd.subprocess.run = old_run
            muxd._AGENT_CMDLINES_CACHE.update(old_cache)

        self.assertTrue(ok, detail)
        self.assertEqual(rows, values)
        self.assertEqual([], calls, "a psutil answer must not also spawn a powershell.exe")
        # The sweep filters by NAME, so the names it must keep in step with the CIM filter are pinned here.
        self.assertIn("node.exe", muxd.AGENT_CMDLINE_NAMES)
        self.assertIn("claude.exe", muxd.AGENT_CMDLINE_NAMES)
        self.assertIn("codex.exe", muxd.AGENT_CMDLINE_NAMES)

    def test_agent_cmdline_scan_falls_back_to_cim_when_the_sweep_cannot_answer(self):
        """An unavailable psutil and a box with no agents running must not look alike: a sweep that cannot
        answer runs the CIM query and still yields the ids, rather than reporting "no agents"."""

        class Result:
            returncode = 0
            stdout = '[{"ProcessId": 4242, "CommandLine": "claude.exe --resume x"}]'
            stderr = ""

        calls = []
        old_run = muxd.subprocess.run
        old_cache = muxd._AGENT_CMDLINES_CACHE.copy()
        try:
            muxd.subprocess.run = lambda args, **kwargs: calls.append(args) or Result()
            muxd._AGENT_CMDLINES_CACHE["at"] = 0.0
            muxd._AGENT_CMDLINES_CACHE["rows"] = None

            with _without_psutil():
                ok, values, detail = muxd._try_agent_cmdlines()
        finally:
            muxd.subprocess.run = old_run
            muxd._AGENT_CMDLINES_CACHE.update(old_cache)

        self.assertTrue(ok, detail)
        self.assertEqual(1, len(calls), "the sweep failing must actually run the CIM query")
        self.assertEqual([4242], [pid for pid, _ in values])

    def test_live_session_scan_fences_recycled_claude_registry_pids(self):
        old_home = muxd.HOME
        with tempfile.TemporaryDirectory(prefix="muxd-claude-registry-") as root:
            registry = os.path.join(root, ".claude", "sessions")
            os.makedirs(registry)
            records = {
                # PID recycled by a process that began long after the session record: not this session.
                "4242.json": {
                    "pid": 4242,
                    "sessionId": "recycled-later",
                    "startedAt": 1000,
                },
                # Same, but only just over the tolerance boundary.
                "4243.json": {
                    "pid": 4243,
                    "sessionId": "recycled-just-over",
                    "startedAt": 1000,
                },
                # Genuine session whose process started well BEFORE its record was written (the real
                # world shape: deltas are negative because the registry is written after startup).
                "4343.json": {
                    "pid": 4343,
                    "sessionId": "genuine-earlier",
                    "startedAt": 5000000,
                },
                # Genuine session whose process start matches the record exactly.
                "4344.json": {
                    "pid": 4344,
                    "sessionId": "genuine-exact",
                    "startedAt": 7000000,
                },
                # Record written up to the tolerance after process start: still accepted.
                "4345.json": {
                    "pid": 4345,
                    "sessionId": "genuine-within-tolerance",
                    "startedAt": 1000,
                },
            }
            for name, record in records.items():
                with open(os.path.join(registry, name), "w", encoding="utf-8") as stream:
                    json.dump(record, stream)

            try:
                muxd.HOME = root
                # No CIM rows at all: real Claude sessions run as bun.exe and never appear in the
                # claude/codex/node command-line query, yet their registry records must still be trusted.
                with mock.patch.object(
                    muxd, "_try_agent_cmdlines", return_value=(True, [], "")
                ), mock.patch.object(
                    muxd, "_pid_alive", return_value=True
                ), mock.patch.object(
                    muxd,
                    "_process_start_time_ms",
                    side_effect={
                        4242: 10000,
                        4243: 1000 + muxd.CLAUDE_REGISTRY_START_TOLERANCE_MS + 1,
                        4343: 4990000,
                        4344: 7000000,
                        4345: 1000 + muxd.CLAUDE_REGISTRY_START_TOLERANCE_MS,
                    }.get,
                ):
                    ok, live, detail = muxd.try_live_session_ids()
            finally:
                muxd.HOME = old_home

        self.assertTrue(ok, detail)
        self.assertEqual(
            {
                "genuine-earlier": 4343,
                "genuine-exact": 4344,
                "genuine-within-tolerance": 4345,
            },
            live,
        )

    def test_live_session_scan_fails_closed_on_unverifiable_claude_registry(self):
        old_home = muxd.HOME
        cases = {
            "missing-startedAt": ({"pid": 5151, "sessionId": "no-start"}, 9999, "startedAt"),
            "invalid-startedAt": ({"pid": 5152, "sessionId": "bad-start", "startedAt": "soon"}, 9999, "startedAt"),
            "unreadable-process-start": ({"pid": 5153, "sessionId": "no-process-time", "startedAt": 1000}, 0, "process instance"),
        }
        for label, (record, computed_start, needle) in cases.items():
            with self.subTest(case=label):
                with tempfile.TemporaryDirectory(prefix="muxd-claude-registry-") as root:
                    registry = os.path.join(root, ".claude", "sessions")
                    os.makedirs(registry)
                    with open(os.path.join(registry, f"{record['pid']}.json"), "w", encoding="utf-8") as stream:
                        json.dump(record, stream)
                    try:
                        muxd.HOME = root
                        with mock.patch.object(
                            muxd, "_try_agent_cmdlines", return_value=(True, [], "")
                        ), mock.patch.object(
                            muxd, "_pid_alive", return_value=True
                        ), mock.patch.object(
                            muxd, "_process_start_time_ms", return_value=computed_start
                        ):
                            ok, live, detail = muxd.try_live_session_ids()
                    finally:
                        muxd.HOME = old_home

                self.assertFalse(ok, f"{label}: expected fail-closed, got live={live!r}")
                self.assertIn(needle, detail, f"{label}: unhelpful detail: {detail!r}")
                self.assertEqual({}, live)

    def test_relay_output_backlog_is_bounded(self):
        q = muxd.RelayOutQueue(maxsize=2)

        self.assertTrue(q.put_nowait(("o", "a", b"one")))
        self.assertTrue(q.put_nowait(("o", "a", b"two")))
        self.assertFalse(q.put_nowait(("o", "a", b"three")))

        self.assertEqual(1, q.qsize())
        self.assertEqual(2, q.dropped)
        self.assertEqual(("resync", "a", b""), q.get_nowait())

    def test_manifest_preserves_canonical_and_alias_ids(self):
        class ManifestSession(FakeSession):
            def __init__(self):
                super().__init__(cmd="codex resume parent-id")
                self.name = "manifest-aliases"
                self.user_killed = False
                self.heal = True
                self.cols = 120
                self.rows = 36
                self.session_id = "parent-id"
                self.aliases = ("child-id",)
                self.ids = ["parent-id", "child-id"]
                self.owner = True
                self.owner_key = "k" * 32
                self.identity_pending = True
                self.lifecycle = "stopping"
                self.child_pid = 4321
                self.child_start_token = "0000000000001234"
                self.stop_disposition = "replace"
                self.user_killed = True
                self.deaths = [100.0, 200.0]

        old_manifest = muxd.MANIFEST
        old_sessions = muxd.sessions
        with tempfile.TemporaryDirectory(prefix="muxd-manifest-test-") as root:
            try:
                muxd.MANIFEST = os.path.join(root, "sessions.json")
                muxd.sessions = {"manifest-aliases": ManifestSession()}
                muxd.durable_json_write(muxd.MANIFEST, muxd.manifest_payload())
                with open(muxd.MANIFEST, encoding="utf-8") as stream:
                    data = json.load(stream)
                self.assertEqual(
                    ["parent-id", "child-id"],
                    data["sessions"]["manifest-aliases"]["ids"],
                )
                self.assertEqual("parent-id", data["sessions"]["manifest-aliases"]["sessionId"])
                self.assertEqual(["child-id"], data["sessions"]["manifest-aliases"]["aliases"])
                self.assertTrue(data["sessions"]["manifest-aliases"]["owner"])
                self.assertEqual("k" * 32, data["sessions"]["manifest-aliases"]["ownerKey"])
                self.assertTrue(data["sessions"]["manifest-aliases"]["identityPending"])
                self.assertEqual("stopping", data["sessions"]["manifest-aliases"]["lifecycle"])
                self.assertEqual(4321, data["sessions"]["manifest-aliases"]["childPid"])
                self.assertEqual("0000000000001234", data["sessions"]["manifest-aliases"]["childStartToken"])
                self.assertEqual("replace", data["sessions"]["manifest-aliases"]["stopDisposition"])
                self.assertTrue(data["sessions"]["manifest-aliases"]["userKilled"])
                self.assertEqual([100.0, 200.0], data["sessions"]["manifest-aliases"]["deaths"])
            finally:
                muxd.MANIFEST = old_manifest
                muxd.sessions = old_sessions

    def test_launch_claim_blocks_alias_overlap_until_release(self):
        old_root = muxd.CLAIM_ROOT
        old_scan = muxd.try_live_session_ids
        with tempfile.TemporaryDirectory(prefix="muxd-claims-") as root:
            try:
                muxd.CLAIM_ROOT = root
                muxd.try_live_session_ids = lambda: (True, {}, "")

                claim, detail = muxd.acquire_launch_claim(
                    "codex resume parent-id",
                    ["parent-id", "child-id"],
                    "test",
                )

                self.assertIsNotNone(claim, detail)
                self.assertEqual(["child-id", "parent-id"], sorted(claim.ids))
                self.assertEqual(2, len(os.listdir(root)))
                blocked, blocked_detail = muxd.acquire_launch_claim(
                    "codex resume child-id",
                    ["child-id"],
                    "second",
                )
                self.assertIsNone(blocked)
                self.assertIn("launch already pending", blocked_detail)

                claim.release()
                self.assertEqual([], os.listdir(root))
            finally:
                muxd.CLAIM_ROOT = old_root
                muxd.try_live_session_ids = old_scan

    def test_csharp_shaped_claim_blocks_muxd(self):
        old_root = muxd.CLAIM_ROOT
        old_scan = muxd.try_live_session_ids
        with tempfile.TemporaryDirectory(prefix="muxd-csharp-claim-") as root:
            try:
                muxd.CLAIM_ROOT = root
                muxd.try_live_session_ids = lambda: (True, {}, "")
                now = datetime.now(timezone.utc)
                path = os.path.join(root, muxd.claim_file_name("shared-id"))
                with open(path, "w", encoding="utf-8") as f:
                    json.dump(
                        {
                            "SessionId": "shared-id",
                            "CandidateIds": ["shared-id"],
                            "OwnerPid": os.getpid(),
                            "OwnerProcess": "CodexLocalRetrieval",
                            "CreatedUtc": now.isoformat(),
                            "ExpiresUtc": (now + timedelta(minutes=2)).isoformat(),
                            "Reason": "C# test claim",
                        },
                        f,
                    )

                claim, detail = muxd.acquire_launch_claim("codex resume shared-id", ["shared-id"])

                self.assertIsNone(claim)
                self.assertIn("CodexLocalRetrieval pid", detail)
            finally:
                muxd.CLAIM_ROOT = old_root
                muxd.try_live_session_ids = old_scan

    def test_launch_claim_fails_closed_when_live_scan_is_unverified(self):
        old_root = muxd.CLAIM_ROOT
        old_scan = muxd.try_live_session_ids
        with tempfile.TemporaryDirectory(prefix="muxd-claims-fail-closed-") as root:
            try:
                muxd.CLAIM_ROOT = root
                muxd.try_live_session_ids = lambda: (False, {}, "WMI unavailable")

                claim, detail = muxd.acquire_launch_claim("codex resume unsafe-id", ["unsafe-id"])

                self.assertIsNone(claim)
                self.assertIn("WMI unavailable", detail)
                self.assertEqual([], os.listdir(root))
            finally:
                muxd.CLAIM_ROOT = old_root
                muxd.try_live_session_ids = old_scan

    @staticmethod
    def _write_claim(root, session_id, owner="muxd", pid=None, expires_in=120, raw=None, **extra):
        path = os.path.join(root, muxd.claim_file_name(session_id))
        if raw is not None:
            with open(path, "w", encoding="utf-8") as f:
                f.write(raw)
            return path
        now = datetime.now(timezone.utc)
        body = {
            "SessionId": session_id,
            "CandidateIds": [session_id],
            "OwnerPid": os.getpid() if pid is None else pid,
            "OwnerProcess": owner,
            "CreatedUtc": now.isoformat().replace("+00:00", "Z"),
            "Reason": "sweep test",
        }
        if expires_in is not None:
            body["ExpiresUtc"] = (now + timedelta(seconds=expires_in)).isoformat().replace("+00:00", "Z")
        body.update(extra)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(body, f)
        return path

    def test_launch_claim_sweep_deletes_self_declared_expired_claims(self):
        old_root = muxd.CLAIM_ROOT
        with tempfile.TemporaryDirectory(prefix="muxd-sweep-expired-") as root:
            try:
                muxd.CLAIM_ROOT = root
                # a LIVE non-muxd owner: its own ExpiresUtc is still the contract, so it goes.
                stale = self._write_claim(root, "stale-id", owner="CodexLocalRetrieval", expires_in=-5)

                removed, quarantined, kept = muxd.sweep_launch_claims()

                self.assertEqual([stale], removed)
                self.assertEqual([], quarantined)
                self.assertEqual([], kept)
                self.assertEqual([], os.listdir(root))
            finally:
                muxd.CLAIM_ROOT = old_root

    def test_launch_claim_sweep_keeps_unexpired_claims_even_when_owner_is_unverifiable(self):
        old_root = muxd.CLAIM_ROOT
        old_alive = muxd._pid_alive
        with tempfile.TemporaryDirectory(prefix="muxd-sweep-keep-") as root:
            try:
                muxd.CLAIM_ROOT = root
                muxd._pid_alive = lambda pid: int(pid) == os.getpid()
                mine = self._write_claim(root, "live-muxd-id", owner="muxd")
                # foreign owner, pid we cannot prove is alive -> still inside its TTL, hands off.
                foreign = self._write_claim(root, "app-id", owner="CodexLocalRetrieval", pid=os.getpid() + 77777)
                # no ExpiresUtc at all -> mtime + TTL, and this file was just written.
                undated = self._write_claim(root, "undated-id", owner="CodexLocalRetrieval", pid=1, expires_in=None)

                removed, quarantined, kept = muxd.sweep_launch_claims()

                self.assertEqual([], removed)
                self.assertEqual([], quarantined)
                self.assertEqual(sorted([mine, foreign, undated]), sorted(kept))
                self.assertEqual(3, len(os.listdir(root)))
            finally:
                muxd.CLAIM_ROOT = old_root
                muxd._pid_alive = old_alive

    def test_launch_claim_sweep_deletes_unexpired_claim_of_dead_muxd_owner(self):
        old_root = muxd.CLAIM_ROOT
        old_alive = muxd._pid_alive
        with tempfile.TemporaryDirectory(prefix="muxd-sweep-dead-") as root:
            try:
                muxd.CLAIM_ROOT = root
                muxd._pid_alive = lambda pid: False
                orphan = self._write_claim(root, "crashed-id", owner="muxd", pid=4242, expires_in=900)
                # identical shape, but NOT ours: a dead-looking foreign pid is not proof of abandonment.
                foreign = self._write_claim(root, "app-id", owner="CodexLocalRetrieval", pid=4242, expires_in=900)

                removed, quarantined, kept = muxd.sweep_launch_claims()

                self.assertEqual([orphan], removed)
                self.assertEqual([], quarantined)
                self.assertEqual([foreign], kept)
                self.assertEqual([os.path.basename(foreign)], os.listdir(root))
            finally:
                muxd.CLAIM_ROOT = old_root
                muxd._pid_alive = old_alive

    def test_launch_claim_sweep_keeps_fresh_muxd_claim_whose_pid_is_unreadable(self):
        old_root = muxd.CLAIM_ROOT
        old_alive = muxd._pid_alive
        with tempfile.TemporaryDirectory(prefix="muxd-sweep-nopid-") as root:
            try:
                muxd.CLAIM_ROOT = root
                muxd._pid_alive = lambda pid: False
                # a muxd claim we cannot check: no OwnerPid at all, and a non-numeric one. Neither is
                # PROOF the owner died, and both are still inside their TTL -> hands off.
                missing = self._write_claim(root, "nopid-id", owner="muxd", expires_in=900, OwnerPid=None)
                garbage = self._write_claim(root, "badpid-id", owner="muxd", expires_in=900, OwnerPid="n/a")

                removed, quarantined, kept = muxd.sweep_launch_claims()

                self.assertEqual([], removed)
                self.assertEqual([], quarantined)
                self.assertEqual(sorted([missing, garbage]), sorted(kept))
                # ...but they are not immortal: the TTL still retires them once it lapses.
                stale = self._write_claim(root, "oldnopid-id", owner="muxd", expires_in=-1, OwnerPid=None)
                self.assertEqual([stale], muxd.sweep_launch_claims()[0])
            finally:
                muxd.CLAIM_ROOT = old_root
                muxd._pid_alive = old_alive

    def test_launch_claim_sweep_quarantines_malformed_claims_without_deleting_them(self):
        old_root = muxd.CLAIM_ROOT
        with tempfile.TemporaryDirectory(prefix="muxd-sweep-bad-") as root:
            try:
                muxd.CLAIM_ROOT = root
                truncated = self._write_claim(root, "torn-id", raw='{"SessionId": "torn-id"')
                not_object = self._write_claim(root, "listy-id", raw="[1, 2, 3]")

                removed, quarantined, kept = muxd.sweep_launch_claims()

                self.assertEqual([], removed)
                self.assertEqual([], kept)
                self.assertEqual(
                    sorted([truncated[: -len(".json")] + ".bad", not_object[: -len(".json")] + ".bad"]),
                    sorted(quarantined),
                )
                for path in quarantined:
                    self.assertTrue(path.endswith(".claim.bad"))
                    self.assertTrue(os.path.isfile(path))
                self.assertFalse(os.path.exists(truncated))
                # evidence is preserved verbatim, never destroyed
                with open(truncated[: -len(".json")] + ".bad", encoding="utf-8") as f:
                    self.assertEqual('{"SessionId": "torn-id"', f.read())
            finally:
                muxd.CLAIM_ROOT = old_root

    def test_launch_claim_sweep_is_idempotent(self):
        old_root = muxd.CLAIM_ROOT
        old_alive = muxd._pid_alive
        with tempfile.TemporaryDirectory(prefix="muxd-sweep-idem-") as root:
            try:
                muxd.CLAIM_ROOT = root
                muxd._pid_alive = lambda pid: int(pid) == os.getpid()
                self._write_claim(root, "stale-id", owner="muxd", expires_in=-1)
                self._write_claim(root, "dead-id", owner="muxd", pid=4242, expires_in=900)
                self._write_claim(root, "bad-id", raw="not json at all")
                keeper = self._write_claim(root, "keep-id", owner="muxd")

                first = muxd.sweep_launch_claims()
                self.assertEqual(2, len(first[0]))
                self.assertEqual(1, len(first[1]))
                self.assertEqual([keeper], first[2])
                after_first = sorted(os.listdir(root))

                second = muxd.sweep_launch_claims()

                self.assertEqual(([], [], [keeper]), second)
                self.assertEqual(after_first, sorted(os.listdir(root)))
            finally:
                muxd.CLAIM_ROOT = old_root
                muxd._pid_alive = old_alive

    def test_launch_claim_sweep_tolerates_a_missing_claim_directory(self):
        old_root = muxd.CLAIM_ROOT
        with tempfile.TemporaryDirectory(prefix="muxd-sweep-gone-") as root:
            try:
                muxd.CLAIM_ROOT = os.path.join(root, "never-created")
                self.assertEqual(([], [], []), muxd.sweep_launch_claims())
            finally:
                muxd.CLAIM_ROOT = old_root

    def test_launch_claim_sweep_throttles_to_its_own_cadence(self):
        old_root = muxd.CLAIM_ROOT
        old_last = muxd._CLAIM_SWEEP_LAST
        with tempfile.TemporaryDirectory(prefix="muxd-sweep-cadence-") as root:
            try:
                muxd.CLAIM_ROOT = root
                muxd._CLAIM_SWEEP_LAST = 0.0
                self._write_claim(root, "stale-id", owner="CodexLocalRetrieval", expires_in=-5)

                self.assertIsNotNone(muxd.maybe_sweep_launch_claims())
                # a 5s status-pump tick must NOT re-walk the directory before the ~60s divider
                self._write_claim(root, "stale-two", owner="CodexLocalRetrieval", expires_in=-5)
                self.assertIsNone(muxd.maybe_sweep_launch_claims())
                self.assertEqual(1, len(os.listdir(root)))
                # boot forces one regardless of when the last sweep ran
                self.assertEqual(1, len(muxd.maybe_sweep_launch_claims(True)[0]))
                self.assertEqual([], os.listdir(root))
            finally:
                muxd.CLAIM_ROOT = old_root
                muxd._CLAIM_SWEEP_LAST = old_last

    def test_strict_mux_name_rejects_a_flag_shaped_name(self):
        # A leading "-" is a command-line flag, not a session name: the `mux` shim forwards its
        # arguments to `muxctl open`, so `mux --help` would otherwise create a session "--help".
        self.assertEqual("", muxd.strict_mux_name("--help"))
        self.assertEqual("", muxd.strict_mux_name("-x"))
        self.assertEqual("", muxd.strict_mux_name(""))
        self.assertEqual("b2fix", muxd.strict_mux_name("b2fix"))
        # an internal hyphen is still a legitimate name character
        self.assertEqual("flap-2", muxd.strict_mux_name("flap-2"))

    def test_single_instance_mutex_refuses_duplicate_muxd(self):
        class FakeCall:
            def __init__(self, result):
                self.result = result
                self.calls = []

            def __call__(self, *args):
                self.calls.append(args)
                return self.result

        class FakeKernel32:
            def __init__(self):
                self.CreateMutexW = FakeCall(1234)
                self.CloseHandle = FakeCall(True)

        fake = FakeKernel32()
        old_windll = muxd.ctypes.WinDLL
        old_get_last_error = muxd.ctypes.get_last_error
        old_handle = muxd._INSTANCE_MUTEX_HANDLE
        try:
            muxd._INSTANCE_MUTEX_HANDLE = None
            muxd.ctypes.WinDLL = lambda *args, **kwargs: fake
            muxd.ctypes.get_last_error = lambda: 183

            ok, detail = muxd.acquire_single_instance()

            self.assertFalse(ok)
            self.assertIn("already owns", detail)
            self.assertEqual(fake.CloseHandle.calls, [(1234,)])
            self.assertIsNone(muxd._INSTANCE_MUTEX_HANDLE)
        finally:
            muxd.ctypes.WinDLL = old_windll
            muxd.ctypes.get_last_error = old_get_last_error
            muxd._INSTANCE_MUTEX_HANDLE = old_handle

    def test_shell_only_payload_is_not_command_backed(self):
        payload = muxd.session_payload("shell", FakeSession(cmd="", alive=True))

        self.assertTrue(payload["alive"])
        self.assertTrue(payload["ready"])
        self.assertFalse(payload["hasCommand"])
        self.assertTrue(payload["shellOnly"])
        self.assertEqual(payload["kind"], "shell")
        self.assertNotIn("cmdSig", payload)

    def test_session_payload_exposes_opaque_identity_without_command_fingerprint(self):
        session = FakeSession(cmd="codex resume canonical-id", alive=True)
        session.session_id = "canonical-id"
        session.aliases = ("child-id",)
        session.ids = ("canonical-id", "child-id")

        payload = muxd.session_payload("agent", session)

        self.assertEqual("canonical-id", payload["sessionId"])
        self.assertEqual(["child-id"], payload["aliases"])
        self.assertNotIn("cmd", payload)
        self.assertNotIn("cmdSig", payload)
        self.assertNotIn("cwd", payload)

    def test_session_payload_exposes_pending_identity_without_command_data(self):
        session = FakeSession(cmd="codex", alive=True)
        session.identity_pending = True

        payload = muxd.session_payload("fresh", session)

        self.assertTrue(payload["identityPending"])
        self.assertEqual("", payload["sessionId"])
        self.assertNotIn("cmd", payload)

    def test_remote_create_protocol_accepts_only_opaque_saved_command_intent(self):
        valid = {
            "t": "create",
            "s": "safe-tab",
            "rid": "hcabc-1",
            "cols": 140,
            "rows": 40,
            "relaunch": True,
            "heal": False,
        }
        self.assertEqual("", muxd.remote_create_violation(valid))

        invalid = [
            {**valid, "cmd": "codex resume secret"},
            {**valid, "cwd": r"C:\Users\Ahmed\secret"},
            {**valid, "sessionId": "secret"},
            {**valid, "ids": ["secret"]},
            {**valid, "s": "../safe-tab"},
            {**valid, "rid": r"C:\secret"},
            {**valid, "cols": 1000000},
            {**valid, "heal": "true"},
        ]
        for frame in invalid:
            self.assertTrue(
                muxd.remote_create_violation(frame),
                f"remote create frame must be rejected: {frame!r}",
            )

    def test_command_payload_is_distinguishable_from_shell(self):
        cmd = "Write-Output TEST_MARKER"
        payload = muxd.session_payload("agent", FakeSession(cmd=cmd, alive=True, last_out=time.time()))

        self.assertTrue(payload["alive"])
        self.assertTrue(payload["ready"])
        self.assertTrue(payload["hasCommand"])
        self.assertFalse(payload["shellOnly"])
        self.assertEqual(payload["kind"], "command")
        self.assertNotIn("cmdSig", payload)
        self.assertEqual(payload["agentState"], "working")
        self.assertFalse(payload["needsAttention"])

    def test_terminal_sanitizer_removes_cursor_style_sequences(self):
        self.assertEqual(muxd.clean_terminal_text("\x1b[0 qhello\x1b[?25l"), "hello")
        self.assertEqual(muxd.clean_terminal_text("[0 qhello[49m"), "hello")

    def test_quiet_command_backed_agent_needs_attention(self):
        cmd = "codex resume abc"
        payload = muxd.session_payload("quiet", FakeSession(cmd=cmd, alive=True, last_out=time.time() - 120))

        self.assertEqual(payload["agentState"], "attention")
        self.assertTrue(payload["needsAttention"])

    def test_command_backed_shell_prompt_is_stopped(self):
        cmd = "codex resume abc"
        payload = muxd.session_payload("stopped", FakeSession(cmd=cmd, alive=True, tail=r"PS C:\Users\Ahmed>", last_out=time.time() - 120))

        self.assertEqual(payload["agentState"], "stopped")
        self.assertTrue(payload["needsAttention"])

    def test_confirmed_input_reports_actual_pty_write_result(self):
        class Pty:
            def __init__(self):
                self.writes = []

            def write(self, value):
                self.writes.append(value)

        session = muxd.Session.__new__(muxd.Session)
        session.name = "input-confirm"
        session.wq = queue.Queue()
        session._writer_lock = threading.Lock()
        session._writer_thread = None
        session._writer_pty = None
        session.pty = Pty()
        session.dead = False
        worker = session._ensure_writer()
        try:
            ok, detail = session.write_confirmed(b"hello\r")
            self.assertTrue(ok, detail)
            self.assertEqual(["hello\r"], session.pty.writes)

            session.dead = True
            ok, detail = session.write_confirmed(b"lost\r")
            self.assertFalse(ok)
            self.assertIn("not live", detail)
            self.assertEqual(["hello\r"], session.pty.writes)
        finally:
            self.assertTrue(session.stop_input_writer())
            worker.join(timeout=2)

    def test_dormant_session_does_not_start_input_writer(self):
        session = muxd.Session(
            "dormant",
            "",
            tempfile.gettempdir(),
            80,
            24,
            None,
            None,
            spawn_now=False,
        )

        self.assertIsNone(session._writer_thread)
        self.assertTrue(session.stop_input_writer())

    def test_dormant_sessions_do_not_accumulate_writer_threads(self):
        with mock.patch.object(
            muxd.threading,
            "Thread",
            side_effect=AssertionError("dormant sessions must not create threads"),
        ):
            sessions = [
                muxd.Session(
                    f"dormant-{index}",
                    "",
                    tempfile.gettempdir(),
                    80,
                    24,
                    None,
                    None,
                    spawn_now=False,
                )
                for index in range(100)
            ]

        self.assertTrue(all(session._writer_thread is None for session in sessions))

    def test_natural_pty_eof_stops_input_writer(self):
        class EofPty:
            def read(self, _):
                raise EOFError()

        class Loop:
            def call_soon_threadsafe(self, callback, *args):
                callback(*args)

        session = muxd.Session.__new__(muxd.Session)
        session.name = "natural-eof"
        session.wq = queue.Queue()
        session._writer_lock = threading.Lock()
        session._writer_thread = None
        session._writer_pty = None
        session.pty = EofPty()
        session.dead = False
        session.loop = Loop()
        session.outq = queue.Queue()
        worker = session._ensure_writer()

        session._reader(session.pty)

        worker.join(timeout=2)
        self.assertTrue(session.dead)
        self.assertFalse(worker.is_alive())
        self.assertIsNone(session._writer_thread)
        self.assertEqual(("dead", "natural-eof", ""), session.outq.get_nowait())

    def test_retiring_writer_generation_cannot_write_to_replacement_pty(self):
        started = threading.Event()
        release = threading.Event()

        class BlockingPty:
            def __init__(self):
                self.writes = []

            def write(self, value):
                if value == "block":
                    started.set()
                    release.wait(timeout=2)
                self.writes.append(value)

        class RecordingPty:
            def __init__(self):
                self.writes = []

            def write(self, value):
                self.writes.append(value)

        session = muxd.Session.__new__(muxd.Session)
        session.name = "writer-generation"
        session.wq = queue.Queue()
        session._writer_lock = threading.Lock()
        session._writer_thread = None
        session._writer_pty = None
        first_pty = BlockingPty()
        second_pty = RecordingPty()
        session.pty = first_pty
        session.dead = False
        retiring = session._ensure_writer()
        session.wq.put("block")
        self.assertTrue(started.wait(timeout=1))
        session.wq.put("stale")
        self.assertFalse(session.stop_input_writer(timeout=0.01))

        session.pty = second_pty
        replacement = session._ensure_writer()
        try:
            ok, detail = session.write_confirmed(b"fresh")
            self.assertTrue(ok, detail)
            release.set()
            retiring.join(timeout=2)

            self.assertFalse(retiring.is_alive())
            self.assertEqual(["block"], first_pty.writes)
            self.assertEqual(["fresh"], second_pty.writes)
        finally:
            release.set()
            self.assertTrue(session.stop_input_writer())
            replacement.join(timeout=2)

    def test_writer_enqueue_completes_before_stop_sentinel(self):
        put_started = threading.Event()
        release_put = threading.Event()
        stop_finished = threading.Event()

        class BlockingQueue:
            def __init__(self):
                self.items = []
                self.calls = 0

            def put_nowait(self, item):
                self.calls += 1
                if self.calls == 1:
                    put_started.set()
                    release_put.wait(timeout=2)
                self.items.append(item)

        class AliveThread:
            def is_alive(self):
                return True

            def join(self, timeout=None):
                return None

        session = muxd.Session.__new__(muxd.Session)
        session.name = "atomic-enqueue"
        session.pty = object()
        session.dead = False
        session._writer_lock = threading.Lock()
        session._writer_thread = AliveThread()
        session._writer_pty = session.pty
        session.wq = BlockingQueue()

        enqueue = threading.Thread(
            target=lambda: session._enqueue_writer_item("input"),
            daemon=True,
        )

        def stop():
            session.stop_input_writer(timeout=0)
            stop_finished.set()

        stopper = threading.Thread(target=stop, daemon=True)
        enqueue.start()
        self.assertTrue(put_started.wait(timeout=1))
        stopper.start()
        self.assertFalse(stop_finished.wait(timeout=0.05))

        release_put.set()
        enqueue.join(timeout=1)
        stopper.join(timeout=1)

        self.assertEqual(["input", None], session.wq.items)

    def test_shell_only_payload_is_neutral_attention_state(self):
        payload = muxd.session_payload("shell", FakeSession(cmd="", alive=True))

        self.assertEqual(payload["agentState"], "neutral")
        self.assertFalse(payload["needsAttention"])

    def test_existing_alive_shell_must_relaunch_when_resume_command_arrives(self):
        self.assertTrue(muxd.needs_relaunch_for_command(FakeSession(cmd="", alive=True), "claude --resume abc"))

    def test_existing_alive_same_command_can_be_reused(self):
        cmd = "claude --resume abc"
        self.assertFalse(muxd.needs_relaunch_for_command(FakeSession(cmd=cmd, alive=True), cmd))

    def test_existing_alive_different_command_must_not_silently_reuse_wrong_session(self):
        self.assertTrue(muxd.needs_relaunch_for_command(FakeSession(cmd="claude --resume old", alive=True), "claude --resume new"))

    def test_empty_command_does_not_restart_alive_shell(self):
        self.assertFalse(muxd.needs_relaunch_for_command(FakeSession(cmd="", alive=True), ""))

    def test_dead_previous_must_relaunch_when_command_arrives(self):
        self.assertTrue(muxd.needs_relaunch_for_command(FakeSession(cmd="claude --resume abc", alive=False), "claude --resume abc"))

    def test_command_signature_ignores_surrounding_whitespace(self):
        self.assertEqual(muxd.command_sig("  claude --resume abc  "), muxd.command_sig("claude --resume abc"))

    def test_resume_parser_accepts_quoted_ids(self):
        self.assertEqual(muxd._parse_resume_id('claude --resume "quoted-claude"'), "quoted-claude")
        self.assertEqual(muxd._parse_resume_id('codex resume --include-non-interactive "quoted-codex"'), "quoted-codex")

    def test_command_resume_target_is_canonical_when_supplied_identity_conflicts(self):
        canonical, aliases, ids = muxd.resolve_session_identity(
            "codex resume actual-id",
            "claimed-id",
            [],
            [],
        )

        self.assertEqual("actual-id", canonical)
        self.assertEqual(("claimed-id",), aliases)
        self.assertEqual(["actual-id", "claimed-id"], ids)

    def test_owner_reconnect_ignores_only_agent_processes_under_reported_child(self):
        old_descends = muxd._pid_descends_from
        try:
            muxd._pid_descends_from = lambda pid, ancestor: pid == 4321 and ancestor == 4000
            ok, ignored, detail = muxd.owner_reconnect_ignored_live(
                ["session-id"],
                4000,
                (True, {"session-id": 4321}, ""),
            )
            self.assertTrue(ok, detail)
            self.assertEqual({"session-id": 4321}, ignored)

            ok, ignored, detail = muxd.owner_reconnect_ignored_live(
                ["session-id"],
                4999,
                (True, {"session-id": 4321}, ""),
            )
            self.assertFalse(ok)
            self.assertEqual({}, ignored)
            self.assertIn("outside", detail)
        finally:
            muxd._pid_descends_from = old_descends

    def test_resume_conflict_checks_alias_candidates(self):
        conflict = muxd.resume_conflict("codex resume parent-id", live={"child-id": 4242}, ids=["parent-id", "child-id"])

        self.assertIsNotNone(conflict)
        self.assertEqual(conflict[0], "child-id")
        self.assertEqual(conflict[1], 4242)

    def test_resume_conflict_fails_closed_when_live_scan_unverified(self):
        conflict = muxd.resume_conflict("codex resume parent-id", live=(False, {}, "WMI unavailable"))

        self.assertIsNotNone(conflict)
        self.assertEqual(conflict[0], "parent-id")
        self.assertIn("WMI unavailable", muxd.conflict_detail(conflict))

    def test_session_alive_uses_cached_dead_flag_not_conpty_probe(self):
        class PtyThatMustNotBeQueried:
            def isalive(self):
                raise AssertionError("alive() must not call winpty on the event loop")

        sess = muxd.Session.__new__(muxd.Session)
        sess.dead = False
        sess.pty = PtyThatMustNotBeQueried()

        self.assertTrue(sess.alive())


class MuxdAsyncTests(unittest.IsolatedAsyncioTestCase):
    async def test_async_state_lock_is_reentrant_and_serializes_other_tasks(self):
        lock = muxd.AsyncRLock()
        entered = asyncio.Event()

        async def waiter():
            async with lock:
                entered.set()

        async with lock:
            async with lock:
                task = asyncio.create_task(waiter())
                await asyncio.sleep(0.05)
                self.assertFalse(entered.is_set())

        await asyncio.wait_for(task, timeout=1)
        self.assertTrue(entered.is_set())

    async def test_cancelled_state_transaction_finishes_before_next_writer_enters(self):
        lock = muxd.AsyncRLock()
        first_entered = asyncio.Event()
        release_first = asyncio.Event()
        second_entered = asyncio.Event()
        order = []

        async def first_operation():
            first_entered.set()
            await release_first.wait()
            order.append("first")

        async def second_operation():
            second_entered.set()
            order.append("second")

        caller = asyncio.create_task(
            muxd.run_state_transaction(lock, first_operation)
        )
        await asyncio.wait_for(first_entered.wait(), timeout=1)
        caller.cancel()
        second = asyncio.create_task(
            muxd.run_state_transaction(lock, second_operation)
        )
        await asyncio.sleep(0.05)
        self.assertFalse(second_entered.is_set())

        release_first.set()
        with self.assertRaises(asyncio.CancelledError):
            await caller
        await asyncio.wait_for(second, timeout=1)

        self.assertEqual(["first", "second"], order)

    async def test_terminate_already_stopped_session_stops_input_writer(self):
        session = muxd.Session.__new__(muxd.Session)
        session.name = "already-stopped"
        session.wq = queue.Queue()
        session._writer_lock = threading.Lock()
        session._writer_thread = None
        session._writer_pty = None
        session.pty = None
        session.dead = True
        session.user_killed = False
        session._launch_claim = None
        session.claim_paths = []
        worker = session._ensure_writer()

        ok, detail = await muxd.terminate_session_off_loop(session)

        self.assertTrue(ok, detail)
        worker.join(timeout=2)
        self.assertFalse(worker.is_alive())
        self.assertIsNone(session._writer_thread)

    async def test_relay_tls_context_load_runs_off_loop_and_is_cached(self):
        marker = object()
        calls = []
        main_thread = threading.get_ident()
        old_create = muxd.ssl.create_default_context
        old_context = muxd._RELAY_TLS_CONTEXT
        try:
            muxd._RELAY_TLS_CONTEXT = None

            def slow_create():
                calls.append(threading.get_ident())
                time.sleep(0.25)
                return marker

            muxd.ssl.create_default_context = slow_create
            started = time.perf_counter()
            loading = asyncio.create_task(muxd.relay_tls_context("wss://relay.example/host"))
            await asyncio.sleep(0.05)
            self.assertLess(
                time.perf_counter() - started,
                0.2,
                "TLS certificate loading blocked the event loop",
            )
            self.assertIs(await loading, marker)
            self.assertNotEqual(main_thread, calls[0])
            self.assertIs(
                await muxd.relay_tls_context("wss://relay.example/host"),
                marker,
            )
            self.assertEqual(1, len(calls), "TLS context should be loaded once per muxd process")
            self.assertIsNone(await muxd.relay_tls_context("ws://relay.example/host"))
        finally:
            muxd.ssl.create_default_context = old_create
            muxd._RELAY_TLS_CONTEXT = old_context

    async def test_terminate_session_waits_for_pty_termination(self):
        class SlowPty:
            pid = 0

            def __init__(self):
                self.finished = False

            def terminate(self, force=True):
                time.sleep(0.25)
                self.finished = True

        sess = muxd.Session.__new__(muxd.Session)
        sess.name = "slow-stop"
        sess.pty = SlowPty()
        sess.dead = False
        sess.user_killed = False
        sess.wq = __import__("queue").Queue()

        started = time.perf_counter()
        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(mock.MagicMock(), "")
        ), mock.patch.object(
            muxd, "_sweep_captured_tree", return_value=(True, "process tree exited")
        ):
            ok, detail = await muxd.terminate_session_off_loop(sess, by_user=True, timeout=2)
        elapsed = time.perf_counter() - started

        self.assertTrue(ok, detail)
        self.assertTrue(sess.pty is None)
        self.assertTrue(sess.dead)
        self.assertTrue(elapsed >= 0.2, f"termination returned before the PTY stop completed: {elapsed:.3f}s")

    async def test_terminate_session_releases_pywinpty_transport_handles(self):
        class Resource:
            def __init__(self):
                self.closed = False

            def close(self):
                self.closed = True

        class Pty:
            pid = 0

            def __init__(self):
                class Native:
                    def __init__(self):
                        self.cancelled = False

                    def cancel_io(self):
                        self.cancelled = True

                self.fileobj = Resource()
                self._server = Resource()
                self._thread = None
                self.pty = Native()
                self.native = self.pty
                self.closed = False
                self.fd = 123

            def terminate(self, force=True):
                return True

        pty = Pty()
        sess = muxd.Session.__new__(muxd.Session)
        sess.name = "resource-stop"
        sess.pty = pty
        sess.dead = False
        sess.user_killed = False
        sess.wq = queue.Queue()
        pty._muxd_conhost_lock = threading.Lock()
        pty._muxd_conhost_processes = [(4242, "start-token")]

        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(mock.MagicMock(), "")
        ), mock.patch.object(
            muxd, "_sweep_captured_tree", return_value=(True, "process tree exited")
        ), mock.patch.object(
            muxd, "_terminate_process_instance", return_value=(True, "process exited")
        ) as terminate:
            ok, detail = await muxd.terminate_session_off_loop(sess, timeout=2)

        self.assertTrue(ok, detail)
        self.assertTrue(pty.fileobj.closed)
        self.assertTrue(pty._server.closed)
        self.assertTrue(pty.closed)
        self.assertEqual(-1, pty.fd)
        self.assertIsNone(pty._thread)
        self.assertIsNone(pty.pty)
        self.assertTrue(pty.native.cancelled)
        terminate.assert_called_once()
        self.assertEqual((4242, "start-token"), terminate.call_args.args)
        self.assertGreater(terminate.call_args.kwargs["timeout"], 0)
        self.assertLessEqual(terminate.call_args.kwargs["timeout"], 2)
        self.assertEqual([], pty._muxd_conhost_processes)

    def test_conhost_cleanup_is_generation_scoped_and_retries_failures(self):
        old_pty = type("Pty", (), {})()
        old_pty._muxd_conhost_lock = threading.Lock()
        old_pty._muxd_conhost_processes = [(4242, "old-token")]
        new_pty = type("Pty", (), {})()
        new_pty._muxd_conhost_lock = threading.Lock()
        new_pty._muxd_conhost_processes = [(5252, "new-token")]

        with mock.patch.object(
                 muxd,
                 "_terminate_process_instance",
                 side_effect=[(False, "still alive"), (True, "process exited")],
             ) as terminate:
            self.assertFalse(muxd._release_pty_conhosts(old_pty, "old"))
            self.assertEqual([(4242, "old-token")], old_pty._muxd_conhost_processes)
            self.assertEqual([(5252, "new-token")], new_pty._muxd_conhost_processes)
            self.assertTrue(muxd._release_pty_conhosts(old_pty, "old"))

        self.assertEqual([], old_pty._muxd_conhost_processes)
        self.assertEqual(2, terminate.call_count)
        for call in terminate.call_args_list:
            self.assertEqual((4242, "old-token"), call.args)
            self.assertGreater(call.kwargs["timeout"], 0)
            self.assertLessEqual(call.kwargs["timeout"], 3)

    def test_orphaned_conpty_hosts_remain_owned_until_supervised_reap_succeeds(self):
        record = (6262, "orphan-token")
        with muxd._ORPHANED_CONPTY_LOCK:
            muxd._ORPHANED_CONPTY_HOSTS.clear()
        try:
            muxd._retain_orphaned_conpty_hosts([record], "test failure")
            # The reaper now GCs dormant records before terminating, so this fake
            # pid must claim to still be its original process instance for the
            # retain-until-success path to be exercised at all.
            with mock.patch.object(
                muxd,
                "_same_process_instance",
                return_value=True,
            ), mock.patch.object(
                muxd,
                "_terminate_process_instance",
                side_effect=[(False, "still alive"), (True, "process exited")],
            ):
                self.assertEqual(1, muxd._reap_orphaned_conpty_hosts())
                with muxd._ORPHANED_CONPTY_LOCK:
                    self.assertIn(record, muxd._ORPHANED_CONPTY_HOSTS)
                self.assertEqual(0, muxd._reap_orphaned_conpty_hosts())
                with muxd._ORPHANED_CONPTY_LOCK:
                    self.assertNotIn(record, muxd._ORPHANED_CONPTY_HOSTS)
        finally:
            with muxd._ORPHANED_CONPTY_LOCK:
                muxd._ORPHANED_CONPTY_HOSTS.clear()

    def test_incomplete_orphan_discovery_quarantines_spawns_until_reaped(self):
        baseline = {100: "baseline-token"}
        session = muxd.Session(
            "quarantined-spawn",
            "",
            tempfile.gettempdir(),
            80,
            24,
            None,
            None,
            spawn_now=False,
        )
        with muxd._ORPHANED_CONPTY_LOCK:
            muxd._ORPHANED_CONPTY_HOSTS.clear()
            muxd._PENDING_CONPTY_BASELINES.clear()
        try:
            muxd._retain_pending_conpty_baseline(baseline, "partial spawn")
            with mock.patch.object(muxd.PtyProcess, "spawn") as spawn:
                with self.assertRaisesRegex(RuntimeError, "quarantined"):
                    session.spawn()
            spawn.assert_not_called()

            with mock.patch.object(
                muxd,
                "_new_conpty_host_processes",
                return_value=[(200, "new-token")],
            ), mock.patch.object(
                muxd,
                "_terminate_process_instance",
                return_value=(True, "process exited"),
            ):
                self.assertEqual(0, muxd._reap_orphaned_conpty_hosts())

            with muxd._ORPHANED_CONPTY_LOCK:
                self.assertEqual({}, muxd._PENDING_CONPTY_BASELINES)
                self.assertEqual({}, muxd._ORPHANED_CONPTY_HOSTS)
        finally:
            with muxd._ORPHANED_CONPTY_LOCK:
                muxd._ORPHANED_CONPTY_HOSTS.clear()
                muxd._PENDING_CONPTY_BASELINES.clear()

    async def test_terminate_session_releases_claim_only_after_process_exit(self):
        events = []

        class SlowPty:
            pid = 0

            def terminate(self, force=True):
                time.sleep(0.15)
                events.append("process-exited")

        class Claim:
            paths = ("claim.json",)

            def release(self):
                events.append("claim-released")

        sess = muxd.Session.__new__(muxd.Session)
        sess.name = "claim-stop"
        sess.pty = SlowPty()
        sess.dead = False
        sess.user_killed = False
        sess.wq = __import__("queue").Queue()
        sess._launch_claim = Claim()
        sess.claim_paths = ["claim.json"]

        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(mock.MagicMock(), "")
        ), mock.patch.object(
            muxd, "_sweep_captured_tree", return_value=(True, "process tree exited")
        ):
            ok, detail = await muxd.terminate_session_off_loop(sess, timeout=2)

        self.assertTrue(ok, detail)
        self.assertEqual(["process-exited", "claim-released"], events)
        self.assertIsNone(sess._launch_claim)
        self.assertEqual([], sess.claim_paths)

    async def test_failed_termination_preserves_live_owner_and_claim(self):
        class LivePty:
            pid = 4242

            def terminate(self, force=True):
                return

        class Claim:
            paths = ("claim.json",)

            def __init__(self):
                self.released = False

            def release(self):
                self.released = True

        pty = LivePty()
        claim = Claim()
        sess = muxd.Session.__new__(muxd.Session)
        sess.name = "failed-stop"
        sess.pty = pty
        sess.dead = False
        sess.user_killed = False
        sess.wq = __import__("queue").Queue()
        sess._launch_claim = claim
        sess.claim_paths = ["claim.json"]

        old_alive = muxd._pid_alive
        old_run = muxd.subprocess.run
        try:
            muxd._pid_alive = lambda pid: True
            muxd.subprocess.run = lambda *args, **kwargs: None

            with mock.patch.object(
                muxd, "_capture_process_tree", return_value=(mock.MagicMock(), "")
            ), mock.patch.object(
                muxd,
                "_sweep_captured_tree",
                return_value=(False, "descendants still alive"),
            ):
                ok, detail = await muxd.terminate_session_off_loop(sess, timeout=0.1)
        finally:
            muxd._pid_alive = old_alive
            muxd.subprocess.run = old_run

        self.assertFalse(ok)
        self.assertIn("still alive", detail)
        self.assertIs(sess.pty, pty, "failed exit verification must not orphan the live PTY handle")
        self.assertFalse(sess.dead, "the still-live session must remain attached and usable")
        self.assertIs(sess._launch_claim, claim)
        self.assertFalse(claim.released)
        self.assertTrue(sess.wq.empty(), "failed termination must not stop the input writer")

    async def test_termination_deadline_waits_for_worker_and_never_revives_released_pty(self):
        class Pty:
            pid = 4242

            def terminate(self, force=True):
                return

        class Claim:
            def __init__(self):
                self.released = False

            def release(self):
                self.released = True

        pty = Pty()
        claim = Claim()
        sess = muxd.Session.__new__(muxd.Session)
        sess.name = "timeout-stop"
        sess.pty = pty
        sess.dead = False
        sess.user_killed = False
        sess.wq = queue.Queue()
        sess._launch_claim = claim
        sess.claim_paths = ["claim.json"]

        def slow_sweep(_tree, timeout, job=None, retain_on_failure=False):
            time.sleep(0.2)
            return False, "still alive"

        started = time.perf_counter()
        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(mock.MagicMock(), "")
        ), mock.patch.object(
            muxd, "_sweep_captured_tree", side_effect=slow_sweep
        ):
            ok, detail = await muxd.terminate_session_off_loop(
                sess,
                timeout=0.1,
            )
        elapsed = time.perf_counter() - started

        self.assertFalse(ok)
        self.assertIn("still alive", detail)
        self.assertGreaterEqual(elapsed, 0.2)
        self.assertFalse(sess.dead, "an unverified kill must leave the live session usable, not half-dead")
        self.assertIs(sess.pty, pty)
        self.assertIs(sess._launch_claim, claim)
        self.assertFalse(claim.released)

    async def test_visible_owner_requires_explicit_child_exit_confirmation(self):
        class Claim:
            def __init__(self):
                self.released = False

            def release(self):
                self.released = True

        class Owner:
            owner = True
            owner_exit_confirmed = False
            dead = False

            def __init__(self):
                self._launch_claim = Claim()
                self.claim_paths = ["owner.claim.json"]

            def kill(self, by_user=True):
                self.user_killed = by_user

        owner = Owner()
        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(mock.MagicMock(), "")
        ), mock.patch.object(
            muxd, "_sweep_captured_tree", side_effect=[
                (False, "descendant still alive"),
                (True, "process tree exited"),
            ]
        ):
            ok, detail = await muxd.terminate_session_off_loop(owner, timeout=0.1)

            self.assertFalse(ok)
            self.assertIn("did not confirm child-process exit", detail)
            self.assertIn("process tree cleanup failed", detail)
            self.assertFalse(owner.dead)
            self.assertFalse(owner._launch_claim.released)

            async def confirm_exit():
                await asyncio.sleep(0.1)
                owner.owner_exit_confirmed = True

            confirmation = asyncio.create_task(confirm_exit())
            ok, detail = await muxd.terminate_session_off_loop(owner, timeout=1)
            await confirmation

        self.assertTrue(ok, detail)
        self.assertTrue(owner.dead)
        self.assertIsNone(owner._launch_claim)

    def test_visible_owner_stop_surfaces_sidecar_tree_failure(self):
        class Owner:
            owner = True
            owner_exit_confirmed = False
            owner_stop_error = ""
            dead = False

            def kill(self, by_user=True):
                self.user_killed = by_user
                self.owner_stop_error = "descendant 4343 remained alive"

            @staticmethod
            def alive():
                return True

        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(mock.MagicMock(), "")
        ), mock.patch.object(
            muxd, "_sweep_captured_tree", return_value=(False, "descendant still alive")
        ):
            ok, detail = asyncio.run(
                muxd.terminate_session_off_loop(Owner(), timeout=1)
            )

        self.assertFalse(ok)
        self.assertIn("descendant 4343 remained alive", detail)
        self.assertIn("process tree cleanup failed", detail)

    async def test_detached_adopted_stop_removes_only_the_mirror_record(self):
        class Claim:
            def __init__(self):
                self.released = False

            def release(self):
                self.released = True

        class Adopted:
            name = "detached-adopted"
            adopted = True
            owner = True
            dead = True
            child_pid = 4242
            child_start_token = "same-instance"

            def __init__(self):
                self._launch_claim = Claim()
                self.claim_paths = ["adopted.claim.json"]

            @staticmethod
            def alive():
                return False

            def kill(self, by_user=True):
                raise AssertionError("detached adopted stop must not send a kill to a dead owner socket")

        adopted = Adopted()
        with mock.patch.object(muxd, "_same_process_instance", return_value=True):
            ok, detail = await muxd.terminate_session_off_loop(adopted, timeout=0.1)

        self.assertTrue(ok, detail)
        self.assertIn("still running", detail)
        self.assertTrue(adopted.dead)
        self.assertTrue(adopted._launch_claim is None)

    async def test_detached_adopted_stop_reports_an_exited_target(self):
        class Adopted:
            adopted = True
            owner = True
            dead = True
            child_pid = 4242
            child_start_token = "stale-instance"
            _launch_claim = None
            claim_paths = []

            @staticmethod
            def alive():
                return False

        with mock.patch.object(muxd, "_same_process_instance", return_value=False):
            ok, detail = await muxd.terminate_session_off_loop(Adopted(), timeout=0.1)

        self.assertTrue(ok, detail)
        self.assertIn("already exited", detail)

    def test_user_stop_is_crash_durable_before_process_termination(self):
        class Pty:
            pid = 4242

        class Session:
            lifecycle = "active"
            stop_disposition = ""
            user_killed = False
            child_pid = 0
            child_start_token = ""
            pty = Pty()

        session = Session()
        with mock.patch.object(muxd, "_process_start_token", return_value="same-instance"):
            snapshot = muxd.prepare_session_stop(session, by_user=True)

        self.assertFalse(snapshot["user_killed"])
        self.assertEqual("stopping", session.lifecycle)
        self.assertEqual("remove", session.stop_disposition)
        self.assertTrue(session.user_killed)
        self.assertEqual(4242, session.child_pid)
        self.assertEqual("same-instance", session.child_start_token)
        self.assertTrue(muxd.boot_removes_record(session))

    def test_audit_mode_input_error_frame_does_not_require_a_principal(self):
        frame = muxd.relay_input_error_frame(
            {"t": "err", "m": "write failed"},
            "audit-session",
            {"intentId": "legacy-intent"},
            principal=None,
        )

        self.assertEqual("legacy-intent", frame["intentId"])
        self.assertEqual("audit-session", frame["s"])

    async def test_new_session_spawn_runs_off_event_loop(self):
        class SlowSession:
            def __init__(
                self, name, cmd, cwd, cols, rows, loop, outq, heal=False,
                spawn_now=True, ids=None, session_id="", aliases=None
            ):
                self.name = name
                self.spawned = False

            def spawn(self):
                time.sleep(0.3)
                self.spawned = True

        original = muxd.Session
        muxd.Session = SlowSession
        try:
            started = time.perf_counter()
            task = asyncio.create_task(muxd.new_session_off_loop("slow", "", "", 80, 24, asyncio.get_running_loop(), asyncio.Queue()))
            await asyncio.sleep(0.05)
            elapsed = time.perf_counter() - started
            self.assertLess(elapsed, 0.2)
            sess = await task
            self.assertTrue(sess.spawned)
        finally:
            muxd.Session = original


class CustodyTtlTests(unittest.TestCase):
    """Session records carry an explicit custody lifecycle: alive sessions keep refreshing their
    deadline, parked ones expire, and an expired record is GC'd *and* never emitted."""

    NOW = 1_800_000_000.0

    def record(self, lifecycle="dormant", expires_delta=None, **extra):
        record = {
            "cmd": "", "cwd": r"Z:\tmp", "cols": 100, "rows": 30,
            "heal": False, "owner": False, "lifecycle": lifecycle,
        }
        if expires_delta is not None:
            record["lastAliveUtc"] = muxd.custody_stamp(self.NOW + expires_delta - muxd.CUSTODY_TTL_SECONDS)
            record["custodyExpiresUtc"] = muxd.custody_stamp(self.NOW + expires_delta)
        record.update(extra)
        return record

    def boot(self, records):
        # Drives the real boot path in order: restore -> durable stop intents -> custody GC.
        restored = {}
        muxd.restore_manifest_sessions(records, restored, None, None, now=self.NOW)
        for name in [n for n, s in restored.items() if muxd.boot_removes_record(s)]:
            restored.pop(name)
        muxd.gc_expired_custody(restored, now=self.NOW)
        return restored

    def test_boot_retains_alive_and_fresh_dormant_and_reclaims_expired_and_user_killed(self):
        survivors = self.boot({
            "mux-alive": self.record(lifecycle="active", expires_delta=3600),
            "mux-fresh": self.record(lifecycle="dormant", expires_delta=3600),
            "mux-stale": self.record(lifecycle="dormant", expires_delta=-1),
            "mux-killed": self.record(lifecycle="dormant", expires_delta=3600, userKilled=True),
        })

        self.assertEqual(sorted(survivors), ["mux-alive", "mux-fresh"])

    def test_record_without_custody_stamps_is_seeded_not_reclaimed(self):
        # The first boot after the upgrade must list every pre-custody dormant tab, not eat them.
        survivors = self.boot({"mux-legacy": self.record(lifecycle="dormant")})

        self.assertEqual(sorted(survivors), ["mux-legacy"])
        self.assertGreater(muxd.custody_deadline(survivors["mux-legacy"]), self.NOW)

    def test_expired_records_are_absent_from_live_tabs_snapshot_and_sess_list(self):
        restored = {}
        muxd.restore_manifest_sessions({
            "mux-fresh": self.record(lifecycle="dormant", expires_delta=3600),
            "mux-stale": self.record(lifecycle="dormant", expires_delta=-1),
        }, restored, None, None)

        with mock.patch.object(muxd, "sessions", restored), \
             mock.patch.object(muxd.time, "time", lambda: self.NOW):
            snapshot_names = sorted(muxd.live_tabs_snapshot())
            listed_names = [tab.get("name") for tab in muxd.sess_list()]

        # Pinned contract: filtered entirely, never labelled — unexpired dormant rows still relaunch.
        self.assertEqual(snapshot_names, ["mux-fresh"])
        self.assertEqual(listed_names, ["mux-fresh"])

    def test_status_pump_refreshes_custody_for_alive_sessions_only(self):
        alive = FakeSession(alive=True)
        alive.lifecycle = "active"
        dormant = FakeSession(alive=False)
        dormant.lifecycle = "dormant"
        muxd.custody_refresh(alive, now=self.NOW - 10_000)
        muxd.custody_refresh(dormant, now=self.NOW - 10_000)
        stale_deadline = muxd.custody_deadline(dormant)

        refreshed = muxd.refresh_live_custody({"mux-a": alive, "mux-d": dormant}, now=self.NOW)

        self.assertEqual(refreshed, ["mux-a"])
        self.assertEqual(muxd.custody_deadline(alive), self.NOW + muxd.CUSTODY_TTL_SECONDS)
        self.assertEqual(muxd.custody_epoch(alive.last_alive_utc), self.NOW)
        self.assertEqual(muxd.custody_deadline(dormant), stale_deadline)

    def test_claim_holder_and_pending_identity_survive_expiry(self):
        claim = FakeSession(alive=False)
        claim.lifecycle = "dormant"
        claim._launch_claim = object()
        paths = FakeSession(alive=False)
        paths.lifecycle = "dormant"
        paths.claim_paths = [r"Z:\tmp\claim"]
        pending = FakeSession(alive=False)
        pending.lifecycle = "dormant"
        pending.identity_pending = True
        doomed = FakeSession(alive=False)
        doomed.lifecycle = "failed"
        source = {"mux-claim": claim, "mux-paths": paths, "mux-pending": pending, "mux-doomed": doomed}
        for session in source.values():
            muxd.custody_refresh(session, now=self.NOW - muxd.CUSTODY_TTL_SECONDS - 1)

        reclaimed = muxd.gc_expired_custody(source, now=self.NOW)

        self.assertEqual(reclaimed, ["mux-doomed"])
        self.assertEqual(sorted(source), ["mux-claim", "mux-paths", "mux-pending"])

    def test_pending_identity_is_reclaimable_once_its_grace_window_closes(self):
        pending = FakeSession(alive=False)
        pending.lifecycle = "dormant"
        pending.identity_pending = True
        muxd.custody_refresh(pending, now=self.NOW - muxd.CUSTODY_TTL_SECONDS - 1)
        source = {"mux-pending": pending}

        self.assertEqual(
            muxd.gc_expired_custody(source, now=self.NOW + muxd.CUSTODY_IDENTITY_GRACE_SECONDS),
            ["mux-pending"],
        )

    def test_custody_fields_round_trip_through_the_manifest_contract(self):
        session = FakeSession(alive=True)
        session.lifecycle = "active"
        muxd.custody_refresh(session, now=self.NOW)

        payload = muxd.session_records_payload({"mux-a": session})

        self.assertEqual(payload["mux-a"]["lastAliveUtc"], muxd.custody_stamp(self.NOW))
        self.assertEqual(
            payload["mux-a"]["custodyExpiresUtc"],
            muxd.custody_stamp(self.NOW + muxd.CUSTODY_TTL_SECONDS),
        )
        self.assertTrue(muxd.valid_session_records(payload))
        # Schema-additive: a peer that never learned custody still writes a valid manifest.
        legacy = {name: {k: v for k, v in rec.items() if not k.startswith(("lastAlive", "custody"))}
                  for name, rec in payload.items()}
        self.assertTrue(muxd.valid_session_records(legacy))

class AdoptedOwnerTests(unittest.TestCase):
    def test_adopted_owner_exempts_only_the_exact_live_target_pid(self):
        ok, ignored, detail = muxd.adopted_owner_ignored_live(
            ["session-1"],
            4242,
            (True, {"session-1": 4242}, ""),
        )
        self.assertTrue(ok, detail)
        self.assertEqual(ignored, {"session-1": 4242})

        ok, _, detail = muxd.adopted_owner_ignored_live(
            ["session-1"],
            4242,
            (True, {"session-1": 4343}, ""),
        )
        self.assertFalse(ok)
        self.assertIn("not adopted target pid", detail)

        ok, _, detail = muxd.adopted_owner_ignored_live(
            ["session-1"],
            4242,
            (True, {}, ""),
        )
        self.assertFalse(ok)
        self.assertIn("could not verify", detail)

    def test_adopted_owner_is_external_non_healable_and_published(self):
        owner = muxd.OwnerSession(
            "adopted",
            "codex resume session-1",
            tempfile.gettempdir(),
            100,
            30,
            None,
            None,
            None,
            heal=True,
            session_id="session-1",
            adopted=True,
        )
        owner.child_pid = os.getpid()
        owner.child_start_token = muxd._process_start_token(os.getpid())

        payload = muxd.session_payload("adopted", owner)
        records = muxd.session_records_payload({"adopted": owner})

        self.assertTrue(payload["adopted"])
        self.assertTrue(payload["externalOwner"])
        self.assertEqual(payload["kind"], "adopted-local")
        self.assertFalse(payload["heal"])
        self.assertTrue(records["adopted"]["adopted"])
        self.assertTrue(records["adopted"]["externalOwner"])
        self.assertTrue(muxd.valid_session_records(records))

    def test_adopted_owner_reconnect_requires_same_process_instance(self):
        class Previous:
            adopted = True
            owner = True
            expected_owner = True
            child_pid = 4242
            child_start_token = "same-instance"

            @staticmethod
            def alive():
                return False

        old_same = muxd._same_process_instance
        try:
            muxd._same_process_instance = lambda pid, token: pid == 4242 and token == "same-instance"
            self.assertTrue(muxd.adopted_owner_reconnect_matches(Previous(), True, 4242))
            self.assertFalse(muxd.adopted_owner_reconnect_matches(Previous(), True, 4343))

            muxd._same_process_instance = lambda _pid, _token: False
            self.assertFalse(muxd.adopted_owner_reconnect_matches(Previous(), True, 4242))
        finally:
            muxd._same_process_instance = old_same

    def test_adopted_manifest_record_restores_external_non_healable_custody(self):
        target = {}
        record = {
            "adopted": {
                "cmd": "codex resume session-1",
                "cwd": tempfile.gettempdir(),
                "cols": 100,
                "rows": 30,
                "heal": True,
                "sessionId": "session-1",
                "aliases": [],
                "ids": ["session-1"],
                "owner": True,
                "ownerKey": "k" * 32,
                "adopted": True,
                "externalOwner": True,
                "lifecycle": "dormant",
                "childPid": 4242,
                "childStartToken": "process-instance",
            },
        }

        restored = muxd.restore_manifest_sessions(record, target=target, loop=None, outq=None)

        self.assertEqual(["adopted"], restored)
        session = target["adopted"]
        self.assertTrue(session.adopted)
        self.assertTrue(session.external_owner)
        self.assertTrue(session.expected_owner)
        self.assertFalse(session.heal)
        self.assertEqual(4242, session.child_pid)
        self.assertEqual("process-instance", session.child_start_token)

    def test_confirmed_owner_exit_clears_reconnect_custody_before_persistence(self):
        class Claim:
            def __init__(self):
                self.released = False

            def release(self):
                self.released = True

        owner = muxd.OwnerSession(
            "finished-owner",
            "codex resume session-1",
            tempfile.gettempdir(),
            100,
            30,
            None,
            None,
            None,
            session_id="session-1",
        )
        claim = Claim()
        owner._launch_claim = claim
        owner.claim_paths = ["owner.claim.json"]
        owner.child_pid = 4242
        owner.child_start_token = "process-instance"

        muxd.finalize_confirmed_owner_exit(owner)
        record = muxd.session_records_payload({"finished-owner": owner})["finished-owner"]

        self.assertTrue(owner.owner_exit_confirmed)
        self.assertFalse(owner.owner)
        self.assertFalse(owner.expected_owner)
        self.assertEqual("", owner.owner_key)
        self.assertEqual(0, owner.child_pid)
        self.assertFalse(record["owner"])
        self.assertEqual("dormant", record["lifecycle"])
        self.assertTrue(claim.released)

    def test_owner_reconnect_wait_requires_the_recorded_process_instance(self):
        class Restored:
            child_pid = 4242
            child_start_token = "same-instance"

        with mock.patch.object(muxd, "_same_process_instance", return_value=True):
            self.assertTrue(muxd.owner_reconnect_target_alive(Restored()))
        with mock.patch.object(muxd, "_same_process_instance", return_value=False):
            self.assertFalse(muxd.owner_reconnect_target_alive(Restored()))

    def test_disconnected_exited_adopted_owner_is_removed_durably(self):
        owner = muxd.OwnerSession(
            "finished-adopted",
            "codex resume session-1",
            tempfile.gettempdir(),
            100,
            30,
            None,
            None,
            None,
            session_id="session-1",
            adopted=True,
        )
        owner.child_pid = 4242
        owner.child_start_token = "gone-instance"
        sessions = {owner.name: owner}

        async def run():
            save = mock.AsyncMock()
            with mock.patch.object(muxd, "_same_process_instance", return_value=False):
                await muxd.reconcile_owner_disconnect(sessions, owner.name, owner, save)
                save.assert_awaited_once_with(sessions)

        asyncio.run(run())
        self.assertNotIn(owner.name, sessions)
        self.assertTrue(owner.owner_exit_confirmed)

    def test_disconnected_owner_with_failed_tree_stop_keeps_custody(self):
        owner = muxd.OwnerSession(
            "failed-stop",
            "codex resume session-1",
            tempfile.gettempdir(),
            100,
            30,
            None,
            None,
            None,
            session_id="session-1",
            adopted=True,
        )
        owner.owner_stop_error = "descendant remained alive"
        sessions = {owner.name: owner}

        async def run():
            save = mock.AsyncMock()
            with mock.patch.object(muxd, "_same_process_instance") as same_process:
                await muxd.reconcile_owner_disconnect(sessions, owner.name, owner, save)
                same_process.assert_not_called()
                save.assert_not_awaited()

        asyncio.run(run())
        self.assertIs(sessions[owner.name], owner)
        self.assertFalse(owner.owner_exit_confirmed)
        self.assertEqual("dormant", owner.lifecycle)


class ProcessTreeContainmentFailClosedTests(unittest.IsolatedAsyncioTestCase):
    def test_capture_fails_closed_when_root_already_exited(self):
        with mock.patch.object(muxd, "_pid_alive", return_value=False):
            child, error = muxd._capture_process_tree(4242)
        self.assertIsNone(child)
        self.assertIn("already exited", error)

    def test_capture_closes_root_and_reports_when_descendant_pin_raises(self):
        import muxrun

        closed = []

        class FakeAttached:
            def __init__(self, pid):
                self.pid = pid

            def poll(self):
                return None

            def close(self):
                closed.append(self.pid)

        with mock.patch.object(muxd, "_pid_alive", return_value=True), \
             mock.patch.object(muxrun, "AttachedChild", FakeAttached), \
             mock.patch.object(
                 muxrun,
                 "pin_verified_descendants",
                 side_effect=RuntimeError("snapshot failed"),
             ):
            child, error = muxd._capture_process_tree(4242)
        self.assertIsNone(child)
        self.assertIn("could not pin descendants", error)
        self.assertEqual([4242], closed)

    def test_sweep_without_captured_tree_is_never_success(self):
        ok, detail = muxd._sweep_captured_tree(None)
        self.assertFalse(ok)
        self.assertIn("no captured process tree", detail)

    def test_sweep_reports_survivors_from_the_session_job(self):
        class FakeJob:
            def __init__(self):
                self.terminated = False

            def terminate(self):
                self.terminated = True
                return True

            def active_processes(self):
                return 1

        job = FakeJob()
        ok, detail = muxd._sweep_captured_tree(None, timeout=0.2, job=job)
        self.assertTrue(job.terminated)
        self.assertFalse(ok)
        self.assertIn("still active", detail)

    def test_capture_rejects_a_recycled_pid_with_a_different_creation_token(self):
        import muxrun

        closed = []

        class FakeAttached:
            def __init__(self, pid):
                self.pid = pid

            def poll(self):
                return None

            def creation_time(self):
                return 0x1234

            def close(self):
                closed.append(self.pid)

        with mock.patch.object(muxd, "_pid_alive", return_value=True), \
             mock.patch.object(muxrun, "AttachedChild", FakeAttached), \
             mock.patch.object(muxrun, "pin_verified_descendants", return_value=[]):
            child, error = muxd._capture_process_tree(4242, "0000000000009999")
        self.assertIsNone(child)
        self.assertIn("IDENTITY_MISMATCH", error)
        self.assertEqual([4242], closed)

        with mock.patch.object(muxd, "_pid_alive", return_value=True), \
             mock.patch.object(muxrun, "AttachedChild", FakeAttached), \
             mock.patch.object(muxrun, "pin_verified_descendants", return_value=[]):
            child, error = muxd._capture_process_tree(4242, f"{0x1234:016x}")
        self.assertIsNotNone(child, error)
        self.assertEqual("", error)

    def test_child_job_closed_handle_is_an_error_not_verified_empty(self):
        import muxrun
        if os.name != "nt":
            self.skipTest("ChildJob is Windows-only")
        job = muxrun.ChildJob()
        job.close()
        job.close()
        with self.assertRaises(RuntimeError):
            job.active_processes()
        with self.assertRaises(RuntimeError):
            job.terminate()

    async def test_pty_root_gone_with_job_still_sweeps_the_job_and_succeeds(self):
        class FakeJob:
            def __init__(self):
                self.terminated = False
                self.closed = False

            def terminate(self):
                self.terminated = True
                return True

            def active_processes(self):
                return 0

            def close(self):
                self.closed = True

        class Pty:
            pid = 4242
            def __init__(self):
                self.terminated = False

            def terminate(self, force=True):
                self.terminated = force

        pty = Pty()
        job = FakeJob()
        sess = muxd.Session.__new__(muxd.Session)
        sess.name = "root-gone-job"
        sess.pty = pty
        sess.dead = False
        sess.user_killed = False
        sess.wq = queue.Queue()
        sess._launch_claim = None
        sess.claim_paths = []
        sess.pty_job = job
        sess.pty_containment = "job"
        sess.stop_input_writer = lambda: True
        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(None, "ROOT_GONE: root 4242 already exited")
        ), mock.patch.object(muxd, "_release_pty_resources"), mock.patch.object(
            muxd, "_release_pty_conhosts", return_value=True
        ):
            ok, detail = await muxd.terminate_session_off_loop(sess, timeout=2)
        self.assertTrue(ok, detail)
        self.assertTrue(pty.terminated)
        self.assertTrue(job.terminated)
        self.assertTrue(job.closed)
        self.assertIsNone(sess.pty)
        self.assertTrue(sess.dead)

    def test_pty_containment_failure_is_recorded_not_silently_claimed(self):
        import threading
        import muxrun
        sess = muxd.Session.__new__(muxd.Session)
        sess.name = "containment-fail"
        sess.child_pid = 4242
        sess.pty_job = None
        sess._pty_job_lock = threading.Lock()
        sess.pty_containment = "stale"
        with mock.patch.object(muxrun, "ChildJob", side_effect=RuntimeError("access denied")):
            sess._contain_pty_in_job()
        self.assertEqual("none", sess.pty_containment)
        self.assertIsNone(sess.pty_job)

    async def test_owner_kill_exception_does_not_sweep_or_destroy_the_session(self):
        class Owner:
            name = "owner-kill-raises"
            owner = True
            owner_exit_confirmed = False
            dead = False
            child_pid = 4242

            def kill(self, by_user=True):
                raise RuntimeError("owner channel broken")

        owner = Owner()
        tree = mock.MagicMock()
        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(tree, "")
        ), mock.patch.object(muxd, "_sweep_captured_tree") as sweep:
            ok, detail = await muxd.terminate_session_off_loop(owner, timeout=1)
        self.assertFalse(ok)
        self.assertIn("owner stop request failed", detail)
        sweep.assert_not_called()
        tree.close.assert_called_once()
        self.assertFalse(owner.dead)

    async def test_pty_kill_refuses_to_terminate_when_tree_capture_fails(self):
        class Pty:
            pid = 4242

            def terminate(self, force=True):
                raise AssertionError("kill must not proceed without captured tree")

        pty = Pty()
        sess = muxd.Session.__new__(muxd.Session)
        sess.name = "capture-fail-pty"
        sess.pty = pty
        sess.dead = False
        sess.user_killed = False
        sess.wq = queue.Queue()
        sess._launch_claim = None
        sess.claim_paths = []
        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(None, "CAPTURE_FAILED: boom")
        ):
            ok, detail = await muxd.terminate_session_off_loop(sess, timeout=2)
        self.assertFalse(ok)
        self.assertIn("could not be verified", detail)
        self.assertIs(sess.pty, pty)
        self.assertFalse(sess.dead)

    async def test_owner_kill_refuses_when_tree_capture_fails(self):
        class Owner:
            name = "capture-fail-owner"
            owner = True
            owner_exit_confirmed = False
            dead = False
            child_pid = 4242

            def kill(self, by_user=True):
                raise AssertionError("owner kill must not proceed without captured tree")

        owner = Owner()
        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(None, "PIN_FAILED: could not pin descendants")
        ):
            ok, detail = await muxd.terminate_session_off_loop(owner, timeout=1)
        self.assertFalse(ok)
        self.assertIn("could not be verified", detail)
        self.assertFalse(owner.dead)

    async def test_owner_root_gone_finishes_teardown_with_unverified_warning(self):
        class Claim:
            released = False
            def release(self): self.released = True

        class Owner:
            name = "root-gone-owner"
            owner = True
            owner_exit_confirmed = False
            dead = False
            child_pid = 4242
            claim_paths = ["owner.claim.json"]

            def kill(self, by_user=True):
                raise AssertionError("a gone root must not be asked to kill")

        owner = Owner()
        claim = Claim()
        owner._launch_claim = claim
        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(None, "ROOT_GONE: root 4242 already exited")
        ):
            ok, detail = await muxd.terminate_session_off_loop(owner, timeout=1)
        self.assertTrue(ok)
        self.assertIn("descendants_unverified", detail)
        self.assertTrue(owner.dead)
        self.assertTrue(claim.released)

    async def test_pty_missing_pid_without_job_is_retryable_not_confirmed_exit(self):
        class Pty:
            pid = 0

            def terminate(self, force=True):
                raise AssertionError("missing PID must not be treated as a confirmed root exit")

        pty = Pty()
        sess = muxd.Session.__new__(muxd.Session)
        sess.name = "no-pid-pty"
        sess.pty = pty
        sess.dead = False
        sess.user_killed = False
        sess.wq = queue.Queue()
        sess._launch_claim = None
        sess.claim_paths = []
        sess.stop_input_writer = lambda: True
        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(None, "NO_PID: no root process id to capture")
        ):
            ok, detail = await muxd.terminate_session_off_loop(sess, timeout=0.2)
        self.assertFalse(ok)
        self.assertIn("id is unavailable", detail)
        self.assertIs(sess.pty, pty)
        self.assertFalse(sess.dead)

    async def test_pty_capture_failure_with_job_fails_closed_without_job_only_success(self):
        class FakeJob:
            def __init__(self):
                self.handle = 1234
                self.terminated = False
                self.closed = False

            def terminate(self):
                self.terminated = True

            def active_processes(self):
                return 0

            def close(self):
                self.closed = True

        class Pty:
            pid = 4242

            def terminate(self, force=True):
                raise AssertionError("a failed capture must not fall through to a job-only success")

        pty = Pty()
        job = FakeJob()
        sess = muxd.Session.__new__(muxd.Session)
        sess.name = "capture-fail-job"
        sess.pty = pty
        sess.dead = False
        sess.user_killed = False
        sess.wq = queue.Queue()
        sess._launch_claim = None
        sess.claim_paths = []
        sess.pty_job = job
        sess.pty_containment = "job"
        sess.stop_input_writer = lambda: True
        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(None, "PIN_FAILED: could not pin descendants")
        ):
            ok, detail = await muxd.terminate_session_off_loop(sess, timeout=0.2)
        self.assertFalse(ok)
        self.assertIn("could not be verified", detail)
        self.assertFalse(job.terminated)
        self.assertFalse(job.closed)
        self.assertIs(sess.pty, pty)
        self.assertIs(sess.pty_job, job)
        self.assertFalse(sess.dead)

    async def test_owner_retry_after_failed_sweep_keeps_pinned_tree_and_finishes(self):
        class Owner:
            name = "owner-retry-tree"
            owner = True
            owner_exit_confirmed = True
            dead = False
            child_pid = 4242

            def __init__(self):
                self._launch_claim = None
                self.claim_paths = []

            def kill(self, by_user=True):
                pass

        owner = Owner()
        tree = mock.MagicMock()
        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(tree, "")
        ) as capture, mock.patch.object(
            muxd,
            "_sweep_captured_tree",
            side_effect=[(False, "descendant still alive"), (True, "process tree exited")],
        ) as sweep:
            ok1, detail1 = await muxd.terminate_session_off_loop(owner, timeout=0.1)
            self.assertFalse(ok1)
            self.assertIn("descendant still alive", detail1)
            self.assertFalse(owner.dead)
            self.assertIs(owner.pinned_kill_tree, tree)
            ok2, detail2 = await muxd.terminate_session_off_loop(owner, timeout=0.1)
        self.assertTrue(ok2, detail2)
        self.assertTrue(owner.dead)
        self.assertEqual(capture.call_count, 1, "retry must use the pinned tree instead of recapturing a gone root")
        self.assertEqual(sweep.call_count, 2)
        self.assertIs(sweep.call_args_list[0].args[0], tree)
        self.assertIs(sweep.call_args_list[1].args[0], tree)
        self.assertTrue(sweep.call_args_list[0].kwargs.get("retain_on_failure"))

    async def test_jobless_pty_retry_after_failed_sweep_keeps_pinned_tree_and_finishes(self):
        class Pty:
            pid = 4242

            def terminate(self, force=True):
                return

        pty = Pty()
        tree = mock.MagicMock()
        sess = muxd.Session.__new__(muxd.Session)
        sess.name = "pty-retry-tree"
        sess.pty = pty
        sess.dead = False
        sess.user_killed = False
        sess.wq = queue.Queue()
        sess._launch_claim = None
        sess.claim_paths = []
        sess.pty_containment = "none"
        sess.stop_input_writer = lambda: True
        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(tree, "")
        ) as capture, mock.patch.object(
            muxd,
            "_sweep_captured_tree",
            side_effect=[(False, "descendant still alive"), (True, "process tree exited")],
        ) as sweep, mock.patch.object(muxd, "_release_pty_resources"), mock.patch.object(
            muxd, "_release_pty_conhosts", return_value=True
        ):
            ok1, detail1 = await muxd.terminate_session_off_loop(sess, timeout=0.1)
            self.assertFalse(ok1)
            self.assertIn("descendant still alive", detail1)
            self.assertFalse(sess.dead)
            self.assertIs(sess.pinned_kill_tree, tree)
            ok2, detail2 = await muxd.terminate_session_off_loop(sess, timeout=0.1)
        self.assertTrue(ok2, detail2)
        self.assertTrue(sess.dead)
        self.assertIsNone(sess.pty)
        self.assertEqual(capture.call_count, 1, "retry must reuse the pinned tree, not hit ROOT_GONE")
        self.assertEqual(sweep.call_count, 2)
        self.assertIs(sweep.call_args_list[0].args[0], tree)
        self.assertIs(sweep.call_args_list[1].args[0], tree)

    def test_sweep_retain_on_failure_keeps_handles_for_retry(self):
        import muxrun

        class Tree:
            tree_stop_error = "descendant still alive"

            def __init__(self):
                self.closed = 0

            def close(self):
                self.closed += 1

        tree = Tree()
        with mock.patch.object(muxrun, "terminate_child_tree", return_value=False):
            ok, detail = muxd._sweep_captured_tree(
                tree, timeout=0.1, retain_on_failure=True
            )
        self.assertFalse(ok)
        self.assertIn("descendant still alive", detail)
        self.assertEqual(tree.closed, 0, "a retryable failure must keep the pinned handles open")
        tree2 = Tree()
        with mock.patch.object(muxrun, "terminate_child_tree", return_value=False):
            ok2, _ = muxd._sweep_captured_tree(tree2, timeout=0.1, retain_on_failure=False)
        self.assertFalse(ok2)
        self.assertEqual(tree2.closed, 1, "non-retaining sweeps still close their handles")

    async def test_owner_cancellation_during_sweep_does_not_close_worker_handle(self):
        class Owner:
            name = "owner-cancel-sweep"
            owner = True
            owner_exit_confirmed = True
            dead = False
            child_pid = 4242

            def __init__(self):
                self._launch_claim = None
                self.claim_paths = []

            def kill(self, by_user=True):
                pass

        owner = Owner()
        tree = mock.MagicMock()

        def slow_sweep(_tree, timeout, job=None, retain_on_failure=False):
            time.sleep(0.2)
            return False, "still alive"

        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(tree, "")
        ), mock.patch.object(muxd, "_sweep_captured_tree", side_effect=slow_sweep):
            task = asyncio.create_task(muxd.terminate_session_off_loop(owner, timeout=1))
            await asyncio.sleep(0.05)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        tree.close.assert_not_called()
        self.assertIs(owner.pinned_kill_tree, tree)
        self.assertFalse(owner.dead)

    async def test_owner_cancellation_before_sweep_retains_tree_for_retry(self):
        class Claim:
            released = False
            def release(self): self.released = True

        class Owner:
            name = "owner-cancel-confirm"
            owner = True
            owner_exit_confirmed = False
            dead = False
            child_pid = 4242

            def __init__(self):
                self._launch_claim = Claim()
                self.claim_paths = ["owner.claim.json"]

            def kill(self, by_user=True):
                pass

        owner = Owner()
        tree = mock.MagicMock()
        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(tree, "")
        ) as capture, mock.patch.object(
            muxd, "_sweep_captured_tree", return_value=(True, "process tree exited")
        ) as sweep:
            task = asyncio.create_task(muxd.terminate_session_off_loop(owner, timeout=5))
            await asyncio.sleep(0.05)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            tree.close.assert_not_called()
            self.assertIs(owner.pinned_kill_tree, tree)
            self.assertFalse(owner.dead)
            self.assertEqual(capture.call_count, 1)
            sweep.assert_not_called()
            owner.owner_exit_confirmed = True
            ok, detail = await muxd.terminate_session_off_loop(owner, timeout=1)
        self.assertTrue(ok, detail)
        self.assertTrue(owner.dead)
        self.assertEqual(capture.call_count, 1, "retry must not recapture or hit ROOT_GONE")
        self.assertEqual(sweep.call_count, 1)
        self.assertIs(sweep.call_args.args[0], tree)

    async def test_owner_retry_with_retained_tree_sweeps_when_owner_kill_raises(self):
        class Owner:
            name = "owner-retry-kill-raises"
            owner = True
            owner_exit_confirmed = False
            dead = False
            child_pid = 4242

            def __init__(self):
                self._launch_claim = None
                self.claim_paths = []

            def kill(self, by_user=True):
                raise RuntimeError("owner channel already closed")

        owner = Owner()
        tree = mock.MagicMock()
        muxd._store_pinned_kill_tree(owner, tree)
        with mock.patch.object(
            muxd, "_capture_process_tree", side_effect=AssertionError("retained tree must be reused")
        ) as capture, mock.patch.object(
            muxd, "_sweep_captured_tree", return_value=(True, "process tree exited")
        ) as sweep:
            ok, detail = await muxd.terminate_session_off_loop(owner, timeout=1)
        self.assertTrue(ok, detail)
        self.assertTrue(owner.dead)
        capture.assert_not_called()
        sweep.assert_called_once()
        self.assertIs(sweep.call_args.args[0], tree)

    async def test_pty_none_with_retained_tree_sweeps_instead_of_reporting_already_stopped(self):
        tree = mock.MagicMock()
        sess = muxd.Session.__new__(muxd.Session)
        sess.name = "pty-none-retained"
        sess.pty = None
        sess.dead = False
        sess.user_killed = False
        sess.wq = queue.Queue()
        sess._launch_claim = None
        sess.claim_paths = []
        sess.stop_input_writer = lambda: True
        muxd._store_pinned_kill_tree(sess, tree)
        with mock.patch.object(
            muxd, "_sweep_captured_tree", return_value=(False, "descendant still alive")
        ):
            ok, detail = await muxd.terminate_session_off_loop(sess, timeout=0.2)
        self.assertFalse(ok)
        self.assertIn("retained process tree cleanup failed", detail)
        self.assertIs(sess.pinned_kill_tree, tree)
        with mock.patch.object(
            muxd, "_sweep_captured_tree", return_value=(True, "process tree exited")
        ) as sweep:
            ok2, detail2 = await muxd.terminate_session_off_loop(sess, timeout=0.2)
        self.assertTrue(ok2, detail2)
        sweep.assert_called_once()
        self.assertIs(sweep.call_args.args[0], tree)

    async def test_pty_none_cancellation_restores_retained_tree_and_job(self):
        tree = mock.MagicMock()
        job = mock.MagicMock()
        sess = muxd.Session.__new__(muxd.Session)
        sess.name = "pty-none-cancel-retained"
        sess.pty = None
        sess.dead = False
        sess.user_killed = False
        sess.wq = queue.Queue()
        sess._launch_claim = None
        sess.claim_paths = []
        sess._pty_job_lock = None
        sess.pty_job = job
        sess.stop_input_writer = lambda: True
        muxd._store_pinned_kill_tree(sess, tree)

        def slow_sweep(_tree, timeout, job=None, retain_on_failure=False):
            time.sleep(0.25)
            return False, "still alive"

        with mock.patch.object(muxd, "_sweep_captured_tree", side_effect=slow_sweep):
            task = asyncio.create_task(muxd.terminate_session_off_loop(sess, timeout=1))
            await asyncio.sleep(0.05)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertIs(sess.pinned_kill_tree, tree)
        self.assertIs(sess.pty_job, job)
        job.close.assert_not_called()

    async def test_double_cancellation_still_restores_owner_tree(self):
        class Owner:
            name = "owner-double-cancel"
            owner = True
            owner_exit_confirmed = True
            dead = False
            child_pid = 4242

            def __init__(self):
                self._launch_claim = None
                self.claim_paths = []

            def kill(self, by_user=True):
                pass

        owner = Owner()
        tree = mock.MagicMock()
        sweep_started = threading.Event()
        sweep_finished = threading.Event()
        sweep_calls = {"count": 0}

        def slow_sweep(_tree, timeout, job=None, retain_on_failure=False):
            sweep_calls["count"] += 1
            sweep_started.set()
            time.sleep(0.25)
            sweep_finished.set()
            return False, "still alive"

        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(tree, "")
        ), mock.patch.object(muxd, "_sweep_captured_tree", side_effect=slow_sweep):
            task = asyncio.create_task(muxd.terminate_session_off_loop(owner, timeout=1))
            for _ in range(100):
                if sweep_started.is_set():
                    break
                await asyncio.sleep(0.01)
            self.assertTrue(sweep_started.is_set(), "the sweep must be in flight before cancelling")
            task.cancel()
            await asyncio.sleep(0.02)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertEqual(sweep_calls["count"], 1)
        self.assertTrue(sweep_finished.is_set(), "cancellation must await the shielded sweep to completion")
        self.assertIs(owner.pinned_kill_tree, tree)
        self.assertFalse(owner.dead)

    async def test_await_shielded_propagates_cancelled_underlying_future(self):
        fut = asyncio.get_running_loop().create_future()
        fut.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await asyncio.wait_for(muxd._await_shielded(fut), timeout=0.5)

    async def test_owner_underlying_sweep_cancellation_restores_retained_tree(self):
        class Owner:
            name = "owner-underlying-cancel"
            owner = True
            owner_exit_confirmed = True
            dead = False
            child_pid = 4244

            def __init__(self):
                self._launch_claim = None
                self.claim_paths = []

            def kill(self, by_user=True):
                pass

        owner = Owner()
        tree = mock.MagicMock()
        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(tree, "")
        ), mock.patch.object(
            muxd, "_await_shielded", side_effect=asyncio.CancelledError
        ):
            with self.assertRaises(asyncio.CancelledError):
                await muxd.terminate_session_off_loop(owner, timeout=1)
        self.assertIs(owner.pinned_kill_tree, tree)
        self.assertFalse(owner.dead)

    def test_real_terminate_child_tree_retains_surviving_descendant_for_retry(self):
        import muxrun

        class FakeDesc:
            def __init__(self, pid):
                self.pid = pid
                self.alive = True
                self.calls = 0
                self.closed = False

            def poll(self):
                return None if self.alive else 0

            def terminate(self):
                self.calls += 1
                if self.calls >= 2:
                    self.alive = False

            def wait(self, timeout=None):
                return 0 if not self.alive else None

            def close(self):
                self.closed = True

        class FakeChild(muxrun.AttachedChild):
            def __init__(self):
                self.pid = 100
                self.returncode = None
                self.alive = True
                self._pending_descendants = []
                self.tree_stop_error = ""
                self.tree_stop_in_progress = False
                self.closed = False

            def poll(self):
                return None if self.alive else 0

            def terminate(self):
                self.alive = False

            def wait(self, timeout=None):
                return None

            def close(self):
                self.closed = True

        child = FakeChild()
        desc = FakeDesc(200)
        with mock.patch.object(muxrun, "pin_verified_descendants", return_value=[desc]):
            first = muxrun.terminate_child_tree(child, timeout=0.1)
        self.assertFalse(first)
        self.assertEqual(0, child.poll(), "root exited during attempt 1")
        self.assertEqual([desc], child._pending_descendants, "surviving descendant remains pinned")
        second = muxrun.terminate_child_tree(child, timeout=0.1)
        self.assertTrue(second, "retry sweeps the retained survivor without recapturing")
        self.assertEqual(desc.calls, 2)
        self.assertTrue(desc.closed)

    def test_reader_eof_during_termination_does_not_close_restored_job_or_mark_dead(self):
        class Pty:
            def read(self, _n):
                raise RuntimeError("EOF")

        class Job:
            def __init__(self):
                self.closed = False

            def close(self):
                self.closed = True

        pty = Pty()
        job = Job()
        sess = muxd.Session.__new__(muxd.Session)
        sess.name = "eof-race"
        sess.pty = pty
        sess.dead = False
        sess.pty_job = job
        sess._pty_job_lock = threading.Lock()
        sess._termination_in_progress = True
        sess.stop_input_writer = lambda: (_ for _ in ()).throw(AssertionError("writer must not be stopped"))
        sess._reader(pty)
        self.assertFalse(sess.dead)
        self.assertIs(sess.pty, pty)
        self.assertIs(sess.pty_job, job)
        self.assertFalse(job.closed)

    async def test_pty_cancellation_restores_session_and_retains_job_and_tree(self):
        class FakeJob:
            def __init__(self):
                self.handle = 1234
                self.closed = False

            def terminate(self):
                return True

            def active_processes(self):
                return 0

            def close(self):
                self.closed = True

        class Pty:
            pid = 4242

            def terminate(self, force=True):
                return

        pty = Pty()
        job = FakeJob()
        tree = mock.MagicMock()
        sess = muxd.Session.__new__(muxd.Session)
        sess.name = "pty-cancel-sweep"
        sess.pty = pty
        sess.dead = False
        sess.user_killed = False
        sess.wq = queue.Queue()
        sess._launch_claim = None
        sess.claim_paths = []
        sess.pty_job = job
        sess.pty_containment = "job"
        sess.stop_input_writer = lambda: True

        def slow_sweep(_tree, timeout, job=None, retain_on_failure=False):
            time.sleep(0.2)
            return False, "still alive"

        with mock.patch.object(
            muxd, "_capture_process_tree", return_value=(tree, "")
        ), mock.patch.object(muxd, "_sweep_captured_tree", side_effect=slow_sweep):
            task = asyncio.create_task(muxd.terminate_session_off_loop(sess, timeout=1))
            await asyncio.sleep(0.05)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertIs(sess.pty, pty)
        self.assertFalse(sess.dead)
        self.assertIs(sess.pty_job, job)
        self.assertIs(sess.pinned_kill_tree, tree)
        self.assertFalse(job.closed)


if __name__ == "__main__":
    unittest.main()
