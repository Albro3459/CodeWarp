#!/usr/bin/env python3
"""Prints memory and CPU time for the given pids as JSON (macOS only)

footprint is what Activity Monitor calls Memory. It counts compressed and swapped pages, which
rss leaves out, so it is the better number for a Chrome renderer
"""
import ctypes
import json
import sys

libproc = ctypes.CDLL("/usr/lib/libproc.dylib")
libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib")

RUSAGE_INFO_V4 = 4
# rusage_info_v4 starts with a 16 byte uuid, then 64 bit fields in this order
USER_TIME, SYSTEM_TIME, RESIDENT, FOOTPRINT, PEAK_FOOTPRINT = 0, 1, 6, 7, 28


class Timebase(ctypes.Structure):
    _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]


timebase = Timebase()
libc.mach_timebase_info(ctypes.byref(timebase))


def usage(pid):
    fields = (ctypes.c_uint64 * 64)()
    if libproc.proc_pid_rusage(pid, RUSAGE_INFO_V4, ctypes.byref(fields)) != 0:
        return None
    ticks = fields[2 + USER_TIME] + fields[2 + SYSTEM_TIME]
    return {
        "rss": fields[2 + RESIDENT],
        "footprint": fields[2 + FOOTPRINT],
        "peak": fields[2 + PEAK_FOOTPRINT],
        "cpu": ticks * timebase.numer / timebase.denom / 1e9,
    }


print(json.dumps({pid: usage(int(pid)) for pid in sys.argv[1:]}))
