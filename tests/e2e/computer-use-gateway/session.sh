#!/usr/bin/env bash
# Runs the harness in a D-Bus session of its own with an unlocked, throwaway secret service, so
# the broker's install key is kept as on a real Linux desktop and nothing touches the caller's
# keyring. Everything it starts ends with it.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "${DEWEE_E2E_IN_SESSION:-}" != 1 ]; then
  home="$(mktemp -d "${TMPDIR:-/tmp}/cu-e2e-home.XXXXXX")"
  trap 'rm -rf "$home"' EXIT
  mkdir -m 700 "$home/runtime"
  DEWEE_E2E_IN_SESSION=1 DEWEE_E2E_REAL_HOME="$HOME" HOME="$home" XDG_RUNTIME_DIR="$home/runtime" \
    dbus-run-session -- "$here/session.sh" "$@"
  exit
fi

# A fixed password is fine here: the keyring lives in the throwaway home above.
printf 'e2e' | gnome-keyring-daemon --foreground --unlock --components=secrets >/dev/null &
keyring=$!
trap 'kill "$keyring" 2>/dev/null || true' EXIT

for _ in $(seq 1 50); do
  if dbus-send --session --print-reply --dest=org.freedesktop.DBus /org/freedesktop/DBus \
    org.freedesktop.DBus.GetNameOwner string:org.freedesktop.secrets >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done

node "$here/run.mjs" "$@"
