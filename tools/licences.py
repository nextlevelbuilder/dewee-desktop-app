import json, sys, collections
m = json.load(open(sys.argv[1], encoding="utf-8"))
pk = {p["id"]: p for p in m["packages"]}
nodes = {n["id"]: n for n in m["resolve"]["nodes"]}
root = next(i for i, p in pk.items() if p["name"] == "cua-driver" and p["source"] is None)
seen, stack = set(), [root]
while stack:
    i = stack.pop()
    if i in seen: continue
    seen.add(i)
    for d in nodes[i]["deps"]:
        if any(k["kind"] in (None, "build") for k in d["dep_kinds"]):
            stack.append(d["pkg"])
c = collections.Counter(); odd = []
for i in seen:
    p = pk[i]
    lic = p.get("license") or ("FILE:" + str(p.get("license_file")))
    c[lic] += 1
    if any(x in lic.upper() for x in ("GPL", "MPL", "EPL", "CDDL", "SSPL", "BUSL", "FILE:", "UNKNOWN", "CC-BY")):
        odd.append(f'{p["name"]} {p["version"]} {lic}')
print("packages", len(seen))
for k, v in c.most_common(): print(v, k)
print("--- needs review"); print("\n".join(sorted(odd)))
