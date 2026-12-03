import json, sys
for path in sys.argv[1:]:
    r = json.load(open(path, encoding="utf-8"))
    print("=====", path, r["provider"], r.get("desktop"))
    kp = r["kill_path"]
    for k in ("k1_terminate_job", "k2_supervisor_death", "k3_stdin_watchdog"):
        v = kp[k]; l = v["latency"]
        print(f"  {k}: n={v['trials']} p50 {l['p50_ms']:.1f} p95 {l['p95_ms']:.1f} max {l['max_ms']:.1f} ms survivors {v['survivors']} max_procs {v['max_processes_in_job']}" + (f" untracked {v['untracked_children_alive']}" if 'untracked_children_alive' in v else ""))
    for o in r.get("occlusion", []):
        print(f"  occl {o['fixture']:9} {o['cover']:24} screen_ctrl {o.get('screen_control_cover_pixels')} captures {o['captures']}/{o['trials']} with_cover {o['captures_with_cover_pixels']} max_cover {o['max_cover_pixels']} eq_base {o['captures_equal_to_uncovered_baseline']} errs {o['refusals_or_errors']} base_cover {o['baseline_cover_pixels']} base_ok {o['baseline_ok']}" + (f" | {o['sample_error']}" if o['sample_error'] else ""))
    if "raw_uia_under_modal" in r:
        m = r["raw_uia_under_modal"]
        print("  raw modal: enabled_during", m["owner_window_enabled_during_test"], "invoke accepted", m["invoke"]["accepted"], "landed", m["invoke"]["landed"]["ok"], "/", m["invoke"]["n"], "| set_value accepted", m["set_value"]["accepted"], "landed", m["set_value"]["landed"]["ok"], "/", m["set_value"]["n"])
