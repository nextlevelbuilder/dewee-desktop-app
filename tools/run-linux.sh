#!/usr/bin/env bash
# Linux part of the Computer Use P0 spike on a GitHub-hosted VM (VM/CI evidence).
# Usage: tools/run-linux.sh x11|wayland OUT_DIR PREFIX [harness provider args...]
# x11:     Xvfb + mutter as the X11 window manager, AT-SPI bus, decoy focus window,
#          then the action session again under strace -f for egress.
# wayland: mutter --headless Wayland compositor with a virtual monitor, AT-SPI bus.
# Runs inside dbus-run-session. Every background process it starts is stopped on exit.
set -euo pipefail
mode="$1"
out="$2"
prefix="$3"
shift 3
mkdir -p "$out"
pids=()
rc=0
cleanup() {
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done
  wait 2>/dev/null || true
}
trap cleanup EXIT

export NO_AT_BRIDGE=0
export GTK_MODULES=gail:atk-bridge
/usr/libexec/at-spi-bus-launcher --launch-immediately &
pids+=($!)

if [ "$mode" = x11 ]; then
  Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp &
  pids+=($!)
  export DISPLAY=:99 XDG_SESSION_TYPE=x11 GDK_BACKEND=x11
  sleep 2
  mutter --x11 --replace --sm-disable >"$out/$prefix-mutter-x11.log" 2>&1 &
  pids+=($!)
  sleep 4
  export CU_P0_ENV_LABEL="ubuntu VM, Xvfb 1920x1080 + mutter X11 WM"
  python3 posix/harness.py --decoy --scale 1.0 --out "$out/$prefix-x11.json" "$@" || rc=1
  # Egress: the whole run again, kill path included, at full scale under strace -f,
  # plus a positive control that reaches the network. Only its egress result is
  # reported; ptrace slows it, so its timings are not used.
  trace=execve,clone,clone3,fork,vfork,connect,sendto,sendmsg,bind
  strace -f -tt -e trace=$trace -s 256 -o "$out/control.strace" \
    curl -s -o /dev/null -w 'control http %{http_code}\n' https://example.com
  strace -f -tt -e trace=$trace -s 256 -o "$out/run.strace" \
    python3 posix/harness.py --scale 1.0 --out "$out/$prefix-x11-egress-session.json" "$@" || rc=1
  python3 tools/strace_egress.py --control-log "$out/control.strace" --out "$out/$prefix-egress.json" "$out/run.strace" || rc=1
  rm -f "$out/control.strace" "$out/run.strace"
else
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-$(mktemp -d)}"
  unset DISPLAY
  mutter --headless --wayland --no-x11 --virtual-monitor 1920x1080 --wayland-display cu-p0-wl >"$out/$prefix-mutter-wayland.log" 2>&1 &
  pids+=($!)
  # Wait for the compositor's socket rather than a fixed delay (it took over 5 s
  # on some runners).
  for _ in $(seq 1 60); do [ -S "$XDG_RUNTIME_DIR/cu-p0-wl" ] && break; sleep 0.5; done
  [ -S "$XDG_RUNTIME_DIR/cu-p0-wl" ] || { echo "Wayland display did not come up" >&2; exit 1; }
  sleep 1
  export WAYLAND_DISPLAY=cu-p0-wl XDG_SESSION_TYPE=wayland GDK_BACKEND=wayland
  export CU_P0_ENV_LABEL="ubuntu VM, mutter headless Wayland 1920x1080"
  python3 posix/harness.py --scale 1.0 --out "$out/$prefix-wayland.json" "$@" || rc=1
fi
exit $rc
