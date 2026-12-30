#!/usr/bin/env bash
# Builds the device broker from crates/ and places it where Tauri bundles it as a sidecar.
#
#   .github/scripts/build-device-broker.sh <beta|stable> [<target triple>...]
#
# - The cargo bin is always dewee-device-broker (package dewee-device-host). It is placed
#   under the channel's sidecar name, as the main binary is named per channel:
#   dewee-device-broker on stable, dewee-device-broker-beta on beta. The host finds its
#   sidecar by that name, and the beta and stable Linux packages never install the same
#   file in /usr/bin.
# - Channel gating: `beta` compiles with `--features staging-build` so staging workspaces
#   can exercise Computer Use when the server switch and on-device opt-in are both on;
#   `stable` compiles without `staging-build` so every command fails closed with
#   `capability_off`.
# - Each triple is built with --target and placed as
#   apps/desktop/src-tauri/binaries/<name>-<triple>, with `.exe` for a Windows triple.
#   Without a triple, the Rust host's own target is built.
# - Given both aarch64-apple-darwin and x86_64-apple-darwin, the two are also joined with
#   lipo into <name>-universal-apple-darwin. A universal Tauri build needs all three: the
#   host's build script copies the per-arch file for each arch, and the bundler takes the
#   universal one.
# - Publishes nothing; the release workflow and the CI check both run it.
set -euo pipefail

PACKAGE=dewee-device-host
BIN=dewee-device-broker

if [ "$#" -lt 1 ]; then
  echo "usage: $0 <beta|stable> [<target triple>...]" >&2
  exit 2
fi
case "$1" in
  beta)
    NAME="$BIN-beta"
    FEATURES=(--features staging-build)
    ;;
  stable)
    NAME="$BIN"
    FEATURES=()
    ;;
  *)
    echo "::error::Unknown release channel \"$1\"; expected beta or stable"
    exit 2
    ;;
esac
shift

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
CRATES="$ROOT/crates"
DEST="$ROOT/apps/desktop/src-tauri/binaries"

if [ "$#" -eq 0 ]; then
  host=$(rustc -vV | sed -n 's/^host: //p')
  if [ -z "$host" ]; then
    echo "::error::Could not read the Rust host target from rustc -vV"
    exit 1
  fi
  set -- "$host"
fi

# Say plainly when the broker crate is not in this checkout, rather than leaving a bare
# cargo error.
metadata=$(cd "$CRATES" && cargo metadata --locked --no-deps --format-version 1)
if ! jq -e --arg p "$PACKAGE" --arg b "$BIN" \
  '.packages[] | select(.name == $p) | .targets[] | select(.name == $b and (.kind | index("bin")))' \
  <<<"$metadata" >/dev/null; then
  echo "::error::crates/ has no package $PACKAGE with the bin $BIN, so the device broker sidecar cannot be built. The crate that adds it must be merged into this branch first."
  exit 1
fi

mkdir -p "$DEST"
arm=""
intel=""
for triple in "$@"; do
  (cd "$CRATES" && cargo build --release --locked -p "$PACKAGE" --bin "$BIN" ${FEATURES[@]+"${FEATURES[@]}"} --target "$triple")
  ext=""
  case "$triple" in *-windows-*) ext=.exe ;; esac
  cp "$CRATES/target/$triple/release/$BIN$ext" "$DEST/$NAME-$triple$ext"
  case "$triple" in
    aarch64-apple-darwin) arm="$DEST/$NAME-$triple" ;;
    x86_64-apple-darwin) intel="$DEST/$NAME-$triple" ;;
  esac
done

if [ -n "$arm" ] && [ -n "$intel" ]; then
  universal="$DEST/$NAME-universal-apple-darwin"
  lipo -create -output "$universal" "$arm" "$intel"
  lipo "$universal" -verify_arch arm64 x86_64
  lipo -info "$universal"
fi

ls -l "$DEST"
