"""Prints the positive control and the programs with off-machine traffic from an egress result."""

import json
import sys

for path in sys.argv[1:]:
    with open(path, encoding="utf-8") as f:
        r = json.load(f)
    print("=====", path)
    print("  control", r["positive_control"])
    rows = r.get("per_program") or r.get("per_image") or {}
    key = "offbox_calls" if "per_program" in r else "offbox_events"
    for k, v in rows.items():
        if v.get(key) or v.get("dns_lookups") or v.get("dns_queries"):
            print(f"  {k}: offbox {v.get(key)} endpoints {v.get('offbox_endpoints')} dns {v.get('dns_lookups', v.get('dns_queries'))}")
    if "spike_images" in r:
        print("  spike images", json.dumps(r["spike_images"]))
