import json
import sys


def s(x):
    return f"{x['ok']}/{x['n']} [{x['wilson95_low']:.3f}, {x['wilson95_high']:.3f}]"


def l(x):
    if x.get("p50_ms") is None:
        return "n/a"
    return f"p50 {x['p50_ms']:.1f} / p95 {x['p95_ms']:.1f} / max {x['max_ms']:.1f} ms (n={x['n']})"


for path in sys.argv[1:]:
    r = json.load(open(path, encoding="utf-8"))
    print("=====", path, r.get("provider"))
    kp = r["kill_path"]
    for k in ("k1_terminate_job", "k2_supervisor_death", "k3_stdin_watchdog"):
        print(" ", k, l(kp[k]["latency"]), "survivors", kp[k]["survivors"])
    o = r["observe"]
    print("  tree", s(o["tree"]["success"]), l(o["tree"]["latency"]), "nodes", o["tree"]["nodes"])
    print("  pixels", s(o["pixels_printwindow"]["success"]), l(o["pixels_printwindow"]["latency"]))
    print("  fixture_kind", r.get("fixture_kind", "win32"))
    for k in ("set_value_uia", "invoke_uia", "toggle_uia", "post_chars_wm_char", "workflow_fill_tick_submit"):
        if "success" not in r[k]:
            print(" ", k, r[k])
            continue
        print(" ", k, s(r[k]["success"]), l(r[k]["latency"]))
    for b in r["set_value_uia"]["by_text"]:
        print("    sv", b["text_kind"], s(b["result"]))
    for b in r["post_chars_wm_char"].get("by_text", []):
        print("    pc", b["text_kind"], s(b["result"]))
    n = r["negative"]
    print("  n1", s(n["n1_set_value_other_process"]), "n2", s(n["n2_post_chars_other_window"]), "n5", s(n["n5_no_grant"]))
    print("  other_process", n["other_process_effects"])
    print("  n3", json.dumps(n["n3_modal_blocked"]))
    n4 = dict(n["n4_stale_element"])
    msgs = n4.pop("stale_messages", [])[:1]
    rmsgs = n4.pop("recovery_failure_messages", [])[:1]
    print("  n4", json.dumps(n4), "| stale msg:", msgs, "| recovery msg:", rmsgs)
    st = r["stop_cooperative_under_load"]
    print("  stop", st["trials"], l(st["stop_ack_latency"]), "| last effect", l(st["stop_to_last_effect"]),
          "| after-ack dispatch", st["dispatches_after_ack"], "effects", st["effects_from_dispatches_after_ack"], "inflight", st["inflight_effects_landing_after_ack"])
    hk = r["stop_hard_kill_under_load"]
    print("  hardkill", l(hk["latency_to_exit"]), "survivors", hk["survivors"], "effects_after", hk["effects_after_exit"], "residue", hk["target_residue"])
    print("  resources", json.dumps(r["driver_resources"]))
    ou = r["out_of_scope_ui"]
    print("  global", {k: ou[k] for k in ("actions", "foreground_changed_during_action", "cursor_moved_during_action", "clipboard_changed_during_action", "fixture_activations")})
    for op, v in ou.get("per_op", {}).items():
        print("    ", op, v["actions"], "fg", v["fg_changed"], "cursor", v["cursor_moved"], f"({v['cursor_moved_rate']:.3f})", "clip", v["clip_changed"])
    print("  teardown", r["teardown"], "wall_s", round((r["finished_us"] - r["started_us"]) / 1e6, 1))
