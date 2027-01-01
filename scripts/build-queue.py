#!/usr/bin/env python3
"""Serialize opt-in local builds across worktrees. Never persist commands or arguments."""
import argparse
import ctypes
import fcntl
import os
from pathlib import Path
import stat
import sys
import time
import uuid

ROOT = Path(os.environ.get("SCOUT_BUILD_QUEUE_DIR", Path.home() / ".cache" / "scout" / "build-queue"))
AGE_NS = 10 * 60 * 1_000_000_000
# Longest time a job waits for critical memory pressure. Then it runs anyway.
MEMORY_WAIT_S = 60
MEMORY_HOLD_LEVEL = 4


def queue_time_ns():
    # Older macOS Python versions give monotonic_ns() a process-local epoch.
    # Tickets from different agents need a common clock for FIFO and aging.
    return time.clock_gettime_ns(time.CLOCK_MONOTONIC)


def try_lock(file):
    try:
        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        return False


def memory_pressure():
    """The macOS kernel's own reading: 1 normal, 2 warning, 4 critical. Elsewhere 1."""
    override = os.environ.get("SCOUT_BUILD_QUEUE_MEMORY_PRESSURE")
    if override is not None:
        try:
            return int(override)
        except ValueError:
            pass
    if sys.platform != "darwin":
        return 1
    level, size = ctypes.c_int(1), ctypes.c_size_t(ctypes.sizeof(ctypes.c_int))
    name = b"kern.memorystatus_vm_pressure_level"
    failed = ctypes.CDLL(None).sysctlbyname(name, ctypes.byref(level), ctypes.byref(size), None, ctypes.c_size_t(0))
    return 1 if failed else level.value


def wait_for_memory(limit, pressure=memory_pressure, sleep=time.sleep, clock=time.monotonic):
    """Hold the next job while the kernel reports critical memory pressure, up to `limit` seconds."""
    start = clock()
    told = False
    while pressure() >= MEMORY_HOLD_LEVEL and clock() - start < limit:
        if not told:
            print("Next in line. Waiting for memory to free up", file=sys.stderr, flush=True)
            told = True
        sleep(2)


def first_waiter(now):
    # Only the slot holder scans or removes dead tickets. Each live waiter
    # locks its ticket before publishing it, so an abrupt exit needs no PID check.
    waiting = []
    for path in ROOT.glob("*.wait"):
        try:
            with path.open("rb") as file:
                if try_lock(file):
                    path.unlink(missing_ok=True)
                    continue
        except FileNotFoundError:
            continue
        stamp, priority, identity = path.name.split("-", 2)
        # Older clients read only the first two fields. Their timestamps may
        # start at process launch, so subtracting one from host uptime can
        # promote a brand-new ticket above --land. The old client then yields
        # to --land and both wait forever. Let old clients age themselves.
        aged = identity.startswith("v2-") and now - int(stamp) >= AGE_NS
        urgent = priority == "land" or aged
        waiting.append((not urgent, int(stamp), path))
    return min(waiting)[2] if waiting else None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--land", action="store_true", help="prioritize a final verification build")
    parser.add_argument("--timeout", type=int, default=1800, help="maximum seconds in line")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command
    if command[:1] == ["--"]:
        command = command[1:]
    if not command or args.timeout < 0:
        parser.error("supply a command after -- and a nonnegative timeout")
    priority = "land" if args.land else "build"
    if args.dry_run:
        print(f"One local slot, priority {priority}, wait up to {args.timeout}s, directory {ROOT}")
        return 0
    if os.environ.get("SCOUT_BUILD_QUEUE_ACTIVE"):
        parser.error("already inside a queued build")
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = ROOT.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        parser.error("queue directory must be private and owned by this user")
    start = time.monotonic()
    key = f"{queue_time_ns()}-{priority}-v2-{uuid.uuid4().hex}"
    temp = ROOT / (key + ".new")
    ticket = ROOT / (key + ".wait")
    with (ROOT / "slot").open("a+") as slot, temp.open("xb") as marker:
        try:
            fcntl.flock(marker, fcntl.LOCK_EX)
            temp.rename(ticket)
            memory_told = False
            memory_wait_started = None
            while True:
                if try_lock(slot):
                    if first_waiter(queue_time_ns()) == ticket:
                        if memory_pressure() >= MEMORY_HOLD_LEVEL:
                            now_m = time.monotonic()
                            if memory_wait_started is None:
                                memory_wait_started = now_m
                            memory_budget = min(MEMORY_WAIT_S, args.timeout - (memory_wait_started - start))
                            if now_m - memory_wait_started < memory_budget:
                                if not memory_told:
                                    print("Next in line. Waiting for memory to free up", file=sys.stderr, flush=True)
                                    memory_told = True
                                fcntl.flock(slot, fcntl.LOCK_UN)
                                left = args.timeout - (time.monotonic() - start)
                                if left <= 0:
                                    print(f"Build queue timed out after {args.timeout}s", file=sys.stderr)
                                    return 124
                                time.sleep(min(0.2, left))
                                continue
                        ticket.unlink()
                        # Replace this wrapper. The kernel releases the inherited
                        # lock when the foreground build exits, even on SIGKILL.
                        os.set_inheritable(slot.fileno(), True)
                        print(f"Admitted {priority} after {time.monotonic() - start:.2f}s", file=sys.stderr, flush=True)
                        os.execvpe(command[0], command, {**os.environ, "SCOUT_BUILD_QUEUE_ACTIVE": "1"})
                    fcntl.flock(slot, fcntl.LOCK_UN)
                left = args.timeout - (time.monotonic() - start)
                if left <= 0:
                    print(f"Build queue timed out after {args.timeout}s", file=sys.stderr)
                    return 124
                time.sleep(min(0.2, left))
        finally:
            ticket.unlink(missing_ok=True)
            temp.unlink(missing_ok=True)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except FileNotFoundError as error:
        print(error, file=sys.stderr)
        sys.exit(127)
