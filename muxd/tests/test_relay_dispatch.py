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
import json
import os
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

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


@unittest.skipIf(websockets is None, "websockets package is required")
@unittest.skipIf(os.name != "nt", "muxd ConPTY integration tests require Windows")
class RelayLinkIntegration(unittest.TestCase):
    """The real link loop. Run against unmodified muxd this is the RED number: A's probe waits out
    B's stalled kill. After the fix the same probe answers in tens of milliseconds."""

    STALL_MS = 1600

    def test_stalled_kill_on_one_session_does_not_delay_another_sessions_frames(self):
        async def scenario():
            connected = asyncio.get_running_loop().create_future()
            finished = asyncio.Event()

            async def relay(ws):
                hello = json.loads(await ws.recv())
                if not connected.done():
                    connected.set_result((ws, hello))
                await finished.wait()

            async with websockets.serve(relay, "127.0.0.1", 0) as listener:
                root = Path(tempfile.mkdtemp(prefix="muxd-m10-"))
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
                fault_file = root / "persist-fault.json"
                env = dict(os.environ)
                env.update(MUXD_PROFILE="m10-it", MUXD_RUNTIME_ROOT=str(profile_root / "runtime"),
                           MUXD_ENV_FILE=str(env_file), MUX_HOST_TOKEN="test-token", MUXCTL_AUTOSTART="0",
                           MUX_AUTHZ_MODE="enforce", MUXD_TEST_PERSIST_FAULT_FILE=str(fault_file))
                proc = subprocess.Popen([sys.executable, str(MUXD_PY), "--profile", "m10-it"], cwd=str(REPO), env=env,
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                        creationflags=CREATE_NO_WINDOW)
                try:
                    deadline = time.monotonic() + 20
                    while time.monotonic() < deadline:
                        if proc.poll() is not None:
                            self.fail(f"isolated muxd exited: {proc.returncode}")
                        try:
                            if (await _request_json(control_port, {"t": "info"}, timeout=1)).get("t") == "info":
                                break
                        except Exception:
                            await asyncio.sleep(0.1)
                    else:
                        self.fail("isolated muxd did not start")
                    ws, _hello = await asyncio.wait_for(connected, 20)

                    async def dormant_mirror(name, key):
                        owner = await websockets.connect(f"ws://127.0.0.1:{control_port}", ping_interval=None)
                        await owner.send(json.dumps({"t": "owner", "s": name, "cmd": "codex resume " + name,
                                                     "ownerKey": key * 32}))
                        ack = json.loads(await asyncio.wait_for(owner.recv(), 10))
                        self.assertEqual("owner-ok", ack.get("t"), ack)
                        await owner.close()
                        end = time.time() + 15
                        while time.time() < end:
                            rows = (await _request_json(control_port, {"t": "ls"})).get("list", [])
                            row = next((r for r in rows if r["name"] == name), None)
                            if row is not None and not row.get("alive"):
                                return row
                            await asyncio.sleep(0.1)
                        self.fail(f"mirror {name} never went dormant")

                    row_a = await dormant_mirror("m10-a", "a")
                    row_b = await dormant_mirror("m10-b", "b")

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

                    async def probe(tag):
                        sent[tag] = time.perf_counter()
                        await ws.send(json.dumps({"t": "i", "s": "m10-a", "d": "eA==", "channelId": tag}))

                    async def probe_roundtrip(tag, timeout=15):
                        await probe(tag)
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
                finally:
                    finished.set()
                    if proc.poll() is None:
                        proc.terminate()
                        try:
                            proc.wait(timeout=6)
                        except subprocess.TimeoutExpired:
                            proc.kill()
                            proc.wait(timeout=6)
                    shutil.rmtree(root, ignore_errors=True)

        idle, stalled, kill_took = asyncio.run(scenario())
        print(f"\n[M10 live-process] idle probe median={statistics.median(idle) * 1000:.1f} ms max={max(idle) * 1000:.1f} ms; "
              f"during B's stalled kill (kill reply took {kill_took!r} s) A probe max={max(stalled) * 1000:.1f} ms "
              f"median={statistics.median(stalled) * 1000:.1f} ms")
        self.assertIsNotNone(kill_took)
        self.assertGreater(kill_took, self.STALL_MS / 1000 * 0.8, "the fault must really have stalled B's kill")
        self.assertLess(max(stalled), 0.25, "session A's frames waited behind session B's stalled kill")


def _free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


async def _request_json(port, payload, timeout=8):
    async with websockets.connect(f"ws://127.0.0.1:{port}", open_timeout=timeout, close_timeout=1,
                                  ping_interval=None) as ws:
        await ws.send(json.dumps(payload))
        return json.loads(await asyncio.wait_for(ws.recv(), timeout))


if __name__ == "__main__":
    unittest.main()
