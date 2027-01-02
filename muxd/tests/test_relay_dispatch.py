"""HAR-41 / M10: one slow relay frame must not hold every other session's commands.

`async for raw in ws` in muxd used to run each inbound frame to completion before reading the next,
so session B's 800 KB `sb` attach, a stalled tee, or a 12 s kill delayed session A's input, watch,
resize and grid-take. Terminal OUTPUT kept flowing (its own task); commands did not.

Two layers:
  * RelayDispatcher unit tests - deterministic, fake handlers shaped like the real slow branches.
    They pin the ordering contract: same-session order, kill fence, create-before-input, rename
    join, exception containment, bounded lanes, drain-on-close, and the < 5 ms dispatch wait.
  * RelayLinkIntegration - a real muxd process against a fake relay. Session B's kill is slowed with
    the existing persistence-delay fault hook and an unsigned `i` frame to session A (refused at
    once under MUX_AUTHZ_MODE=enforce) is the probe: its round trip is "dispatch wait + nothing".
"""

import asyncio
import base64
import contextlib
import json
import os
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest import mock

import muxd

try:
    import websockets
except ImportError:  # pragma: no cover
    websockets = None

MUXD_PY = Path(__file__).resolve().parents[1] / "muxd.py"
REPO = MUXD_PY.parent
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def frame(t, s, **extra):
    return json.dumps({"t": t, "s": s, **extra})


def lanes_of(raw):
    return muxd.relay_frame_lanes(raw, [])


def p99(values):
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(len(ordered) * 0.99))]


class SerialLoopModel:
    """The pre-fix link loop: read a frame, await its handler, read the next. Kept only so the
    scenario below can show that it WOULD exceed the budget - the real before-number is the
    integration test run against unmodified muxd."""

    def __init__(self, handler, on_start):
        self.handler = handler
        self.on_start = on_start
        self.pending = []

    async def feed(self, frames):
        async def producer():
            for raw, delay in frames:
                self.pending.append((raw, time.perf_counter()))
                await asyncio.sleep(delay)
        task = asyncio.create_task(producer())
        handled = 0
        while handled < len(frames):
            if handled < len(self.pending):
                raw, received = self.pending[handled]
                self.on_start(raw, time.perf_counter() - received)
                await self.handler(raw)
                handled += 1
            else:
                await asyncio.sleep(0)
        await task


class RelayFrameLaneTests(unittest.TestCase):
    def test_session_frames_ride_their_own_lane(self):
        for t in ("i", "resize", "sb", "watch", "kill", "create", "redraw", "tail", "heal", "principal"):
            self.assertEqual(("s:alpha",), lanes_of(frame(t, "alpha")), t)

    def test_rename_rides_both_names_once(self):
        self.assertEqual(("s:alpha", "s:beta"), lanes_of(frame("rename", "alpha", to="beta")))
        self.assertEqual(("s:alpha",), lanes_of(frame("rename", "alpha", to="alpha")))
        self.assertEqual(("s:alpha",), lanes_of(frame("rename", "alpha", to="-bad")))

    def test_unnamed_and_unreadable_frames_ride_the_control_lane(self):
        for raw in (frame("list", ""), "not json", "[1,2]", json.dumps({"t": "i", "s": "-flag"}), b"\x01"):
            self.assertEqual((muxd.RELAY_CONTROL_LANE,), lanes_of(raw), raw)

    def test_binary_frame_rides_the_lane_of_its_slot(self):
        names = ["alpha", "beta"]
        raw = muxd.encode_host_binary("i", len(names), 1, b"x") if hasattr(muxd, "encode_host_binary") else None
        if raw is None:
            self.skipTest("no host binary encoder")
        self.assertEqual(("s:beta",), muxd.relay_frame_lanes(raw, names))


class RelayDispatcherTests(unittest.TestCase):
    def run_async(self, coro):
        return asyncio.run(coro)

    def test_slow_sb_on_one_session_does_not_delay_another_sessions_input(self):
        """(a) unit: B holds its lane for 400 ms + an executor stall; A's 200 input frames must start
        in < 5 ms p99. Also shows the old serial loop misses that budget on the same scenario."""
        async def scenario(dispatched):
            waits = {"s:a": [], "s:b": []}
            blocker_started = asyncio.Event()

            async def handler(raw):
                m = json.loads(raw)
                if m["t"] == "sb":
                    blocker_started.set()
                    # a replay: some loop-yielding work plus a blocking executor copy
                    await asyncio.get_running_loop().run_in_executor(None, time.sleep, 0.2)
                    await asyncio.sleep(0.2)
                else:
                    await asyncio.sleep(0)

            def on_start(lane, wait):
                waits[lane].append(wait)

            if dispatched:
                d = muxd.RelayDispatcher(handler, lanes_of, on_start=on_start)
                d.submit(frame("sb", "b"))
                await blocker_started.wait()
                for i in range(200):
                    d.submit(frame("i", "a", seq=i))
                    await asyncio.sleep(0.001)
                await d.close(grace=5)
            else:
                loop_model = SerialLoopModel(handler, lambda raw, wait: waits["s:" + json.loads(raw)["s"]].append(wait))
                feed = [(frame("sb", "b"), 0.0)] + [(frame("i", "a", seq=i), 0.001) for i in range(200)]
                await loop_model.feed(feed)
            return waits

        fixed = self.run_async(scenario(True))
        serial = self.run_async(scenario(False))
        fixed_p99 = p99(fixed["s:a"])
        serial_p99 = p99(serial["s:a"])
        print(f"\n[M10 unit] session A dispatch wait over {len(fixed['s:a'])} frames while B holds its lane ~400 ms: "
              f"dispatcher p99={fixed_p99 * 1000:.3f} ms max={max(fixed['s:a']) * 1000:.3f} ms "
              f"median={statistics.median(fixed['s:a']) * 1000:.3f} ms | old serial loop model p99={serial_p99 * 1000:.1f} ms")
        self.assertEqual(200, len(fixed["s:a"]))
        self.assertLess(fixed_p99, 0.005)
        self.assertGreater(serial_p99, 0.100, "the scenario must discriminate: the serial loop is expected to stall A")

    def test_dispatch_wait_timestamp_is_taken_before_frame_classification(self):
        """t_ws_recv must be stamped when submit enters, before _lanes_of parses the frame; otherwise
        a slow classifier would silently under-report the dispatch wait the HAR-41 proof measures."""
        async def scenario():
            waits = []

            def slow_lanes(raw):
                time.sleep(0.025)
                return lanes_of(raw)

            async def handler(raw):
                return None

            d = muxd.RelayDispatcher(handler, slow_lanes,
                                     on_start=lambda lane, wait: waits.append((lane, wait)))
            d.submit(frame("i", "a"))
            await d.close(grace=2)
            return waits

        waits = self.run_async(scenario())
        self.assertEqual(1, len(waits))
        self.assertEqual("s:a", waits[0][0])
        self.assertGreaterEqual(waits[0][1], 0.015,
                                "t_ws_recv must precede lane classification")

    def test_same_session_input_order_is_arrival_order_under_jitter(self):
        """(b) typed order is sacred, even when handlers take wildly different times and other
        sessions interleave."""
        async def scenario():
            seen = {"a": [], "b": []}

            async def handler(raw):
                m = json.loads(raw)
                n = m["seq"]
                await asyncio.sleep(0.002 if n % 7 == 0 else 0)
                if n % 5 == 0:
                    await asyncio.get_running_loop().run_in_executor(None, time.sleep, 0.001)
                seen[m["s"]].append(n)

            d = muxd.RelayDispatcher(handler, lanes_of)
            for i in range(300):
                d.submit(frame("i", "a", seq=i))
                d.submit(frame("i", "b", seq=i))
                if i % 17 == 0:
                    await asyncio.sleep(0)
            await d.close(grace=10)
            return seen

        seen = self.run_async(scenario())
        self.assertEqual(list(range(300)), seen["a"])
        self.assertEqual(list(range(300)), seen["b"])

    def test_resize_and_owner_frames_apply_in_arrival_order_with_input(self):
        async def scenario():
            applied = []

            async def handler(raw):
                m = json.loads(raw)
                await asyncio.sleep(0.003 if m["t"] == "resize" else 0)
                applied.append((m["t"], m["seq"]))

            d = muxd.RelayDispatcher(handler, lanes_of)
            kinds = ["resize", "i", "i", "resize", "i", "resize", "resize", "i"]
            for n, t in enumerate(kinds):
                d.submit(frame(t, "a", seq=n))
            await d.close(grace=5)
            return applied

        applied = self.run_async(scenario())
        self.assertEqual([n for n in range(8)], [seq for _t, seq in applied])

    def test_kill_fences_later_frames_of_that_session_but_not_other_sessions(self):
        """(c)"""
        async def scenario():
            sessions = {"a": object(), "b": object()}
            observed = []
            order = []

            async def handler(raw):
                m = json.loads(raw)
                order.append((m["t"], m["s"], "start"))
                if m["t"] == "kill":
                    await asyncio.sleep(0.15)       # a slow terminate, like remove_session's 12 s ceiling
                    sessions.pop(m["s"], None)
                else:
                    observed.append((m["s"], m["seq"], m["s"] in sessions))
                order.append((m["t"], m["s"], "end"))

            d = muxd.RelayDispatcher(handler, lanes_of)
            d.submit(frame("kill", "a"))
            for i in range(5):
                d.submit(frame("i", "a", seq=i))
            started = time.perf_counter()
            for i in range(5):
                d.submit(frame("i", "b", seq=i))
            await asyncio.sleep(0.02)
            other_done_in = time.perf_counter() - started
            b_done_during_kill = [o for o in observed if o[0] == "b"]
            await d.close(grace=5)
            return observed, b_done_during_kill, other_done_in, order

        observed, b_during, other_in, order = self.run_async(scenario())
        a_frames = [o for o in observed if o[0] == "a"]
        self.assertEqual(5, len(a_frames))
        self.assertTrue(all(present is False for _s, _n, present in a_frames),
                        "frames behind a kill must see the session gone")
        self.assertTrue(all(o[2] for o in observed if o[0] == "b"), "another session is untouched")
        self.assertEqual(5, len(b_during), "session b ran while a's kill was still in flight")
        self.assertLess(order.index(("kill", "a", "end")), order.index(("i", "a", "start")))

    def test_create_is_established_before_that_names_input_runs(self):
        """(d)"""
        async def scenario():
            sessions = set()
            results = []

            async def handler(raw):
                m = json.loads(raw)
                if m["t"] == "create":
                    await asyncio.sleep(0.1)   # ConPTY spawn + state_lock + manifest commit
                    sessions.add(m["s"])
                else:
                    results.append((m["s"], m["s"] in sessions))

            d = muxd.RelayDispatcher(handler, lanes_of)
            d.submit(frame("create", "fresh"))
            d.submit(frame("i", "fresh", seq=0))
            d.submit(frame("resize", "fresh", seq=1))
            d.submit(frame("i", "other", seq=2))     # a different name is not held by the create
            await asyncio.sleep(0.02)
            early = list(results)
            await d.close(grace=5)
            return early, results

        early, results = self.run_async(scenario())
        self.assertEqual([("other", False)], early, "only the other name ran while create was in flight")
        self.assertEqual([("other", False), ("fresh", True), ("fresh", True)], results)

    def test_rename_runs_alone_across_both_names_and_orders_around_them(self):
        async def scenario():
            log = []

            async def handler(raw):
                m = json.loads(raw)
                log.append((m["t"], m["s"], m.get("seq"), "start"))
                await asyncio.sleep(0.05 if m["t"] == "rename" else 0.01)
                log.append((m["t"], m["s"], m.get("seq"), "end"))

            d = muxd.RelayDispatcher(handler, lanes_of)
            d.submit(frame("i", "old", seq=1))
            d.submit(frame("i", "new", seq=2))
            d.submit(frame("rename", "old", to="new", seq=3))
            d.submit(frame("i", "old", seq=4))
            d.submit(frame("i", "new", seq=5))
            d.submit(frame("rename", "new", to="old", seq=6))
            d.submit(frame("i", "old", seq=7))
            await d.close(grace=5)
            return log

        log = self.run_async(scenario())
        def at(seq, edge):
            return next(i for i, row in enumerate(log) if row[2] == seq and row[3] == edge)
        self.assertLess(at(1, "end"), at(3, "start"))
        self.assertLess(at(2, "end"), at(3, "start"))
        for later in (4, 5):
            self.assertLess(at(3, "end"), at(later, "start"))
        self.assertLess(at(4, "end"), at(6, "start"))
        self.assertLess(at(5, "end"), at(6, "start"))
        self.assertLess(at(6, "end"), at(7, "start"))
        # nothing else is in flight while a rename runs
        for seq in (3, 6):
            inner = log[at(seq, "start") + 1:at(seq, "end")]
            self.assertEqual([], inner)

    def test_an_exception_costs_that_frame_only(self):
        async def scenario():
            ran = []

            async def handler(raw):
                m = json.loads(raw)
                if m.get("boom"):
                    raise ValueError("handler bug")
                ran.append((m["s"], m["seq"]))

            d = muxd.RelayDispatcher(handler, lanes_of)
            d.submit(frame("i", "a", seq=0))
            d.submit(frame("i", "a", seq=1, boom=True))
            d.submit(frame("i", "a", seq=2))
            d.submit(frame("i", "b", seq=3))
            await d.close(grace=5)
            return ran

        self.assertEqual([("a", 0), ("a", 2), ("b", 3)], self.run_async(scenario()))

    def test_a_wedged_session_cannot_starve_another_and_its_queue_is_bounded(self):
        async def scenario():
            gate = asyncio.Event()
            ran = []

            async def handler(raw):
                m = json.loads(raw)
                if m["s"] == "stuck":
                    await gate.wait()
                ran.append((m["s"], m["seq"]))

            d = muxd.RelayDispatcher(handler, lanes_of, lane_max=10)
            d.submit(frame("i", "stuck", seq=0))      # in flight (wedged on the gate)
            await asyncio.sleep(0)
            for i in range(1, 11):                    # 10 queued behind it: the bound
                d.submit(frame("i", "stuck", seq=i))
            overflowed = None
            try:
                d.submit(frame("i", "stuck", seq=99))
            except muxd.RelayDispatchOverflow as error:
                overflowed = str(error)
            for i in range(20):
                d.submit(frame("i", "free", seq=i))   # unaffected by the stuck lane's bound
                await asyncio.sleep(0)
            await asyncio.sleep(0.02)
            free_done = [r for r in ran if r[0] == "free"]
            gate.set()
            await d.close(grace=5)
            return overflowed, free_done, ran

        overflowed, free_done, ran = self.run_async(scenario())
        self.assertEqual("s:stuck", overflowed)
        self.assertEqual(20, len(free_done))
        self.assertEqual(11, len([r for r in ran if r[0] == "stuck"]), "accepted frames are never dropped")
        self.assertNotIn(("stuck", 99), ran)

    def test_instr_correlation_rides_the_input_lane_and_cannot_leak_across_sessions(self):
        """HAR-40: the relay sends `{t:'instr', s:<name>, rid}` so it shares the session's lane with
        that session's input (strict order), and a slow correlation frame for one session never holds
        another session's input. Keying it by name is what keeps two concurrent sessions from stealing
        each other's rid."""
        self.assertEqual(("s:alpha",), lanes_of(frame("instr", "alpha", rid="r1")))

        async def scenario():
            seen = []

            async def handler(raw):
                m = json.loads(raw)
                if m["t"] == "instr":
                    await asyncio.sleep(0.05)          # a slow correlation frame
                seen.append((m["t"], m["s"], m.get("rid")))

            d = muxd.RelayDispatcher(handler, lanes_of)
            d.submit(frame("instr", "a", rid="ra"))
            d.submit(frame("i", "a", rid="ra"))
            d.submit(frame("i", "b", rid="rb"))
            await d.close(grace=5)
            return seen

        seen = self.run_async(scenario())
        self.assertIn(("instr", "a", "ra"), seen)
        self.assertLess(seen.index(("instr", "a", "ra")), seen.index(("i", "a", "ra")),
                        "the rid frame must run before that session's input")
        self.assertLess(seen.index(("i", "b", "rb")), seen.index(("i", "a", "ra")),
                        "session b must not wait on session a's correlation frame")

    def test_byte_bound_applies_to_a_lane(self):
        async def scenario():
            gate = asyncio.Event()

            async def handler(raw):
                await gate.wait()

            d = muxd.RelayDispatcher(handler, lanes_of, lane_bytes=65536)
            big = frame("i", "a", d="x" * 40000)
            d.submit(big)
            await asyncio.sleep(0)                   # in flight, no longer queued
            d.submit(big)
            with self.assertRaises(muxd.RelayDispatchOverflow):
                d.submit(big)
            gate.set()
            await d.close(grace=5)

        self.run_async(scenario())

    def test_idle_dispatcher_holds_no_lane_state_or_tasks(self):
        async def scenario():
            async def handler(raw):
                return None

            d = muxd.RelayDispatcher(handler, lanes_of)
            before = len(asyncio.all_tasks())
            for i in range(50):
                d.submit(frame("i", "s%d" % (i % 5), seq=i))
            await asyncio.sleep(0.01)
            return d.lane_depths(), len(asyncio.all_tasks()) - before

        depths, extra_tasks = self.run_async(scenario())
        self.assertEqual({}, depths)
        self.assertEqual(0, extra_tasks)

    def test_close_lets_in_flight_work_finish_then_cancels_only_after_grace(self):
        async def scenario():
            finished = []

            async def handler(raw):
                m = json.loads(raw)
                await asyncio.sleep(m["secs"])
                finished.append(m["s"])

            d = muxd.RelayDispatcher(handler, lanes_of)
            d.submit(frame("kill", "slow", secs=0.1))
            d.submit(frame("i", "slow", secs=0))
            await d.close(grace=2)
            first = list(finished)

            d2 = muxd.RelayDispatcher(handler, lanes_of)
            d2.submit(frame("i", "hung", secs=30))
            started = time.perf_counter()
            await d2.close(grace=0.1)
            return first, finished, time.perf_counter() - started

        first, finished, cancel_after = self.run_async(scenario())
        self.assertEqual(["slow", "slow"], first)
        self.assertNotIn("hung", finished)
        self.assertLess(cancel_after, 2.0)


@contextlib.asynccontextmanager
async def isolated_muxd(prefix, capture_stdout=False, profile_env_extra=None, drop_env=(), **extra_env):
    """A private-profile muxd process connected to a fake relay. Yields a namespace with the relay
    socket (`ws`), the control port, the state dir, the persistence-fault file and a
    `dormant_mirror(name, key)` helper (a visible owner that closed: a cheap, ConPTY-free session).
    With capture_stdout=True, muxd's stdout (including MUX_INSTRUMENT records) goes to instr_log."""
    connected = asyncio.get_running_loop().create_future()
    finished = asyncio.Event()

    async def relay(ws):
        hello = json.loads(await ws.recv())
        if not connected.done():
            connected.set_result((ws, hello))
        await finished.wait()

    async with websockets.serve(relay, "127.0.0.1", 0, max_size=4 * 1024 * 1024) as listener:
        root = Path(tempfile.mkdtemp(prefix=prefix))
        profile_root = root / "profile"
        profile_root.mkdir()
        state = profile_root / "state"
        state.mkdir()
        control_port = _free_port()
        env_file = profile_root / "profile.env"
        env_file.write_text("\n".join(f"{k}={v}" for k, v in {
            "MUXD_STATE_ROOT": state,
            "MUXD_CONTROL_PORT": control_port,
            "MUXD_MUTEX_NAME": f"Local\\MuxM10-{control_port}",
            "MUXD_PRINCIPAL_REGISTRY": profile_root / "principal.dpapi",
            "MUXD_PRINCIPAL_INSTANCE_ID": f"m10-principal-{control_port}",
            "MUXD_HOST_IDENTITY": f"m10-host-{control_port}",
            "MUXD_RELAY_URLS": f"ws://127.0.0.1:{listener.sockets[0].getsockname()[1]}/host",
            "MUXD_TOKEN_SOURCE": "env:MUX_HOST_TOKEN",
            "MUXD_LAUNCH_CLAIM_ROOT": profile_root / "claims",
            "MUXD_TASK_NAME": f"MuxM10-{control_port}",
            "MUXD_RESTART_TASK_NAME": f"MuxM10Restart-{control_port}",
            "MUXD_WATCHDOG_TASK_NAME": f"MuxM10Watchdog-{control_port}",
            "MUXD_GUARDIAN_DISABLED": "1",
            "DEFAULT_CWD": root,
        }.items()), encoding="utf-8")
        if profile_env_extra:
            with env_file.open("a", encoding="utf-8") as stream:
                for key, value in profile_env_extra.items():
                    stream.write(f"\n{key}={value}")
        fault_file = root / "persist-fault.json"
        instr_log = root / "muxd.stdout.log"
        out_stream = open(instr_log, "wb", buffering=0) if capture_stdout else None
        env = dict(os.environ)
        for key in drop_env:
            env.pop(key, None)
        env.update(MUXD_PROFILE="m10-it", MUXD_RUNTIME_ROOT=str(profile_root / "runtime"),
                   MUXD_ENV_FILE=str(env_file), MUX_HOST_TOKEN="test-token", MUXCTL_AUTOSTART="0",
                   MUX_AUTHZ_MODE="enforce", MUXD_TEST_PERSIST_FAULT_FILE=str(fault_file))
        env.update(extra_env)
        if capture_stdout:
            env["PYTHONUNBUFFERED"] = "1"
        proc = subprocess.Popen([sys.executable, str(MUXD_PY), "--profile", "m10-it"], cwd=str(REPO), env=env,
                                stdout=out_stream if out_stream is not None else subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL,
                                creationflags=CREATE_NO_WINDOW)
        try:
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    raise AssertionError(f"isolated muxd exited: {proc.returncode}")
                try:
                    if (await _request_json(control_port, {"t": "info"}, timeout=1)).get("t") == "info":
                        break
                except Exception:
                    await asyncio.sleep(0.1)
            else:
                raise AssertionError("isolated muxd did not start")
            ws, _hello = await asyncio.wait_for(connected, 20)

            async def dormant_mirror(name, key):
                owner = await websockets.connect(f"ws://127.0.0.1:{control_port}", ping_interval=None)
                await owner.send(json.dumps({"t": "owner", "s": name, "cmd": "codex resume " + name,
                                             "ownerKey": key * 32}))
                ack = json.loads(await asyncio.wait_for(owner.recv(), 10))
                if ack.get("t") != "owner-ok":
                    raise AssertionError(ack)
                await owner.close()
                end = time.time() + 15
                while time.time() < end:
                    rows = (await _request_json(control_port, {"t": "ls"})).get("list", [])
                    row = next((r for r in rows if r["name"] == name), None)
                    if row is not None and not row.get("alive"):
                        return row
                    await asyncio.sleep(0.1)
                raise AssertionError(f"mirror {name} never went dormant")

            async def listing():
                return [r["name"] for r in (await _request_json(control_port, {"t": "ls"})).get("list", [])]

            yield types.SimpleNamespace(ws=ws, control_port=control_port, state=state, fault_file=fault_file,
                                        instr_log=instr_log if capture_stdout else None,
                                        dormant_mirror=dormant_mirror, listing=listing)
        finally:
            finished.set()
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=6)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=6)
            if out_stream is not None:
                try:
                    out_stream.close()
                except Exception:
                    pass
            shutil.rmtree(root, ignore_errors=True)


@unittest.skipIf(websockets is None, "websockets package is required")
@unittest.skipIf(os.name != "nt", "muxd ConPTY integration tests require Windows")
class RelayLinkIntegration(unittest.TestCase):
    """The real link loop. Run against unmodified muxd this is the RED number: A's probe waits out
    B's stalled kill. After the fix the same probe answers in tens of milliseconds."""

    STALL_MS = 1600

    def test_stalled_kill_on_one_session_does_not_delay_another_sessions_frames(self):
        async def scenario():
            async with isolated_muxd("muxd-m10-") as mux:
                ws, fault_file = mux.ws, mux.fault_file
                await mux.dormant_mirror("m10-a", "a")
                row_b = await mux.dormant_mirror("m10-b", "b")

                replies = {}
                sent = {}

                async def reader():
                    try:
                        async for raw in ws:
                            m = json.loads(raw)
                            replies[m.get("channelId") or m.get("rid") or m.get("t")] = (time.perf_counter(), m)
                    except Exception:
                        pass
                read_task = asyncio.create_task(reader())

                async def probe_roundtrip(tag, timeout=15):
                    sent[tag] = time.perf_counter()
                    await ws.send(json.dumps({"t": "i", "s": "m10-a", "d": "eA==", "channelId": tag}))
                    end = time.perf_counter() + timeout
                    while tag not in replies:
                        if time.perf_counter() > end:
                            self.fail(f"probe {tag} never answered")
                        await asyncio.sleep(0.001)
                    return replies[tag][0] - sent[tag]

                idle = [await probe_roundtrip(f"idle-{i}") for i in range(10)]
                self.assertEqual("err", replies["idle-0"][1].get("t"), replies["idle-0"][1])

                fault_file.write_text(json.dumps({"file": "sessions.json", "stage": "before_write",
                                                  "delayMs": self.STALL_MS, "fail": False}), encoding="utf-8")
                kill_sent = time.perf_counter()
                await ws.send(json.dumps({"t": "kill", "s": "m10-b", "rid": "stall-kill",
                                          "sessionId": row_b.get("sessionId", ""),
                                          "generationId": row_b["generationId"]}))
                await asyncio.sleep(0.15)                 # the kill is now inside its stalled persistence
                stalled = []
                for i in range(20):
                    stalled.append(await probe_roundtrip(f"stalled-{i}"))
                    await asyncio.sleep(0.02)
                end = time.perf_counter() + 20
                while "stall-kill" not in replies and time.perf_counter() < end:
                    await asyncio.sleep(0.01)
                kill_took = replies["stall-kill"][0] - kill_sent if "stall-kill" in replies else None
                read_task.cancel()
                return idle, stalled, kill_took

        idle, stalled, kill_took = asyncio.run(scenario())
        print(f"\n[M10 live-process] idle probe median={statistics.median(idle) * 1000:.1f} ms max={max(idle) * 1000:.1f} ms; "
              f"during B's stalled kill (kill reply took {kill_took!r} s) A probe max={max(stalled) * 1000:.1f} ms "
              f"median={statistics.median(stalled) * 1000:.1f} ms")
        self.assertIsNotNone(kill_took)
        self.assertGreater(kill_took, self.STALL_MS / 1000 * 0.8, "the fault must really have stalled B's kill")
        self.assertLess(max(stalled), 0.25, "session A's frames waited behind session B's stalled kill")

    def test_large_attach_on_one_session_does_not_delay_another_sessions_commands(self):
        """Real link loop: session B owns 800 KB of scrollback and its `sb` attach replies are
        ~800 KB snapshots. Instrumented muxd must still start session A's frames in < 5 ms p99 and
        answer them well inside the 250 ms mobile budget while B replays. B's attach requests and
        A's probes are pipelined without waiting for replies, and the test asserts an A probe
        actually completed while a B attach was still in flight."""
        async def scenario():
            async with isolated_muxd("muxd-m10-attach-", capture_stdout=True,
                                    MUX_INSTRUMENT="1") as mux:
                ws = mux.ws
                await mux.dormant_mirror("m10-a", "a")
                owner_b = await websockets.connect(f"ws://127.0.0.1:{mux.control_port}",
                                                   ping_interval=None)
                read_task = None
                try:
                    await owner_b.send(json.dumps({
                        "t": "owner", "s": "m10-b", "cmd": "codex resume m10-b", "ownerKey": "b" * 32,
                        "cols": 120, "rows": 40, "stream": True, "watchAck": True,
                    }))
                    ack = json.loads(await asyncio.wait_for(owner_b.recv(), 10))
                    self.assertEqual("owner-ok", ack.get("t"), ack)
                    chunk = b"x" * 50000
                    left = 800000
                    while left > 0:
                        part = chunk if left >= len(chunk) else b"x" * left
                        await owner_b.send(json.dumps({"t": "o", "d": base64.b64encode(part).decode()}))
                        left -= len(part)
                        await asyncio.sleep(0.005)
                    await asyncio.sleep(0.2)

                    replies = {}
                    sent = {}
                    attach_decoded = []

                    async def reader():
                        try:
                            async for raw in ws:
                                m = json.loads(raw)
                                key = m.get("channelId") or m.get("rid") or m.get("t")
                                replies[key] = (time.perf_counter(), m)
                                if m.get("t") == "sb":
                                    attach_decoded.append(len(base64.b64decode(m.get("d", ""))))
                        except Exception:
                            pass

                    read_task = asyncio.create_task(reader())

                    def read_waits(offset):
                        path = Path(mux.instr_log)
                        if not path.exists():
                            return []
                        text = path.read_bytes()[offset:].decode("utf-8", errors="replace")
                        lines = text.splitlines()
                        if text and not text.endswith("\n"):
                            lines = lines[:-1]     # ignore a line still being flushed by the child
                        waits = []
                        for line in lines:
                            if not line.startswith("INSTR "):
                                continue
                            try:
                                record = json.loads(line[6:])
                            except Exception:
                                continue
                            if record.get("path") == "dispatch" and record.get("lane") == "s:m10-a":
                                waits.append(record.get("waitMs"))
                        return waits

                    async def poll_waits(offset, want, timeout=5.0):
                        end = time.perf_counter() + timeout
                        while time.perf_counter() < end:
                            waits = read_waits(offset)
                            if len(waits) >= want:
                                return waits
                            await asyncio.sleep(0.01)
                        return read_waits(offset)

                    async def probe(tag, timeout=15):
                        start = time.perf_counter()
                        sent[tag] = start
                        await ws.send(json.dumps({"t": "i", "s": "m10-a", "d": "eA==", "channelId": tag}))
                        end = start + timeout
                        while tag not in replies:
                            if time.perf_counter() > end:
                                self.fail("probe timeout " + tag)
                            await asyncio.sleep(0.001)
                        return (replies[tag][0] - start) * 1000.0

                    for i in range(5):
                        await probe(f"warm-{i}")
                    warm_waits = await poll_waits(0, 5)
                    self.assertEqual(5, len(warm_waits),
                                     "warmup dispatch records must flush before the attach offset")
                    instr_offset = Path(mux.instr_log).stat().st_size

                    # Queue eight 800 KB attach requests on B's lane without waiting for their replies,
                    # then probe A one at a time so its own lane never queues behind another A frame.
                    sb_rids = []
                    for i in range(8):
                        rid = f"attach-sb-{i}"
                        await ws.send(json.dumps({"t": "sb", "s": "m10-b", "rid": rid, "max": 800000}))
                        sb_rids.append(rid)
                    probe_tags = []
                    stalled = []
                    for i in range(25):
                        tag = f"attach-{i}"
                        stalled.append(await probe(tag))
                        probe_tags.append(tag)
                        await asyncio.sleep(0.01)

                    end = time.perf_counter() + 25
                    while time.perf_counter() < end:
                        if all(rid in replies for rid in sb_rids):
                            break
                        await asyncio.sleep(0.005)
                    self.assertTrue(all(rid in replies for rid in sb_rids), "sb attach reply missing")
                    overlap = any(replies[tag][0] < replies[rid][0]
                                  for tag in probe_tags for rid in sb_rids)
                    self.assertTrue(overlap,
                                    "at least one A probe must complete while a B 800KB attach is in flight")

                    waits = await poll_waits(instr_offset, 25)
                    return stalled, overlap, min(attach_decoded) if attach_decoded else 0, waits
                finally:
                    if read_task is not None:
                        read_task.cancel()
                    try:
                        await owner_b.close()
                    except Exception:
                        pass

        stalled, overlap, attach_decoded, waits = asyncio.run(scenario())
        p99_wait = p99(waits) if waits else float("inf")
        ordered_stalled = sorted(stalled)
        p95_stalled = ordered_stalled[min(len(ordered_stalled) - 1, int(len(ordered_stalled) * 0.95))]
        print(f"\n[M10 attach 800KB] B attach decoded={attach_decoded} bytes overlap={overlap}; "
              f"A probe max={max(stalled):.1f} ms p95={p95_stalled:.1f} ms; "
              f"A INSTR dispatch wait n={len(waits)} p99={p99_wait:.3f} ms "
              f"max={(max(waits) if waits else float('nan')):.3f} ms")
        self.assertTrue(overlap, "the proof must exercise concurrent attach and probe traffic")
        self.assertGreaterEqual(attach_decoded, 700000, "session B's attach replies must carry the 800 KB snapshot")
        self.assertEqual(len(waits), 25, "instrumented muxd must emit exactly A's 25 attach-phase dispatch records")
        self.assertLess(p99_wait, 5.0, "A dispatch wait p99 must stay under 5 ms while B echoes 800 KB")
        self.assertLess(max(stalled), 250.0, "A's round trips must stay well inside the 250 ms mobile budget")

    def test_instrument_flag_loads_from_profile_env_file_when_process_env_absent(self):
        """HAR-40: production muxd.env carries MUX_INSTRUMENT=1, but production pythonw stdout is not
        captured. muxd must read the flag from the profile env file when the process environment is
        silent and write INSTR records to its dedicated log file."""
        async def scenario():
            async with isolated_muxd("muxd-instr-env-", drop_env=("MUX_INSTRUMENT",),
                                    profile_env_extra={"MUX_INSTRUMENT": "1"}) as mux:
                await mux.dormant_mirror("m10-a", "a")
                await mux.ws.send(json.dumps({"t": "i", "s": "m10-a", "d": "eA==", "channelId": "probe"}))
                log_path = mux.state / "muxd.instr.log"
                end = time.perf_counter() + 5
                found = []
                while time.perf_counter() < end:
                    if log_path.exists():
                        found = []
                        for line in log_path.read_text(encoding="utf-8", errors="replace").splitlines():
                            if not line.startswith("INSTR "):
                                continue
                            try:
                                record = json.loads(line[6:])
                            except json.JSONDecodeError:
                                continue
                            if isinstance(record, dict):
                                found.append(record)
                        if any(record.get("path") == "dispatch" for record in found):
                            break
                    await asyncio.sleep(0.01)
                return found

        records = asyncio.run(scenario())
        self.assertTrue(records, "muxd must emit INSTR records when MUX_INSTRUMENT is set in the profile env file")
        self.assertTrue(any(record.get("path") == "dispatch" for record in records), records)

    def test_rename_save_cannot_clobber_a_concurrent_kill_or_create(self):
        """PR #9 review (secondary): rename_session saves a candidate dict while a kill of another
        session is racing it on a different lane. The manifest on disk and the live list must agree
        afterwards: rename applied, kill applied, the bystander untouched - no stale snapshot may bring
        the killed session back or revert the rename."""
        async def scenario():
            async with isolated_muxd("muxd-m10-rename-") as mux:
                ws = mux.ws
                await mux.dormant_mirror("m10-old", "a")
                row_victim = await mux.dormant_mirror("m10-victim", "b")
                await mux.dormant_mirror("m10-bystander", "c")
                # Hold the rename's manifest write open so the kill is genuinely racing it.
                mux.fault_file.write_text(json.dumps({"file": "sessions.json", "stage": "before_write",
                                                      "delayMs": 1200, "fail": False}), encoding="utf-8")
                rename_sent = time.monotonic()
                await ws.send(json.dumps({"t": "rename", "s": "m10-old", "to": "m10-new"}))
                await asyncio.sleep(0.2)
                await ws.send(json.dumps({"t": "kill", "s": "m10-victim", "rid": "race-kill",
                                          "sessionId": row_victim.get("sessionId", ""),
                                          "generationId": row_victim["generationId"]}))
                end = time.monotonic() + 20
                names = await mux.listing()
                while time.monotonic() < end and ("m10-victim" in names or "m10-new" not in names):
                    await asyncio.sleep(0.1)
                    names = await mux.listing()
                settled_after = time.monotonic() - rename_sent
                await asyncio.sleep(0.5)                    # let the last manifest write land
                on_disk = json.loads((mux.state / "sessions.json").read_text(encoding="utf-8"))
                disk_names = sorted((on_disk.get("sessions") or on_disk).keys()) if isinstance(on_disk, dict) else []
                return sorted(await mux.listing()), disk_names, settled_after

        live, disk, settled_after = asyncio.run(scenario())
        print(f"\n[M10 rename race] live={live} disk={disk} settled {settled_after:.2f}s after the rename")
        self.assertGreater(settled_after, 1.0, "the rename's save must really have been held open")
        self.assertEqual(["m10-bystander", "m10-new"], live)
        self.assertEqual(live, [n for n in disk if n.startswith("m10-")])


def _free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


async def _request_json(port, payload, timeout=8):
    async with websockets.connect(f"ws://127.0.0.1:{port}", open_timeout=timeout, close_timeout=1,
                                  ping_interval=None) as ws:
        await ws.send(json.dumps(payload))
        return json.loads(await asyncio.wait_for(ws.recv(), timeout))




@unittest.skipIf(os.name != "nt", "DPAPI registry requires Windows")
class PrincipalRegistrationConcurrencyTests(unittest.TestCase):
    """PR #9 review: lanes run `register_principal_pem` in executors concurrently, where the old
    serial loop ran them one at a time. Every registration shares the endpoint dicts and the registry
    file, so the registry layer itself must be safe under that concurrency."""

    LANES = 8
    ROUNDS = 5

    @staticmethod
    def pem():
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric import ec
        private = ec.generate_private_key(ec.SECP256R1())
        return private.public_key().public_bytes(
            serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode("ascii")

    def fire(self, endpoint, path, serialize=False):
        """The reviewer's harness: a RelayDispatcher with one lane per session, each frame doing
        run_in_executor(register_principal_pem). Returns (errors, grants)."""
        host_input_intent = muxd.host_input_intent
        pems = {(lane, rnd): self.pem() for lane in range(self.LANES) for rnd in range(self.ROUNDS)}

        async def scenario():
            errors, grants = [], []
            gate = asyncio.Lock() if serialize else None

            async def handler(raw):
                m = json.loads(raw)
                call = lambda: host_input_intent.register_principal_pem(
                    pems[(m["lane"], m["rnd"])], "principal-%d" % m["lane"], "key-%d" % m["rnd"],
                    "session-%d" % m["lane"], endpoint, path)
                try:
                    if gate is not None:
                        async with gate:
                            grants.append(await asyncio.get_running_loop().run_in_executor(None, call))
                    else:
                        grants.append(await asyncio.get_running_loop().run_in_executor(None, call))
                except Exception as error:
                    errors.append(error)

            d = muxd.RelayDispatcher(handler, lanes_of)
            for rnd in range(self.ROUNDS):
                for lane in range(self.LANES):
                    d.submit(frame("principal", "lane%d" % lane, op="register", lane=lane, rnd=rnd))
            await d.close(grace=60)
            return errors, grants

        return asyncio.run(scenario())

    def test_concurrent_registrations_from_distinct_lanes_all_succeed_with_a_consistent_registry(self):
        host_input_intent = muxd.host_input_intent
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, "principals.dpapi")
            endpoint = host_input_intent.PrincipalEndpoint(instance_id="mux-concurrent")
            errors, grants = self.fire(endpoint, path)
            print(f"\n[M10 principal race] {self.LANES} lanes x {self.ROUNDS} rounds: "
                  f"{len(errors)} failures / {self.LANES * self.ROUNDS} ({sorted({type(e).__name__ for e in errors})})")
            self.assertEqual([], [repr(e) for e in errors])
            self.assertEqual(self.LANES * self.ROUNDS, len(grants))
            loaded = host_input_intent.load_principal_endpoint(path)
            self.assertEqual("mux-concurrent", loaded.instance_id)
            for lane in range(self.LANES):
                for rnd in range(self.ROUNDS):
                    ident = ("principal-%d" % lane, "key-%d" % rnd, "session-%d" % lane)
                    self.assertIsNotNone(loaded.lookup(*ident)["grant"], ident)
                    self.assertIsNotNone(endpoint.lookup(*ident)["grant"], ident)
            self.assertEqual([], [n for n in os.listdir(root) if n != "principals.dpapi"],
                             "no temp file may be left behind")

    def test_concurrent_registrations_of_the_same_principal_key_cannot_swap_the_key(self):
        """TOCTOU on principal-key-in-use: two lanes race to bind DIFFERENT keys to one (principal,
        key id); exactly one wins and the other is refused, never both."""
        host_input_intent = muxd.host_input_intent
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, "principals.dpapi")
            endpoint = host_input_intent.PrincipalEndpoint(instance_id="mux-toctou")
            pems = [self.pem() for _ in range(8)]

            async def scenario():
                results = []

                async def handler(raw):
                    m = json.loads(raw)
                    try:
                        await asyncio.get_running_loop().run_in_executor(
                            None, lambda: host_input_intent.register_principal_pem(
                                pems[m["n"]], "shared", "kid", "session-%d" % m["n"], endpoint, path))
                        results.append(("ok", m["n"]))
                    except host_input_intent.PrincipalRegistrationError as error:
                        results.append((error.code, m["n"]))

                d = muxd.RelayDispatcher(handler, lanes_of)
                for n in range(8):
                    d.submit(frame("principal", "lane%d" % n, op="register", n=n))
                await d.close(grace=60)
                return results

            for _round in range(3):
                endpoint = host_input_intent.PrincipalEndpoint(instance_id="mux-toctou")
                if os.path.exists(path):
                    os.remove(path)
                results = asyncio.run(scenario())
                self.assertEqual(1, len([r for r in results if r[0] == "ok"]), results)
                self.assertEqual(7, len([r for r in results if r[0] == "principal-key-in-use"]), results)

    def test_a_failed_registry_write_leaves_the_live_endpoint_unchanged(self):
        host_input_intent = muxd.host_input_intent
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, "principals.dpapi")
            endpoint = host_input_intent.PrincipalEndpoint(instance_id="mux-rollback")
            first = self.pem()
            host_input_intent.register_principal_pem(first, "p", "k1", "s1", endpoint, path)
            before = {ident: sorted(rec["sessions"]) for ident, rec in endpoint.snapshot_principals().items()}
            with open(path, "rb") as stream:
                disk_before = stream.read()

            for failure in ("replace", "dpapi"):
                target = (mock.patch.object(host_input_intent.os, "replace", side_effect=OSError("disk full"))
                          if failure == "replace"
                          else mock.patch.object(host_input_intent, "_dpapi", side_effect=OSError("dpapi down")))
                with target, self.assertRaises(OSError):
                    host_input_intent.register_principal_pem(self.pem(), "p2", "k2", "s2", endpoint, path)
                with target, self.assertRaises(OSError):   # same principal/key, extra session grant
                    host_input_intent.register_principal_pem(first, "p", "k1", "s-extra", endpoint, path)

                self.assertEqual(before, {ident: sorted(rec["sessions"])
                                          for ident, rec in endpoint.snapshot_principals().items()}, failure)
                self.assertIsNone(endpoint.lookup("p2", "k2", "s2"))
                self.assertIsNone(endpoint.lookup("p", "k1", "s-extra")["grant"])
                with open(path, "rb") as stream:
                    self.assertEqual(disk_before, stream.read(), "the registry file is untouched")
                self.assertEqual(["principals.dpapi"], os.listdir(root), "no temp file left behind")

            # and the endpoint is still usable afterwards
            host_input_intent.register_principal_pem(self.pem(), "p2", "k2", "s2", endpoint, path)
            self.assertIsNotNone(endpoint.lookup("p2", "k2", "s2")["grant"])

    def test_readers_see_a_consistent_endpoint_while_registrations_run(self):
        """lookup()/summary() run on the event loop; they must never trip on a dict that a lane's
        executor thread is growing ('dictionary changed size during iteration')."""
        import threading
        host_input_intent = muxd.host_input_intent
        endpoint = host_input_intent.PrincipalEndpoint(instance_id="mux-readers")
        stop = threading.Event()
        failures = []

        def reader():
            while not stop.is_set():
                try:
                    endpoint.summary()
                    endpoint.snapshot_principals()
                    endpoint.lookup("p0", "k", "s0")
                except Exception as error:   # pragma: no cover - the failure being guarded
                    failures.append(error)
                    return

        threads = [threading.Thread(target=reader) for _ in range(4)]
        for t in threads:
            t.start()
        try:
            key = self.pem()
            public = muxd.host_input_intent.serialization.load_pem_public_key(key.encode("ascii"))
            for n in range(3000):
                endpoint.register("p%d" % (n % 50), "k", public, session_uuid="s%d" % n, roles=("drive",))
        finally:
            stop.set()
            for t in threads:
                t.join()
        self.assertEqual([], failures)


if __name__ == "__main__":
    unittest.main()
