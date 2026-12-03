"""Prints a short summary of a POSIX harness results file (posix/harness.py)."""

import json
import sys


def s(x):
    return f"{x['ok']}/{x['n']} [{x['wilson95_low']:.3f}, {x['wilson95_high']:.3f}]"


def lat(x):
    if not x or x.get("p50_ms") is None:
        return "n/a"
    return f"p50 {x['p50_ms']:.1f} / p95 {x['p95_ms']:.1f} / max {x['max_ms']:.1f} ms (n={x['n']})"


for path in sys.argv[1:]:
    with open(path, encoding="utf-8") as f:
        r = json.load(f)
    print("=====", path, r.get("provider"), r.get("evidence_class"), r.get("env"))
    if "error" in r:
        print("  ERROR", r["error"])
    kp = r.get("kill_path")
    if kp:
        for k in ("k1_kill_process_group", "k2_supervisor_death", "k3_stdin_watchdog"):
            print(f"  {k}: n={kp[k]['trials']} {lat(kp[k]['latency'])} survivors {kp[k]['survivors']}")
        print("  mechanism", kp.get("mechanism"))
    print("  bind", r.get("bind"))
    if "observe" in r:
        print("  tree", s(r["observe"]["tree"]["success"]), lat(r["observe"]["tree"]["latency"]))
        print("  pixels", s(r["observe"]["pixels"]["success"]), lat(r["observe"]["pixels"]["latency"]), r["observe"]["pixels"].get("error"))
    for op in ("set_value", "invoke", "toggle"):
        if op in r:
            print(f"  {op}", s(r[op]["success"]), lat(r[op]["latency"]), r[op].get("errors"))
    if "workflow" in r:
        print("  workflow", s(r["workflow"]["success"]))
    for k, v in (r.get("negatives") or {}).items():
        print(f"  {k}", v)
    if "stop" in r:
        print("  stop ack", lat(r["stop"]["ack_latency"]), f"{r['stop']['acks']}/{r['stop']['n']}")
    print("  ui", r.get("out_of_scope_ui"), "decoy", r.get("decoy"))
