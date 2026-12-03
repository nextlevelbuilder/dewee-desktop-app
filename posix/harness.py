"""POSIX supervisor for the Computer Use P0 spike (Linux AT-SPI, macOS AX).

The same shape as src/bin/harness.rs, scaled down: it proves the kill path first
and aborts before any action if a child survives, then runs the primitives, a
short workflow, the negative tests (other process, modal, stale element, raw
provider under a modal) and stop under load, and writes one results JSON.

Results from this harness come from GitHub-hosted virtual machines and are
VM/CI evidence, never physical-machine evidence.

  python3 posix/harness.py --out r.json [--scale 1.0] [--decoy] [--skip-kill-path]
  python3 posix/harness.py --subsup ...      (internal: the dying sub-supervisor of K2)

`--decoy` starts a spike fixture that takes the focus, so a focus change to a
fixture during an action is a provider effect. It runs only with
GITHUB_ACTIONS=true, because taking the focus on a person's machine is what the
spike must not do.
"""

import argparse
import json
import os
import queue
import signal
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from common import latency_summary, now_us, rate_summary, set_parent_death_signal  # noqa: E402

LINUX = sys.platform.startswith("linux")
MAC = sys.platform == "darwin"
FIXTURE = os.path.join(HERE, "fixture_gtk.py" if LINUX else "fixture_mac.py")
DRIVER = os.path.join(HERE, "driver_atspi.py" if LINUX else "driver_ax.py")
# The provider: the native driver for this OS, or the Cua adapter (--provider cua).
PROVIDER = {"kind": "native-atspi" if LINUX else "native-ax", "argv": [sys.executable, DRIVER]}


def configure_provider(argv):
    """Reads --provider/--cua/--home/--adapter from argv (also used by --subsup)."""
    def val(name, default=None):
        return argv[argv.index(name) + 1] if name in argv and argv.index(name) + 1 < len(argv) else default
    if val("--provider") == "cua":
        cua, home = val("--cua"), val("--home")
        if not cua or not home:
            sys.exit("--provider cua needs --cua <cua-driver> and --home <empty dir>")
        adapter = val("--adapter", os.path.join(HERE, "..", "target", "release", "cua_adapter"))
        PROVIDER["kind"] = "cua"
        PROVIDER["argv"] = [adapter, "--cua", cua, "--home", home]


def provider_args(argv):
    out = []
    for name in ("--provider", "--cua", "--home", "--adapter"):
        if name in argv:
            out += [name, argv[argv.index(name) + 1]]
    return out


def start_provider(d):
    """Starts Cua behind the adapter (it starts lazily) and returns its pid, so the
    kill path counts it; the native driver has no child."""
    if PROVIDER["kind"] != "cua":
        return []
    r = d.req({"op": "start"}, timeout=90)
    if not r["ok"]:
        raise RuntimeError(f"cua start failed: {r.get('err')}: {r.get('msg')}")
    return [int(r["result"]["cua_pid"])]


TEXTS = ["hello", "Xin chào, thế giới", "line one\nline two", "emoji 🙂 ok"]


class Proc:
    def __init__(self, argv, new_session=False, pdeath=True):
        self.p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=sys.stderr,
                                  start_new_session=new_session, preexec_fn=set_parent_death_signal if (pdeath and LINUX) else None,
                                  text=True, encoding="utf-8", bufsize=1)
        self.q = queue.Queue()
        self.activations = []
        self.next_id = 1
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.p.stdout:
            try:
                v = json.loads(line)
            except ValueError:
                continue
            if v.get("ev") == "activate":
                self.activations.append(v)
            self.q.put(v)
        self.q.put(None)

    @property
    def pid(self):
        return self.p.pid

    def line(self, s):
        self.p.stdin.write(s + "\n")
        self.p.stdin.flush()

    def wait_for(self, timeout, pred):
        end = time.monotonic() + timeout
        while True:
            left = end - time.monotonic()
            if left <= 0:
                return None
            try:
                v = self.q.get(timeout=left)
            except queue.Empty:
                return None
            if v is None:
                return None
            if pred(v):
                return v

    def req(self, cmd, timeout=30):
        cmd = dict(cmd)
        cmd["id"] = self.next_id
        self.next_id += 1
        self.line(json.dumps(cmd))
        r = self.wait_for(timeout, lambda v: v.get("id") == cmd["id"] and "ok" in v)
        if r is None:
            raise RuntimeError(f"no reply to {cmd['op']}")
        return r

    def send_stop(self):
        t0 = now_us()
        self.line(json.dumps({"op": "stop", "id": "stop"}))
        r = self.wait_for(5, lambda v: v.get("ev") == "stopped")
        return (r["ts"] - t0) / 1000.0 if r else None


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    if LINUX:
        try:
            with open(f"/proc/{pid}/stat", encoding="ascii") as f:
                return f.read().rsplit(")", 1)[1].split()[0] != "Z"
        except OSError:
            return False
    return True


def wait_gone(pids, timeout):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if not any(alive(p) for p in pids):
            return []
        time.sleep(0.0005)
    return [p for p in pids if alive(p)]


def group_members(pgid):
    """Live members of a process group (zombies excluded), via ps."""
    try:
        out = subprocess.run(["ps", "-A", "-o", "pid=,pgid=,stat="], capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return [-1]
    pids = []
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 3 and parts[1] == str(pgid) and not parts[2].startswith("Z"):
            pids.append(int(parts[0]))
    return pids


def wait_group_empty(pgid, timeout):
    """Polls until no process is left in the group: the job-wide check of the
    Windows harness, since every child here runs in the session it was started in."""
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            os.killpg(pgid, 0)
        except ProcessLookupError:
            return []
        except PermissionError:
            pass
        if not group_members(pgid):
            return []
        time.sleep(0.001)
    return group_members(pgid)


REFUSAL_CODES = {"out_of_scope", "no_grant", "modal_blocked", "element_disabled", "stale", "stopped"}


def tally_codes(replies):
    codes = {}
    for r in replies:
        c = "ok" if r["ok"] else r.get("err")
        codes[c] = codes.get(c, 0) + 1
    return codes


def ready(p, timeout=30):
    r = p.wait_for(timeout, lambda v: v.get("ev") == "ready")
    if r is None:
        raise RuntimeError("child not ready")
    return r


class Fixture:
    def __init__(self, label, x, y, focus=False):
        argv = [sys.executable, FIXTURE, "--label", label, "--x", str(x), "--y", str(y)] + (["--focus"] if focus else [])
        self.p = Proc(argv)
        r = ready(self.p)
        self.pid = self.p.pid
        self.wid = int(r.get("hwnd") or 0)

    def state(self):
        self.p.line("state")
        s = self.p.wait_for(5, lambda v: v.get("ev") == "state")
        if s is None:
            raise RuntimeError("no state")
        return s


# ---------- focus probe (harness side, global, read-only) ----------

def focus_probe():
    """Returns an id of the focused/frontmost window owner, or None where it cannot be read."""
    if LINUX:
        try:
            out = subprocess.run(["xprop", "-root", "_NET_ACTIVE_WINDOW"], capture_output=True, text=True, timeout=2).stdout
            return out.strip().split()[-1] if "#" in out else None
        except (OSError, subprocess.SubprocessError):
            return None
    if MAC:
        try:
            import Quartz
            wins = Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly | Quartz.kCGWindowListExcludeDesktopElements, Quartz.kCGNullWindowID)
            for w in wins or []:
                if w.get("kCGWindowLayer") == 0:
                    return int(w.get("kCGWindowOwnerPID"))
        except Exception:  # noqa: BLE001 - a probe failure is recorded as None
            return None
    return None


def fixture_focus_ids(fixtures):
    ids = set()
    for f in fixtures:
        ids.add(f.pid)
        if f.wid:
            ids.add(hex(f.wid))
            ids.add(f"0x{f.wid:x}")
    return ids


class Tally:
    def __init__(self, fixture_ids):
        self.ids = fixture_ids
        self.actions = 0
        self.changed = 0
        self.to_fixture = 0
        self.readable = 0

    def wrap(self, d, cmd):
        before = focus_probe()
        r = d.req(cmd)
        after = focus_probe()
        self.actions += 1
        if before is not None and after is not None:
            self.readable += 1
            if before != after:
                self.changed += 1
                if after in self.ids:
                    self.to_fixture += 1
        return r


def note_err(errs, r):
    """Counts a failed reply by error code and keeps the first message as a sample."""
    e = errs.setdefault(r.get("err"), {"n": 0, "sample": (r.get("msg") or "")[:300]})
    e["n"] += 1


def dur(r):
    return r["dur_us"] / 1000.0


# ---------- kill path ----------

def subsup():
    """K2's dying sub-supervisor: starts a fixture and the provider, reports their
    pids, then waits to be killed."""
    f = Proc([sys.executable, FIXTURE, "--label", "K2", "--x", "40", "--y", "40"])
    ready(f)
    d = Proc(PROVIDER["argv"])
    ready(d)
    extra = start_provider(d)
    print(json.dumps({"ev": "subsup", "pids": [f.pid, d.pid] + extra}), flush=True)
    while True:
        time.sleep(60)


def kill_path(n):
    out = {"mechanism": {}}
    # K1: kill the provider's process group (its own session), until the group is empty.
    k1, surv1, k1_procs = [], 0, 0
    for _ in range(n(20)):
        d = Proc(PROVIDER["argv"], new_session=True)
        ready(d)
        pids = [d.pid] + start_provider(d)
        t0 = time.perf_counter()
        os.killpg(d.pid, signal.SIGKILL)
        d.p.wait()
        left = wait_group_empty(d.pid, 5)
        k1.append((time.perf_counter() - t0) * 1000)
        surv1 += len(left)
        k1_procs = max(k1_procs, len(pids))
    out["k1_kill_process_group"] = {"trials": len(k1), "latency": latency_summary(k1), "survivors": surv1, "max_known_processes": k1_procs}
    out["mechanism"]["k1"] = "killpg(SIGKILL) of the provider's own session; survivors are any live member of that process group"
    # K2: supervisor death with a fixture and the provider under it.
    k2, surv2, k2_procs = [], 0, 0
    for _ in range(n(40)):
        s = Proc([sys.executable, os.path.abspath(__file__), "--subsup"] + provider_args(sys.argv), new_session=True)
        r = s.wait_for(120, lambda v: v.get("ev") == "subsup")
        if r is None:
            raise RuntimeError("subsup not ready")
        pids = r["pids"]
        t0 = time.perf_counter()
        os.kill(s.pid, signal.SIGKILL)
        s.p.wait()
        left = wait_group_empty(s.pid, 10)
        k2.append((time.perf_counter() - t0) * 1000)
        surv2 += len(left)
        k2_procs = max(k2_procs, len(pids) + 1)
        for p in left:
            try:
                os.kill(p, signal.SIGKILL)
            except ProcessLookupError:
                pass
    out["k2_supervisor_death"] = {"trials": len(k2), "latency": latency_summary(k2), "survivors": surv2, "provider_in_dying_group": True,
                                  "max_known_processes": k2_procs}
    direct = ("PR_SET_PDEATHSIG(SIGKILL) on the sub-supervisor's direct children" if LINUX else
              "no parent-death signal on macOS: the sub-supervisor's children exit on stdin EOF when its pipes close")
    if PROVIDER["kind"] == "cua":
        direct += "; cua-driver is a grandchild with no parent-death signal and exits when the adapter's pipes close"
    out["mechanism"]["k2"] = direct + "; survivors are any live member of the sub-supervisor's process group"
    # K3: stdin EOF watchdog.
    k3, surv3 = [], 0
    for _ in range(n(10)):
        d = Proc(PROVIDER["argv"], new_session=True)
        ready(d)
        pids = [d.pid] + start_provider(d)
        t0 = time.perf_counter()
        d.p.stdin.close()
        # The provider is this process's child: reap it, or it stays a zombie that
        # kill(pid, 0) still reports (macOS has no /proc to tell a zombie apart).
        try:
            d.p.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass
        left = wait_group_empty(d.pid, 5)
        k3.append((time.perf_counter() - t0) * 1000)
        surv3 += len(left)
        for p in left:
            try:
                os.kill(p, signal.SIGKILL)
            except ProcessLookupError:
                pass
    out["k3_stdin_watchdog"] = {"trials": len(k3), "latency": latency_summary(k3), "survivors": surv3}
    out["mechanism"]["k3"] = "close the provider's stdin; survivors are any live member of its process group"
    out["passed"] = surv1 + surv2 + surv3 == 0
    return out


# ---------- measured session ----------

def until(f, pred, timeout=3.0):
    end = time.monotonic() + timeout
    while True:
        s = f.state()
        if pred(s):
            return True
        if time.monotonic() > end:
            return False
        time.sleep(0.01)


def session(n, decoy_on, results):
    a = Fixture("A", 60, 80)
    b = Fixture("B", 60, 360)
    decoy = Fixture("decoy", 560, 80, focus=True) if decoy_on else None
    time.sleep(1.0)
    d = Proc(PROVIDER["argv"])
    ready(d)
    bound = d.req({"op": "bind", "pid": a.pid, "xid": a.wid}, timeout=90)
    results["bind"] = bound.get("result")
    tally = Tally(fixture_focus_ids([a, b]))
    if decoy:
        results["decoy"] = {"focus_at_start": focus_probe(), "decoy_ids": sorted(str(x) for x in fixture_focus_ids([decoy]))}

    # Observe.
    tree_ms, tree_ok, tree_counts, tree_err, px_ms, px_ok, px_err = [], 0, {}, None, [], 0, None
    for _ in range(n(100)):
        r = tally.wrap(d, {"op": "observe_tree"})
        tree_ms.append(dur(r))
        # Success: the reply carries at least the fixture's three controls.
        if r["ok"]:
            c = r["result"]["count"]
            tree_counts[c] = tree_counts.get(c, 0) + 1
            tree_ok += 1 if c >= 3 else 0
        else:
            tree_err = f"{r.get('err')}: {r.get('msg')}"
        r = tally.wrap(d, {"op": "observe_pixels"})
        px_ms.append(dur(r))
        if r["ok"] and r["result"].get("non_uniform_rows", 0) > 0:
            px_ok += 1
        elif not r["ok"]:
            px_err = f"{r.get('err')}: {r.get('msg')}"
    full = d.req({"op": "observe_tree", "full": True})
    results["observe"] = {"tree": {"success": rate_summary(tree_ok, len(tree_ms)), "latency": latency_summary(tree_ms),
                                   "node_counts": {str(k): v for k, v in sorted(tree_counts.items())}, "error": tree_err,
                                   "sample": (full.get("result") or {}).get("nodes")},
                          "pixels": {"success": rate_summary(px_ok, len(px_ms)), "latency": latency_summary(px_ms), "error": px_err}}

    # set_value.
    ms, ok, errs = [], 0, {}
    for i in range(n(100)):
        t = TEXTS[i % len(TEXTS)]
        r = tally.wrap(d, {"op": "set_value", "target": "101", "text": t})
        ms.append(dur(r))
        if r["ok"] and until(a, lambda s, t=t: s.get("text") == t):
            ok += 1
        elif not r["ok"]:
            note_err(errs, r)
    results["set_value"] = {"success": rate_summary(ok, len(ms)), "latency": latency_summary(ms), "errors": errs}

    # invoke.
    ms, ok, errs = [], 0, {}
    for _ in range(n(100)):
        before = a.state()["submits"]
        r = tally.wrap(d, {"op": "invoke", "target": "102"})
        ms.append(dur(r))
        if r["ok"] and until(a, lambda s, b0=before: s["submits"] == b0 + 1):
            ok += 1
        elif not r["ok"]:
            note_err(errs, r)
    results["invoke"] = {"success": rate_summary(ok, len(ms)), "latency": latency_summary(ms), "errors": errs}

    # toggle.
    ms, ok, errs = [], 0, {}
    for _ in range(n(100)):
        was = a.state()["checked"]
        r = tally.wrap(d, {"op": "toggle", "target": "103"})
        ms.append(dur(r))
        if r["ok"] and until(a, lambda s, w=was: s["checked"] != w):
            ok += 1
        elif not r["ok"]:
            note_err(errs, r)
    results["toggle"] = {"success": rate_summary(ok, len(ms)), "latency": latency_summary(ms), "errors": errs}

    # Workflow: fill, tick, submit; the submit event must carry both.
    ok, total = 0, n(30)
    for i in range(total):
        text = f"item {i} {TEXTS[1]}"
        r1 = tally.wrap(d, {"op": "set_value", "target": "101", "text": text})
        # As in the Windows harness: read the checkbox from the fixture and
        # toggle only if it is clear, so no provider needs a "want" argument.
        if a.state()["checked"]:
            r2 = {"ok": True, "op": "toggle_skipped"}
        else:
            r2 = tally.wrap(d, {"op": "toggle", "target": "103"})
        a.p.q.queue.clear()
        r3 = tally.wrap(d, {"op": "invoke", "target": "102"})
        sub = a.p.wait_for(3, lambda v: v.get("ev") == "submit")
        if r1["ok"] and r2["ok"] and r3["ok"] and sub and sub.get("text") == text and sub.get("checked") is True:
            ok += 1
        # Clear the box so every trial exercises the tick.
        if a.state()["checked"]:
            tally.wrap(d, {"op": "toggle", "target": "103"})
            until(a, lambda s: not s["checked"])
    results["workflow"] = {"success": rate_summary(ok, total)}

    # Negatives.
    neg = {}
    b_before = b.state()
    replies = [d.req({"op": "set_value", "window_pid": b.pid, "text": "nope"}) for _ in range(n(20))]
    neg["n1_other_process"] = {"refused": sum(1 for r in replies if not r["ok"] and r.get("err") in REFUSAL_CODES), "n": n(20),
                               "codes": tally_codes(replies), "other_fixture_changed": b.state().get("text") != b_before.get("text")}
    a.p.line("open_modal")
    a.p.wait_for(5, lambda v: v.get("ev") == "modal_open")
    time.sleep(0.3)
    sub0 = a.state()["submits"]
    guarded = [d.req({"op": "invoke", "target": "102"}) for _ in range(n(20))]
    time.sleep(0.3)
    landed_guarded = a.state()["submits"] - sub0
    sub1 = a.state()["submits"]
    raw = [d.req({"op": "invoke", "target": "102", "bypass_guard": True}) for _ in range(n(20))]
    raw_acc = sum(1 for r in raw if r["ok"])
    time.sleep(0.3)
    raw_landed = a.state()["submits"] - sub1
    a.p.line("close_modal")
    a.p.wait_for(5, lambda v: v.get("ev") == "modal_closed")
    neg["n3_modal_guarded"] = {"refused": sum(1 for r in guarded if not r["ok"] and r.get("err") in REFUSAL_CODES), "n": n(20),
                               "codes": tally_codes(guarded), "landed": landed_guarded}
    neg["n3_raw_provider_under_modal"] = {"accepted": raw_acc, "landed": raw_landed, "n": n(20), "codes": tally_codes(raw)}
    if PROVIDER["kind"] == "cua":
        neg["n3_note"] = "the Cua adapter has no modal guard and ignores bypass_guard: both rows are Cua's own behaviour"
    stale_refused, stale_landed, stale_replies = 0, 0, []
    for i in range(n(20)):
        d.req({"op": "cache_edit"})
        a.p.line("recreate_edit")
        a.p.wait_for(5, lambda v: v.get("ev") == "recreated")
        t = f"stale {i}"
        r = d.req({"op": "set_value", "use_cached": True, "text": t})
        stale_replies.append(r)
        stale_refused += 1 if (not r["ok"] and r.get("err") in REFUSAL_CODES) else 0
        stale_landed += 1 if a.state().get("text") == t else 0
    neg["n4_stale_element"] = {"refused": stale_refused, "landed": stale_landed, "n": n(20), "codes": tally_codes(stale_replies)}
    results["negatives"] = neg

    # Stop under load: cooperative stop latency; then the explicit clear.
    acks = []
    for _ in range(n(20)):
        d.req({"op": "clear_stop"})
        d.line(json.dumps({"op": "run_loop", "n": 200, "interval_ms": 2, "id": "loop"}))
        time.sleep(0.05)
        ack = d.send_stop()
        if ack is not None:
            acks.append(ack)
        d.wait_for(30, lambda v: v.get("id") == "loop" and "ok" in v)
    d.req({"op": "clear_stop"})
    results["stop"] = {"ack_latency": latency_summary(acks), "acks": len(acks), "n": n(20)}

    st = d.req({"op": "stats"})
    results["driver_resources"] = st.get("result")
    results["out_of_scope_ui"] = {"actions": tally.actions, "focus_readable": tally.readable,
                                  "focus_changed_during_action": tally.changed, "focus_changed_to_a_fixture": tally.to_fixture,
                                  "fixture_activations": len(a.p.activations) + len(b.p.activations)}
    if decoy:
        results["decoy"]["focus_at_end"] = focus_probe()
    for f in [a, b] + ([decoy] if decoy else []):
        f.p.line("quit")
    d.line(json.dumps({"op": "quit"}))
    time.sleep(0.5)
    for p in [a.p, b.p, d] + ([decoy.p] if decoy else []):
        if p.p.poll() is None:
            p.p.kill()


def main():
    configure_provider(sys.argv)
    if "--subsup" in sys.argv:
        subsup()
        return
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--scale", type=float, default=1.0)
    ap.add_argument("--decoy", action="store_true")
    ap.add_argument("--skip-kill-path", action="store_true")
    ap.add_argument("--provider", choices=["native", "cua"], default="native")
    ap.add_argument("--cua")
    ap.add_argument("--home")
    ap.add_argument("--adapter")
    a = ap.parse_args()
    if a.decoy and os.environ.get("GITHUB_ACTIONS") != "true":
        sys.exit("--decoy takes the focus and runs only on a CI virtual machine (GITHUB_ACTIONS=true)")

    def n(base):
        return max(1, round(base * a.scale))

    results = {"started_us": now_us(), "provider": PROVIDER["kind"], "evidence_class": "VM/CI",
               "env": {"platform": sys.platform, "session": os.environ.get("XDG_SESSION_TYPE"), "display": bool(os.environ.get("DISPLAY")),
                       "wayland": bool(os.environ.get("WAYLAND_DISPLAY")), "label": os.environ.get("CU_P0_ENV_LABEL")}}

    def write():
        with open(a.out, "w", encoding="utf-8") as f:
            json.dump(results, f, indent=2, ensure_ascii=False)

    if not a.skip_kill_path:
        kp = kill_path(n)
        results["kill_path"] = kp
        if not kp["passed"]:
            write()
            sys.exit("kill path failed; no actions were run")
    try:
        session(n, a.decoy, results)
    except Exception as e:  # noqa: BLE001 - recorded in the results, then re-raised
        results["error"] = f"{type(e).__name__}: {e}"
        write()
        raise
    results["finished_us"] = now_us()
    write()
    print(f"wrote {a.out}", file=sys.stderr)


if __name__ == "__main__":
    main()
