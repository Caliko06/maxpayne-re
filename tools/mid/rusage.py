#!/usr/bin/env python3
"""Instructions, cycles and energy of processes since they started, and of each of their threads by name (macOS proc_pid_rusage, proc_pidinfo):
python3 tools/mid/rusage.py [-t] <pid>...  -> JSON. Instructions do not depend on what else the machine runs or on the core's clock; CPU time does."""
import ctypes, json, sys
lib = ctypes.CDLL('/usr/lib/libproc.dylib'); out = {}; threads = '-t' in sys.argv
for pid in [int(a) for a in sys.argv[1:] if a != '-t']:
    b = (ctypes.c_uint64 * 128)()
    if lib.proc_pid_rusage(pid, 6, ctypes.byref(b)): continue
    v = b[2:]   # after ri_uuid
    out[pid] = {'ginstr': v[29] / 1e9, 'gcycles': v[30] / 1e9, 'mj': v[40] / 1e6, 'wakes': v[2] + v[3]}
    if not threads: continue
    ids = (ctypes.c_uint64 * 512)(); n = lib.proc_pidinfo(pid, 28, ctypes.c_uint64(0), ids, 4096) // 8; t = out[pid]['threads'] = {}   # PROC_PIDLISTTHREADIDS
    for i in ids[:n]:
        c = (ctypes.c_uint64 * 32)(); got = lib.proc_pidinfo(pid, 34, ctypes.c_uint64(i), c, 256)                                        # PROC_PIDTHREADCOUNTS
        s = ctypes.create_string_buffer(256); lib.proc_pidinfo(pid, 15, ctypes.c_uint64(i), s, 256)                                      # PROC_PIDTHREADID64INFO
        if got > 8: lv = c[0] & 0xffff; t[i] = [s.raw[48:112].split(b'\0')[0].decode(), sum(c[1 + 5 * k] for k in range(lv)) / 1e9, sum(c[3 + 5 * k] + c[4 + 5 * k] for k in range(lv)) / 24e3]   # G instructions, ms (24 MHz ticks)
print(json.dumps(out))
