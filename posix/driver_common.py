"""Request loop shared by the POSIX drivers and the POSIX Cua adapter.

Mirrors src/bin/driver.rs: commands arrive as JSON lines on stdin; a `stop`
line is handled on the reader thread (the independent stop lane) and
acknowledged at once; every other command is answered on the main thread with
its duration and the before/after global probes the provider can take.
"""

import json
import os
import queue
import threading

from common import emit, now_us, stdin_watchdog

STOP = threading.Event()


class Fail(Exception):
    def __init__(self, code, msg=""):
        super().__init__(f"{code}: {msg}")
        self.code = code
        self.msg = msg


def serve(handler, probe=None, ready_extra=None):
    """Runs the request loop. `handler(cmd) -> dict` raises Fail on refusal;
    `probe() -> dict` samples global UI state (or None where not measurable)."""
    q = queue.Queue()

    def on_line(line):
        try:
            v = json.loads(line)
        except ValueError:
            emit({"ev": "bad_line"})
            return
        if v.get("op") == "stop":
            STOP.set()
            emit({"ev": "stopped", "id": v.get("id"), "ts": now_us()})
            return
        q.put(v)

    def on_eof():
        # The supervisor is gone: stop dispatching and leave at once.
        STOP.set()
        os._exit(0)

    stdin_watchdog(on_line, on_eof)
    ready = {"ev": "ready", "pid": os.getpid(), "ts": now_us()}
    ready.update(ready_extra or {})
    emit(ready)
    while True:
        cmd = q.get()
        if cmd.get("op") == "quit":
            break
        before = probe() if probe else None
        t0 = now_us()
        out = {"id": cmd.get("id"), "op": cmd.get("op"), "t_start": t0}
        try:
            res = handler(cmd)
            out["ok"] = True
            out["result"] = res
        except Fail as f:
            out["ok"] = False
            out["err"] = f.code
            out["msg"] = f.msg
        except Exception as e:  # noqa: BLE001 - a provider bug is reported, not hidden
            out["ok"] = False
            out["err"] = "exception"
            out["msg"] = f"{type(e).__name__}: {e}"[:400]
        t1 = now_us()
        out["dur_us"] = t1 - t0
        if probe:
            after = probe()
            out["fg_before"] = before.get("fg")
            out["fg_after"] = after.get("fg")
            out["cursor_moved"] = before.get("cursor") != after.get("cursor")
            out["cursor_after"] = after.get("cursor")
            out["clip_changed"] = before.get("clip") != after.get("clip")
        else:
            out["probe"] = "not_measured"
        emit(out)


def run_loop(cmd, set_value):
    """Repeated set_value dispatches for the stop-under-load measurement; the
    dispatch time is taken before the stop check (as in driver.rs)."""
    n = int(cmd.get("n", 1000))
    interval = float(cmd.get("interval_ms", 2)) / 1000.0
    last = None
    import time

    for i in range(n):
        t_dispatch = now_us()
        if STOP.is_set():
            break
        err = None
        try:
            set_value({"target": cmd.get("target", "101"), "text": f"seq-{i}"})
        except Fail as f:
            err = f.code
        emit({"ev": "dispatch", "seq": i, "t_dispatch": t_dispatch, "t_done": now_us(), "ok": err is None, "err": err})
        last = i
        time.sleep(interval)
    return {"last_seq": last, "stopped": STOP.is_set()}
