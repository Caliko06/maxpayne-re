#!/usr/bin/env python3
"""Makes processes n times slower, all their threads (workers too): stopped and let go in turns of 4 ms, what Chrome's own CPU throttle does to the page thread only.
python3 tools/mid/slow.py <n> <pid>...   until killed; SIGTERM lets them go."""
import os, signal, sys, time
n, pids = float(sys.argv[1]), [int(a) for a in sys.argv[2:]]
def send(s):
    for p in pids[:]:
        try: os.kill(p, s)
        except OSError: pids.remove(p)
def end(*_): send(signal.SIGCONT); sys.exit(0)
signal.signal(signal.SIGTERM, end); signal.signal(signal.SIGINT, end)
on, period, ran, t0 = 4e-3 / n, 4e-3, 0., time.perf_counter()
while pids:                             # the share it ran so far says how long the next stop is: sleeps are never exact
    a = time.perf_counter(); send(signal.SIGCONT); time.sleep(on); send(signal.SIGSTOP); b = time.perf_counter(); ran += b - a
    time.sleep(min(.012, max(.0005, ran * n - (b - t0))))
    if b - t0 > 5: t0, ran = b - (b - t0) / 2, ran / 2
