"""Records what Cua Driver left behind after the spike's runs.

Usage: python -I tools/residue_check.py --out results/cua-residue.json HOME [HOME ...]

Checks, without printing any absolute user path:
- every file in each private home directory the harness gave Cua (name and size);
- leftover screenshots (`*.png`) in those homes;
- entries whose name contains "cua" directly under %APPDATA%, %LOCALAPPDATA%,
  %USERPROFILE% and %TEMP%, the usual places a tool keeps state;
- scheduled tasks, named pipes and running processes whose name contains "cua".
Windows only.
"""

import argparse
import datetime
import json
import os
import subprocess
import sys


def home_listing(home):
    files = []
    for root, _dirs, names in os.walk(home):
        for n in names:
            p = os.path.join(root, n)
            files.append({"path": os.path.relpath(p, home).replace("\\", "/"), "bytes": os.path.getsize(p)})
    return files


def named_entries(var):
    base = os.environ.get(var)
    if not base or not os.path.isdir(base):
        return {"checked": False}
    try:
        hits = sorted(n for n in os.listdir(base) if "cua" in n.lower())
    except OSError as e:
        return {"checked": False, "error": type(e).__name__}
    return {"checked": True, "entries": [f"%{var}%/{n}" for n in hits]}


def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", check=False)
    if r.returncode != 0:
        raise RuntimeError(f"{cmd[0]} exited {r.returncode}")
    return r.stdout


def scheduled_tasks():
    out = run(["schtasks", "/query", "/fo", "csv", "/nh"])
    names = {line.split('","')[0].strip('"') for line in out.splitlines() if line.strip()}
    return sorted(n for n in names if "cua" in n.lower())


def pipes():
    names = os.listdir(r"\\.\pipe\\")
    return sorted(n for n in names if "cua" in n.lower())


def processes():
    out = run(["tasklist", "/fo", "csv", "/nh"])
    names = [line.split('","')[0].strip('"') for line in out.splitlines() if line.strip()]
    return sorted({n for n in names if "cua" in n.lower()})


def main():
    if sys.platform != "win32":
        sys.exit("residue_check runs on Windows only")
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("homes", nargs="+")
    a = ap.parse_args()
    homes = {}
    for h in a.homes:
        if not os.path.isdir(h):
            sys.exit(f"not a directory: {os.path.basename(h)}")
        files = home_listing(h)
        homes[os.path.basename(os.path.normpath(h))] = {
            "files": files,
            "png_files": [f["path"] for f in files if f["path"].lower().endswith(".png")],
        }
    result = {
        "checked_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
        "homes": homes,
        "named_entries": {v: named_entries(v) for v in ("APPDATA", "LOCALAPPDATA", "USERPROFILE", "TEMP")},
        "scheduled_tasks_named_cua": scheduled_tasks(),
        "pipes_named_cua": pipes(),
        "processes_named_cua": processes(),
    }
    with open(a.out, "w", encoding="utf-8", newline="\n") as f:
        json.dump(result, f, indent=2)
        f.write("\n")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
