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
# - A Linux broker is built on Ubuntu 24.04, for its PipeWire 1.0 headers, and must still
#   load on Ubuntu 22.04: it is linked with glibc-compat.c, and the build fails when it
#   needs a newer glibc than 22.04's.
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

# The glibc of Ubuntu 22.04, the oldest system the app runs on.
MAX_GLIBC=2.35

mkdir -p "$DEST"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
arm=""
intel=""
for triple in "$@"; do
  link=()
  case "$triple" in
    *-linux-gnu)
      "${CC:-cc}" -std=c11 -O2 -fPIC -Wall -Wextra -Werror -c "$ROOT/.github/scripts/glibc-compat.c" -o "$work/glibc-compat.o"
      link=(-- -C "link-arg=$work/glibc-compat.o")
      ;;
  esac
  (cd "$CRATES" && cargo rustc --release --locked -p "$PACKAGE" --bin "$BIN" ${FEATURES[@]+"${FEATURES[@]}"} --target "$triple" ${link[@]+"${link[@]}"})
  ext=""
  case "$triple" in *-windows-*) ext=.exe ;; esac
  case "$triple" in
    *-linux-gnu)
      # A version the loader only warns about when missing is marked WEAK and left out.
      needs=$(readelf -V "$CRATES/target/$triple/release/$BIN" | awk '/Name: GLIBC_[0-9]/ && !/Flags: WEAK/ { sub("GLIBC_", "", $3); print $3 }' | sort -Vu | tail -n 1)
      if [ -z "$needs" ] || [ "$(printf '%s\n%s\n' "$needs" "$MAX_GLIBC" | sort -V | tail -n 1)" != "$MAX_GLIBC" ]; then
        echo "::error::The Linux broker needs glibc ${needs:-unknown}; Ubuntu 22.04 has $MAX_GLIBC. See .github/scripts/glibc-compat.c."
        exit 1
      fi
      ;;
  esac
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
