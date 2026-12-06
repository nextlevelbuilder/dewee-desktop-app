#!/usr/bin/env bash
# Reads a real PipeWire video stream with the Linux provider's Wayland capture reader: a
# private PipeWire daemon and session manager, and a GStreamer test source as the stream.
# Run it inside a private session bus, from the repository root:
#
#   dbus-run-session -- .github/scripts/pipewire-capture-test.sh
#
# Needs pipewire, wireplumber, pipewire-bin (pw-dump), gstreamer1.0-pipewire,
# gstreamer1.0-tools, gstreamer1.0-plugins-base and jq.
set -euo pipefail

runtime="$(mktemp -d)"
export XDG_RUNTIME_DIR="$runtime" PIPEWIRE_RUNTIME_DIR="$runtime"
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  rm -rf "$runtime"
}
trap cleanup EXIT

pipewire >"$runtime/pipewire.log" 2>&1 &
pids+=("$!")
sleep 1
wireplumber >"$runtime/wireplumber.log" 2>&1 &
pids+=("$!")
sleep 2
gst-launch-1.0 -q videotestsrc pattern=smpte is-live=true \
  ! video/x-raw,format=BGRx,width=320,height=240,framerate=30/1 \
  ! pipewiresink mode=provide \
  stream-properties="p,media.class=Video/Source,node.name=dewee-test-source" \
  >"$runtime/gstreamer.log" 2>&1 &
pids+=("$!")

node=""
for _ in $(seq 1 50); do
  node="$(pw-dump 2>/dev/null | jq -r '.[]
    | select(.type == "PipeWire:Interface:Node")
    | select(.info.props["node.name"] == "dewee-test-source") | .id' | head -n 1)"
  [ -n "$node" ] && break
  sleep 0.2
done
if [ -z "$node" ]; then
  echo "::error::the test source never appeared in PipeWire" >&2
  tail -n 20 "$runtime"/*.log >&2
  exit 1
fi

cd crates
DEWEE_PIPEWIRE_NODE="$node" cargo test --locked -p dewee-provider-linux --lib \
  wayland::pipewire -- --ignored
