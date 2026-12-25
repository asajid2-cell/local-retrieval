"""Lever 2 + the idle-spin guard: the flush pump ships a lone echo the moment it arrives, and while
idle it must SLEEP on its event — not spin.

The old flush_out slept a flat 12ms every iteration (rounded up to the Windows ~15.6ms timer). The
wake-driven replacement waited `asyncio.wait_for(wake.wait(), 0.004)`; on Windows that 4ms timeout is
shorter than one timer tick, so it is treated as already expired and the pump returns immediately
every iteration, burning a full CPU core while idle. The idle wait is now FLUSH_IDLE_WINDOW (250ms).

These tests drive the REAL `muxd.flush_output_loop` against a live asyncio loop with a stand-in
session (no PTY needed): a lone chunk ships immediately via the wake, a burst coalesces, a reader
thread's wake reaches the loop, and an idle pump performs only a handful of drain passes (a spinning
pump would do thousands).
"""
import asyncio
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import muxd  # noqa: E402

# The idle window is 250ms; a received wake that ships well inside this budget was carried by the
# event, not by the timeout expiring. Generous enough not to flake on a loaded box.
WAKE_BUDGET = 0.1


class FakeSession:
    """Just the surface flush_output_loop touches: a pending buffer, a drain, a wake event, a name."""

    def __init__(self, name, loop):
        self.name = name
        self.loop = loop
        self.pending = bytearray()
        self.wake = None
        self.local = set()
        self.watched = True
        self.drains = 0

    def feed(self, data: bytes):
        self.pending += data
        self.wake_pump()

    def drain(self):
        self.drains += 1
        if not self.pending:
            return None
        chunk = bytes(self.pending)
        self.pending = bytearray()
        return chunk

    def wake_pump(self):
        ev = self.wake
        if ev is None:
            return
        try:
            self.loop.call_soon_threadsafe(ev.set)
        except Exception:
            pass


def start_pump(sessions):
    """Bind the session wakes the way flush_out does and start the production pump."""
    wake = asyncio.Event()
    for s in sessions.values():
        s.wake = wake
    outq = asyncio.Queue()
    pump = asyncio.create_task(muxd.flush_output_loop(sessions, wake, outq))
    return wake, outq, pump


async def stop_pump(pump):
    pump.cancel()
    await asyncio.gather(pump, return_exceptions=True)


def test_a_lone_echo_ships_far_under_the_old_tick():
    async def scenario():
        loop = asyncio.get_running_loop()
        s = FakeSession('solo', loop)
        _wake, outq, pump = start_pump({s.name: s})
        await asyncio.sleep(0.02)              # let the pump settle into its wait
        t0 = time.monotonic()
        s.feed(b'T123;')
        frame = await asyncio.wait_for(outq.get(), 0.5)
        latency = time.monotonic() - t0
        await stop_pump(pump)
        return latency, frame

    latency, frame = asyncio.run(scenario())
    assert frame == ('o', 'solo', b'T123;')
    # The wake path, not the 250ms idle window, must carry it.
    assert latency < WAKE_BUDGET, f'echo took {latency*1000:.1f}ms — the wake did not fire'


def test_a_session_created_after_start_ships_its_first_output_promptly():
    # A session created while the pump is already waiting gets the shared wake BOUND AT CREATION.
    # If it arrived with wake=None and only got bound on the pump's next pass, its first output
    # would sit out the whole idle window.
    async def scenario():
        loop = asyncio.get_running_loop()
        sessions = {}
        wake, outq, pump = start_pump(sessions)
        await asyncio.sleep(0.02)
        s = FakeSession('late', loop)
        s.wake = wake                       # flush_wake assigned at session creation
        sessions[s.name] = s
        t0 = time.monotonic()
        s.feed(b'first')
        frame = await asyncio.wait_for(outq.get(), 0.5)
        latency = time.monotonic() - t0
        await stop_pump(pump)
        return latency, frame

    latency, frame = asyncio.run(scenario())
    assert frame == ('o', 'late', b'first')
    assert latency < WAKE_BUDGET, f'first output of a new session took {latency*1000:.1f}ms'


def test_a_burst_inside_the_window_still_coalesces():
    async def scenario():
        loop = asyncio.get_running_loop()
        s = FakeSession('burst', loop)
        _wake, outq, pump = start_pump({s.name: s})
        await asyncio.sleep(0.02)
        # Ten tiny writes inside one burst window: the first ships at once, the rest merge.
        for _i in range(10):
            s.feed(b'x')
            await asyncio.sleep(0.0002)
        shipped = []
        while not outq.empty():
            shipped.append(outq.get_nowait())
        await asyncio.sleep(0.05)
        while not outq.empty():
            shipped.append(outq.get_nowait())
        await stop_pump(pump)
        return shipped

    shipped = asyncio.run(scenario())
    total = b''.join(c for _, _, c in shipped)
    assert total == b'x' * 10, 'the burst lost or duplicated bytes'
    assert len(shipped) < 10, f'the burst was not coalesced at all: {len(shipped)} frames for 10 writes'


def test_the_wake_is_honoured_from_a_reader_thread():
    # The real caller is Session._reader, a plain threading.Thread. Prove call_soon_threadsafe wakes
    # the loop-thread pump — that is the whole mechanism this lever depends on.

    async def scenario():
        loop = asyncio.get_running_loop()
        s = FakeSession('thread', loop)
        _wake, outq, pump = start_pump({s.name: s})
        await asyncio.sleep(0.02)

        def reader():
            s.feed(b'from-thread')

        t0 = time.monotonic()
        threading.Thread(target=reader, daemon=True).start()
        frame = await asyncio.wait_for(outq.get(), 0.5)
        latency = time.monotonic() - t0
        await stop_pump(pump)
        return frame, latency

    frame, latency = asyncio.run(scenario())
    assert frame == ('o', 'thread', b'from-thread')
    assert latency < WAKE_BUDGET, f'thread wake took {latency*1000:.1f}ms'


def test_an_idle_pump_does_not_spin():
    # A 4ms wait on Windows is shorter than the ~15.6ms timer tick, so wait_for expires at once and
    # the loop spins (tens of thousands of iterations/s). The real pump with FLUSH_IDLE_WINDOW does
    # ~1 drain pass per idle window; count the passes via the session's drain() calls.
    assert muxd.FLUSH_IDLE_WINDOW >= 0.05, (
        f'FLUSH_IDLE_WINDOW={muxd.FLUSH_IDLE_WINDOW}s is below Windows timer granularity: idle spin'
    )

    async def scenario():
        loop = asyncio.get_running_loop()
        s = FakeSession('idle', loop)
        _wake, _outq, pump = start_pump({s.name: s})
        await asyncio.sleep(0.6)
        await stop_pump(pump)
        return s.drains

    drains = asyncio.run(scenario())
    assert 1 <= drains <= 8, (
        f'idle pump ran {drains} drain passes in 0.6s; expected a few (~2-3), not a spin'
    )
