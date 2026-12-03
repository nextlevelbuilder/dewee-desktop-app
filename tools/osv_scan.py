"""Advisory scan of a Cargo.lock against OSV (crates.io ecosystem, which carries
the RustSec database). Sends only public crate names and versions."""
import json, re, sys, urllib.request

def packages(lock):
    text = open(lock, encoding="utf-8").read()
    out = []
    for block in text.split("[[package]]")[1:]:
        name = re.search(r'^name = "([^"]+)"', block, re.M)
        ver = re.search(r'^version = "([^"]+)"', block, re.M)
        src = re.search(r'^source = "([^"]+)"', block, re.M)
        if name and ver and src and src.group(1).startswith("registry+"):
            out.append((name.group(1), ver.group(1)))
    return out

def post(url, body):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json", "User-Agent": "osv-scan"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)

for lock in sys.argv[1:]:
    pk = packages(lock)
    hits = {}
    for i in range(0, len(pk), 500):
        chunk = pk[i:i + 500]
        res = post("https://api.osv.dev/v1/querybatch", {"queries": [{"package": {"name": n, "ecosystem": "crates.io"}, "version": v} for n, v in chunk]})
        for (n, v), r in zip(chunk, res["results"]):
            ids = [x["id"] for x in r.get("vulns", [])]
            if ids:
                hits[f"{n} {v}"] = ids
    detail = {}
    for k, ids in hits.items():
        for vid in ids:
            if vid not in detail:
                with urllib.request.urlopen(urllib.request.Request(f"https://api.osv.dev/v1/vulns/{vid}", headers={"User-Agent": "osv-scan"}), timeout=60) as r:
                    d = json.load(r)
                sev = (d.get("database_specific") or {}).get("informational") or ""
                detail[vid] = f"{(d.get('summary') or '')[:110]}{' [informational: ' + sev + ']' if sev else ''}"
    print(json.dumps({"lockfile": lock, "registry_packages": len(pk), "packages_with_advisories": len(hits),
                      "hits": {k: [f"{i}: {detail[i]}" for i in v] for k, v in sorted(hits.items())}}, indent=1, ensure_ascii=False))
