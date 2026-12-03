"""Shared helpers for the POSIX (macOS, Linux) part of the Computer Use P0 spike.

Same conventions as the Rust spike (src/lib.rs): one JSON object per line,
microsecond wall-clock timestamps comparable across processes, nearest-rank
percentiles and two-sided 95% Wilson intervals. Not product code.
"""

import json
import math
import sys
import time

# Microseconds between 1601-01-01 and 1970-01-01, so POSIX timestamps share the
# Windows spike's epoch and the two result sets read the same way.
EPOCH_DIFF_US = 11644473600000000


def now_us():
    return time.time_ns() // 1000 + EPOCH_DIFF_US


def emit(obj):
    """Writes one JSON line to stdout and flushes. A closed pipe is not fatal
    here; each process has its own stdin watchdog."""
    try:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    except (BrokenPipeError, OSError):
        pass


def percentile(samples, p):
    if not samples:
        return None
    s = sorted(samples)
    rank = max(1, math.ceil(p / 100.0 * len(s)))
    return s[min(rank, len(s)) - 1]


def wilson95(ok, n):
    if n == 0:
        return (0.0, 0.0)
    z = 1.959963984540054
    phat = ok / n
    denom = 1 + z * z / n
    centre = phat + z * z / (2 * n)
    margin = z * math.sqrt(phat * (1 - phat) / n + z * z / (4 * n * n))
    return (max(0.0, (centre - margin) / denom), min(1.0, (centre + margin) / denom))


def latency_summary(samples_ms):
    s = [x for x in samples_ms if x == x]
    return {
        "n": len(s),
        "p50_ms": percentile(s, 50.0),
        "p95_ms": percentile(s, 95.0),
        "max_ms": max(s) if s else None,
    }


def rate_summary(ok, n):
    lo, hi = wilson95(ok, n)
    return {"ok": ok, "n": n, "rate": (ok / n) if n else None, "wilson95_low": lo, "wilson95_high": hi}


def stdin_watchdog(on_line, on_eof):
    """Reads JSON lines from stdin on a daemon thread. On EOF the supervisor is
    gone: `on_eof` must stop dispatching and leave."""
    import threading

    def run():
        for line in sys.stdin:
            on_line(line)
        on_eof()

    t = threading.Thread(target=run, daemon=True)
    t.start()
    return t


def set_parent_death_signal():
    """Linux only: ask the kernel to SIGKILL this process when its parent dies.
    Used as a preexec_fn for children, so supervisor death takes them along."""
    if not sys.platform.startswith("linux"):
        return
    import ctypes
    import signal

    libc = ctypes.CDLL(None, use_errno=True)
    PR_SET_PDEATHSIG = 1
    libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)


def process_stats(pid):
    """CPU seconds and peak resident memory of a process, from the OS."""
    if sys.platform.startswith("linux"):
        try:
            with open(f"/proc/{pid}/stat", encoding="ascii") as f:
                parts = f.read().rsplit(")", 1)[1].split()
            tck = __import__("os").sysconf("SC_CLK_TCK")
            utime, stime = int(parts[11]) / tck, int(parts[12]) / tck
            hwm = rss = None
            with open(f"/proc/{pid}/status", encoding="ascii") as f:
                for line in f:
                    if line.startswith("VmHWM:"):
                        hwm = int(line.split()[1]) / 1024.0
                    elif line.startswith("VmRSS:"):
                        rss = int(line.split()[1]) / 1024.0
            return {"cpu_user_ms": utime * 1000, "cpu_kernel_ms": stime * 1000, "peak_working_set_mb": hwm, "working_set_mb": rss}
        except (OSError, ValueError, IndexError) as e:
            return {"error": str(e)}
    import subprocess

    try:
        out = subprocess.run(["ps", "-o", "rss=,time=", "-p", str(pid)], capture_output=True, text=True, timeout=5).stdout.split()
        rss_mb = int(out[0]) / 1024.0
        t = out[1]
        mins, secs = t.split(":") if ":" in t else ("0", t)
        return {"cpu_total_ms": (int(mins) * 60 + float(secs)) * 1000, "working_set_mb": rss_mb,
                "note": "macOS ps: current RSS, total CPU; no peak"}
    except (OSError, ValueError, IndexError, subprocess.SubprocessError) as e:
        return {"error": str(e)}
