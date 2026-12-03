#!/usr/bin/env bash
# Spike: does a headless gnome-session honour a logout inhibit? Run under dbus-run-session.
set -u
OUT=${1:-/tmp/spike}
mkdir -p "$OUT"
export XDG_DATA_HOME="$OUT/data" XDG_CONFIG_HOME="$OUT/config"
mkdir -p "$XDG_DATA_HOME/gnome-session/sessions"
cat > "$XDG_DATA_HOME/gnome-session/sessions/dewee-test.session" <<'EOF'
[GNOME Session]
Name=Dewee test
RequiredComponents=
EOF
Xvfb :99 -screen 0 1280x800x24 >"$OUT/xvfb.log" 2>&1 &
export DISPLAY=:99
sleep 2

sm() { gdbus call --session --dest org.gnome.SessionManager --object-path "${2:-/org/gnome/SessionManager}" --method "$1" "${@:3}"; }
owned() { gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus --method org.freedesktop.DBus.NameHasOwner org.gnome.SessionManager 2>/dev/null | grep -q true; }

start_session() {
  gnome-session --session=dewee-test --builtin --disable-acceleration-check >"$OUT/gnome-session-$1.log" 2>&1 &
  GS=$!
  for _ in $(seq 1 40); do owned && break; sleep 0.5; done
  owned && echo "[$1] session manager up (pid $GS)" || { echo "[$1] session manager did not start"; cat "$OUT/gnome-session-$1.log"; }
}

holder() {
  python3 - "$1" <<'PY' &
import sys
from gi.repository import Gio, GLib
bus = Gio.bus_get_sync(Gio.BusType.SESSION)
cookie = bus.call_sync("org.gnome.SessionManager", "/org/gnome/SessionManager", "org.gnome.SessionManager",
    "Inhibit", GLib.Variant("(susu)", ("sh.dewee.spike", 0, sys.argv[1], 1)), GLib.VariantType("(u)"),
    Gio.DBusCallFlags.NONE, -1, None).unpack()[0]
print("holder cookie", cookie, flush=True)
GLib.MainLoop().run()
PY
  HOLDER=$!
}

# 1. With an inhibitor: logout should be held.
start_session held
holder "Dewee has 1 draft that would be lost."
sleep 2
echo "IsInhibited(1): $(sm org.gnome.SessionManager.IsInhibited "" 1)"
for path in $(sm org.gnome.SessionManager.GetInhibitors | grep -o "/org/gnome/SessionManager/Inhibitor[0-9]*"); do
  echo "inhibitor $path: app=$(sm org.gnome.SessionManager.Inhibitor.GetAppId "$path") reason=$(sm org.gnome.SessionManager.Inhibitor.GetReason "$path") flags=$(sm org.gnome.SessionManager.Inhibitor.GetFlags "$path")"
done
echo "Logout(1): $(sm org.gnome.SessionManager.Logout "" 1 2>&1)"
sleep 10
kill -0 "$GS" 2>/dev/null && echo "[held] session still running 10s after logout" || echo "[held] session ENDED"
kill -0 "$HOLDER" 2>/dev/null && echo "[held] holder still running" || echo "[held] holder ended"
kill "$HOLDER" 2>/dev/null
sleep 5
kill -0 "$GS" 2>/dev/null && echo "[held] session still running after holder left" || echo "[held] session ended after holder left"
kill "$GS" 2>/dev/null; sleep 2

# 2. Without an inhibitor: logout should end the session.
start_session clean
echo "IsInhibited(1): $(sm org.gnome.SessionManager.IsInhibited "" 1)"
echo "Logout(1): $(sm org.gnome.SessionManager.Logout "" 1 2>&1)"
for i in $(seq 1 20); do kill -0 "$GS" 2>/dev/null || break; sleep 0.5; done
kill -0 "$GS" 2>/dev/null && echo "[clean] session still running 10s after logout" || echo "[clean] session ended"
kill "$GS" 2>/dev/null
echo "--- logs"; tail -n 30 "$OUT"/gnome-session-*.log
