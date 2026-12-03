"""Per-process network egress from an `strace -f` log (Linux, CI virtual machines).

  strace -f -tt -e trace=execve,clone,clone3,fork,vfork,connect,sendto,sendmsg,bind -s 256 -o run.strace <command>
  python3 tools/strace_egress.py --control-log ctl.strace --out egress.json run.strace

Every connect/sendto/sendmsg with an AF_INET or AF_INET6 address is attributed to
the program its pid last exec'd. Loopback is counted apart from off-machine
traffic; any port-53 destination (including the loopback resolver stub) counts as
a DNS lookup. AF_UNIX traffic (D-Bus, AT-SPI, X11) is local IPC and only counted.
The control log comes from a process known to reach the network (curl); the
result is valid only if the parser finds off-machine traffic and a DNS lookup
there.
"""

import argparse
import json
import os
import re
import sys

LINE = re.compile(r"^(\d+)\s+(?:\S+\s+)?(execve|clone3?|fork|vfork|connect|sendto|sendmsg|bind)\((.*)$")
# With -f, a call interrupted by another process's line is split into
# "call(args <unfinished ...>" and "<... call resumed>...) = ret".
RESUMED = re.compile(r"^(\d+)\s+(?:\S+\s+)?<\.\.\. (execve|clone3?|fork|vfork) resumed>(.*)$")
EXEC = re.compile(r'^"([^"]+)", \["[^"]*"(?:, "([^"]*)")?')
INET = re.compile(r'sa_family=AF_INET6?, sin6?_port=htons\((\d+)\),.*?(?:inet_addr\("([^"]+)"\)|inet_pton\(AF_INET6, "([^"]+)")')


def loopback(addr):
    return addr.startswith("127.") or addr in ("::1", "::ffff:127.0.0.1") or addr.startswith("::ffff:127.")


def parse(path):
    prog = {}
    per = {}
    execs = {}
    unix = 0
    pending_exec = {}
    pids_seen = set()

    def exec_done(pid, name):
        prog[pid] = name
        execs[name] = execs.get(name, 0) + 1

    def clone_done(pid, tail):
        # Threads and forked children inherit the name until they exec.
        ret = tail.rstrip().rsplit("=", 1)[-1].strip().split()
        if ret and ret[0].isdigit() and pid in prog:
            prog.setdefault(ret[0], prog[pid])

    with open(path, encoding="utf-8", errors="replace") as f:
        for raw in f:
            r = RESUMED.match(raw)
            if r:
                pid, call, tail = r.group(1), r.group(2), r.group(3)
                pids_seen.add(pid)
                if call == "execve":
                    name = pending_exec.pop(pid, None)
                    if name and tail.rstrip().endswith("= 0"):
                        exec_done(pid, name)
                else:
                    clone_done(pid, tail)
                continue
            m = LINE.match(raw)
            if not m:
                continue
            pid, call, rest = m.group(1), m.group(2), m.group(3)
            pids_seen.add(pid)
            unfinished = rest.rstrip().endswith("<unfinished ...>")
            if call == "execve":
                e = EXEC.match(rest)
                if e:
                    name = os.path.basename(e.group(1))
                    # An interpreter is named by its script, so each spike process is told apart.
                    if name.startswith("python") and e.group(2) and not e.group(2).startswith("-"):
                        name = os.path.basename(e.group(2))
                    if unfinished:
                        pending_exec[pid] = name
                    elif raw.rstrip().endswith("= 0"):
                        exec_done(pid, name)
                continue
            if call in ("clone", "clone3", "fork", "vfork"):
                if not unfinished:
                    clone_done(pid, rest)
                continue
            if "AF_UNIX" in rest or "AF_NETLINK" in rest:
                unix += 1
                continue
            i = INET.search(rest)
            if not i:
                continue
            port = int(i.group(1))
            addr = i.group(2) or i.group(3) or ""
            name = prog.get(pid, f"pid {pid}")
            s = per.setdefault(name, {"pids": set(), "loopback": 0, "offbox": 0, "offbox_endpoints": set(), "dns_lookups": 0})
            s["pids"].add(int(pid))
            if call == "bind":
                continue
            if port == 53:
                s["dns_lookups"] += 1
            if loopback(addr):
                s["loopback"] += 1
            else:
                s["offbox"] += 1
                s["offbox_endpoints"].add(f"{addr}:{port}")
    out = {k: {"pids": sorted(v["pids"]), "loopback_calls": v["loopback"], "offbox_calls": v["offbox"],
               "offbox_endpoints": sorted(v["offbox_endpoints"]), "dns_lookups": v["dns_lookups"]} for k, v in sorted(per.items())}
    totals = {"traced_pids": len(pids_seen), "offbox_calls_all_pids": sum(v["offbox"] for v in per.values()),
              "dns_lookups_all_pids": sum(v["dns_lookups"] for v in per.values())}
    return out, unix, execs, totals


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--control-log", required=True)
    ap.add_argument("--control-image", default="curl")
    ap.add_argument("log")
    a = ap.parse_args()
    ctl, _, _, _ = parse(a.control_log)
    c = ctl.get(a.control_image, {})
    control_ok = c.get("offbox_calls", 0) > 0 and c.get("dns_lookups", 0) > 0
    per, unix, execs, totals = parse(a.log)
    result = {
        "method": "strace -f over the whole run: execve, connect, sendto, sendmsg, bind; AF_INET/AF_INET6 attributed to the exec'd program",
        "positive_control": {"image": a.control_image, "offbox_calls": c.get("offbox_calls", 0), "dns_lookups": c.get("dns_lookups", 0), "passed": control_ok},
        "local_ipc_calls": unix,
        "programs_started": dict(sorted(execs.items())),
        "totals": totals,
        "per_program": per,
    }
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)
    print(json.dumps({"control_passed": control_ok, "programs_started": dict(sorted(execs.items())), "totals": totals,
                      "programs_with_offbox": {k: v["offbox_calls"] for k, v in per.items() if v["offbox_calls"]}}))
    if not control_ok:
        sys.exit(2)


if __name__ == "__main__":
    main()
