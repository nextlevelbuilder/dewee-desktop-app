#!/usr/bin/env bash
# Runs a command in a D-Bus session of its own with an unlocked, throwaway secret service and
# a throwaway home and runtime folder, so a test's broker keeps its install key as on a real
# Linux desktop and nothing touches the caller's keyring. Everything it starts ends with it.
#
#   .github/scripts/with-test-keyring.sh <command>...
set -euo pipefail

self="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"

if [ "${DEWEE_TEST_KEYRING:-}" != 1 ]; then
  home="$(mktemp -d "${TMPDIR:-/tmp}/test-keyring.XXXXXX")"
  trap 'rm -rf "$home"' EXIT
  mkdir -m 700 "$home/runtime"
  # The toolchain stays where it is; only the person's folders move.
  DEWEE_TEST_KEYRING=1 CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}" \
    RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}" \
    HOME="$home" XDG_RUNTIME_DIR="$home/runtime" \
    dbus-run-session -- "$self" "$@"
  exit
fi

# A fixed password is fine here: the keyring lives in the throwaway home above.
printf 'test' | gnome-keyring-daemon --foreground --unlock --components=secrets >/dev/null &
keyring=$!
trap 'kill "$keyring" 2>/dev/null || true' EXIT

for _ in $(seq 1 50); do
  if dbus-send --session --print-reply --dest=org.freedesktop.DBus /org/freedesktop/DBus \
    org.freedesktop.DBus.GetNameOwner string:org.freedesktop.secrets >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done

"$@"
