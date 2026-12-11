"""HAR-42: the owner-manifest debouncer keeps durable writes off the read loop.

`OwnerManifestDebouncer.schedule()` must return without awaiting disk (the hot path), coalesce a
burst into one save, never drop a save scheduled while another is in flight, and make `flush()` wait
for the final write so a disconnect persists it. A failed background save is logged and the loop
keeps running.
"""

import asyncio
import time
import unittest

import muxd


class OwnerManifestDebouncerTests(unittest.TestCase):
    def run_async(self, coro):
        return asyncio.run(coro)

    def test_schedule_is_off_the_hot_path_and_a_burst_coalesces(self):
        async def scenario():
            saved = []

            async def save(source):
                saved.append(source)

            debouncer = muxd.OwnerManifestDebouncer(save, interval=0.02)
            started = time.perf_counter()
            for i in range(200):
                await debouncer.schedule({"i": i})
            schedule_ms = (time.perf_counter() - started) * 1000
            synchronous = list(saved)
            await debouncer.flush()
            return schedule_ms, synchronous, saved

        schedule_ms, synchronous, saved = self.run_async(scenario())
        self.assertEqual([], synchronous, "schedule() must never run a durable save synchronously")
        self.assertLess(schedule_ms, 150, f"200 schedules took {schedule_ms:.1f} ms; the hot path is blocked")
        self.assertEqual([{"i": 199}], saved, "a burst must coalesce to the latest source")

    def test_flush_waits_for_the_final_write(self):
        async def scenario():
            saved = []
            started = asyncio.Event()

            async def save(source):
                started.set()
                await asyncio.sleep(0.05)
                saved.append(source)

            debouncer = muxd.OwnerManifestDebouncer(save, interval=0.01)
            await debouncer.schedule("a")
            await started.wait()          # save "a" is in flight
            await asyncio.sleep(0.02)
            await debouncer.schedule("b")  # queued behind it
            await debouncer.flush()
            return saved

        self.assertEqual(["a", "b"], self.run_async(scenario()),
                         "flush() must wait for the final queued save")

    def test_a_save_scheduled_during_flush_is_not_dropped(self):
        async def scenario():
            saved = []
            release = asyncio.Event()

            async def save(source):
                await release.wait()
                saved.append(source)

            debouncer = muxd.OwnerManifestDebouncer(save, interval=0.01)
            await debouncer.schedule("a")
            await asyncio.sleep(0.02)      # "a" is in flight, blocked
            flush = asyncio.create_task(debouncer.flush())
            await asyncio.sleep(0.01)
            await debouncer.schedule("b")
            release.set()
            await flush
            return saved

        self.assertEqual(["a", "b"], self.run_async(scenario()))

    def test_a_failed_save_is_logged_and_the_loop_survives(self):
        async def scenario():
            logs, calls = [], []

            async def save(source):
                calls.append(source)
                if source == "bad":
                    raise RuntimeError("disk full")

            debouncer = muxd.OwnerManifestDebouncer(save, interval=0.01, logger=logs.append)
            await debouncer.schedule("bad")
            await asyncio.sleep(0.03)
            await debouncer.schedule("good")
            await debouncer.flush()
            return calls, logs

        calls, logs = self.run_async(scenario())
        self.assertEqual(["bad", "good"], calls)
        self.assertTrue(any("disk full" in line for line in logs), logs)


if __name__ == "__main__":
    unittest.main()
