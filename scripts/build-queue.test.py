import contextlib
import fcntl
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

SCRIPT = Path(__file__).with_name("build-queue.py")


class QueueTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.env = dict(
            os.environ,
            SCOUT_BUILD_QUEUE_DIR=str(self.root / "queue"),
            SCOUT_BUILD_QUEUE_MEMORY_PRESSURE="1",
        )
        self.env.pop("SCOUT_BUILD_QUEUE_ACTIVE", None)

    def launch(self, name, *flags, hold=False):
        writer = "import sys,time; open('order','a').write(sys.argv[1]+'\\n'); time.sleep(int(sys.argv[2]))"
        child = subprocess.Popen([sys.executable, SCRIPT, *flags, "--", sys.executable, "-c", writer, name,
                                  "30" if hold else "0"], cwd=self.root, env=self.env)
        self.addCleanup(self.stop, child)
        return child

    def stop(self, child):
        if child.poll() is None:
            child.kill()
        child.wait(timeout=5)

    def until(self, predicate):
        deadline = time.monotonic() + 8
        while not predicate():
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.02)

    def test_priority_timeout_and_dead_waiter(self):
        active = self.launch("active", hold=True)
        order = self.root / "order"
        self.until(order.exists)
        pending = lambda: len(list((self.root / "queue").glob("*.wait")))
        stale = self.launch("stale")
        self.until(lambda: pending() == 1)
        self.stop(stale)
        before = time.clock_gettime_ns(time.CLOCK_MONOTONIC)
        build = self.launch("ordinary")
        self.until(lambda: pending() == 2)
        # The new ticket must be comparable with a timestamp taken by this
        # independent process. A process-relative clock can invert FIFO.
        stamps = [int(ticket.name.split("-", 1)[0]) for ticket in (self.root / "queue").glob("*.wait")]
        self.assertGreaterEqual(max(stamps), before)
        self.assertLessEqual(max(stamps), time.clock_gettime_ns(time.CLOCK_MONOTONIC))
        land = self.launch("final", "--land")
        self.until(lambda: pending() == 3)
        self.assertEqual(self.launch("late", "--timeout", "0").wait(timeout=5), 124)
        self.stop(active)
        self.assertEqual(land.wait(timeout=8), 0)
        self.assertEqual(build.wait(timeout=8), 0)
        self.assertEqual(order.read_text().splitlines(), ["active", "final", "ordinary"])
        self.assertEqual(pending(), 0)

    def test_final_can_pass_a_legacy_waiter_with_a_process_local_timestamp(self):
        queue = self.root / "queue"
        queue.mkdir(mode=0o700)
        # A live old waiter with a fresh, process-relative ticket sees the
        # final as first. Hold its ticket as it would while yielding the slot.
        with (queue / "1-build-legacy.wait").open("xb") as legacy:
            fcntl.flock(legacy, fcntl.LOCK_EX)
            self.assertEqual(self.launch("final", "--land", "--timeout", "0").wait(timeout=5), 0)
            self.assertEqual((self.root / "order").read_text(), "final\n")

    def test_a_job_waits_for_memory_but_not_forever(self):
        spec = importlib.util.spec_from_file_location("build_queue", SCRIPT)
        queue = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(queue)
        self.assertIn(queue.memory_pressure(), (1, 2, 4))

        def waited(levels, limit):
            now = [0]
            readings = iter(levels)
            with contextlib.redirect_stderr(io.StringIO()) as said:
                queue.wait_for_memory(limit, lambda: next(readings, levels[-1]),
                                      lambda seconds: now.__setitem__(0, now[0] + seconds), lambda: now[0])
            return now[0], said.getvalue().count("Waiting for memory")

        self.assertEqual(waited([1], 60), (0, 0))
        self.assertEqual(waited([2], 60), (0, 0))
        self.assertEqual(waited([4, 4, 2, 1], 60), (4, 1))
        self.assertEqual(waited([4], 60), (60, 1))
        self.assertEqual(waited([4], 0), (0, 0))

    def test_land_can_pass_a_job_waiting_for_critical_memory(self):
        # An ordinary build held on critical pressure releases the slot without
        # dropping its ticket, so a --land job seeing normal pressure runs first.
        held_env = dict(self.env, SCOUT_BUILD_QUEUE_MEMORY_PRESSURE="4")
        writer = "import sys; open('order','a').write(sys.argv[1]+'\\n')"
        ordinary = subprocess.Popen(
            [sys.executable, SCRIPT, "--", sys.executable, "-c", writer, "ordinary"],
            cwd=self.root, env=held_env, stderr=subprocess.PIPE, text=True,
        )
        self.addCleanup(self.stop, ordinary)
        pending = lambda: len(list((self.root / "queue").glob("*.wait")))
        self.until(lambda: pending() == 1)
        land = self.launch("final", "--land")
        self.assertEqual(land.wait(timeout=5), 0)
        self.assertEqual((self.root / "order").read_text().splitlines(), ["final"])
        self.stop(ordinary)

    def test_dry_run_and_exit_status(self):
        self.assertEqual(self.launch("skip", "--dry-run").wait(timeout=5), 0)
        self.assertFalse((self.root / "queue").exists())
        self.assertFalse((self.root / "order").exists())
        result = subprocess.run([sys.executable, SCRIPT, "--", sys.executable, "-c", "exit(17)"], env=self.env)
        self.assertEqual(result.returncode, 17)


if __name__ == "__main__":
    unittest.main()
