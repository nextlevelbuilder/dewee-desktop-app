#!/usr/bin/env bash
# Spike: does a headless gnome-shell list an inhibitor (by its desktop file) in its
# end-session dialog? Run under dbus-run-session.
set -u
OUT=${1:-/tmp/shell-spike}
mkdir -p "$OUT"
export XDG_DATA_HOME="$OUT/data" XDG_CONFIG_HOME="$OUT/config" XDG_RUNTIME_DIR="$OUT/run"
mkdir -p "$XDG_DATA_HOME/gnome-session/sessions" "$XDG_DATA_HOME/applications" "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
printf '[GNOME Session]\nName=Dewee test\nRequiredComponents=\n' > "$XDG_DATA_HOME/gnome-session/sessions/dewee-test.session"
printf '[Desktop Entry]\nType=Application\nName=Dewee\nExec=/bin/true\nIcon=dewee-desktop\n' > "$XDG_DATA_HOME/applications/Dewee.desktop"

gnome-shell --help 2>&1 | head -40
sm() { gdbus call --session --dest org.gnome.SessionManager --object-path /org/gnome/SessionManager --method "$@"; }
shell() { gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell --method "$@"; }
owned() { gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus --method org.freedesktop.DBus.NameHasOwner "$1" 2>/dev/null | grep -q true; }

gnome-shell --wayland --headless --unsafe-mode --virtual-monitor 1280x800 >"$OUT/gnome-shell.log" 2>&1 &
SHELL_PID=$!
for _ in $(seq 1 60); do owned org.gnome.Shell && break; sleep 0.5; done
echo "shell: $(owned org.gnome.Shell && echo up || echo down)"
sleep 3
export DISPLAY=:0 WAYLAND_DISPLAY=wayland-0
gnome-session --session=dewee-test --builtin --disable-acceleration-check >"$OUT/gnome-session.log" 2>&1 &
GS=$!
for _ in $(seq 1 40); do owned org.gnome.SessionManager && break; sleep 0.5; done
echo "session manager: $(owned org.gnome.SessionManager && echo up || echo down)"
sleep 3
echo "session manager after 3 s: $(owned org.gnome.SessionManager && echo up || echo down)"

python3 - <<'PY' &
from gi.repository import Gio, GLib
bus = Gio.bus_get_sync(Gio.BusType.SESSION)
cookie = bus.call_sync("org.gnome.SessionManager", "/org/gnome/SessionManager", "org.gnome.SessionManager",
    "Inhibit", GLib.Variant("(susu)", ("Dewee", 0, "Dewee has 1 draft that would be lost.", 1)), GLib.VariantType("(u)"),
    Gio.DBusCallFlags.NONE, -1, None).unpack()[0]
print("holder cookie", cookie, flush=True)
GLib.MainLoop().run()
PY
HOLDER=$!
sleep 2
echo "IsInhibited: $(sm org.gnome.SessionManager.IsInhibited 1)"
echo "Logout(1): $(sm org.gnome.SessionManager.Logout 1 2>&1)"
sleep 5
LABELS='const St = imports.gi.St; const out = []; const walk = (a) => { if (a instanceof St.Label && a.is_mapped() && a.text) out.push(a.text); for (const c of a.get_children()) walk(c); }; walk(global.stage); JSON.stringify(out)'
echo "labels: $(shell org.gnome.Shell.Eval "$LABELS" 2>&1)"
gdbus call --session --dest org.gnome.Shell.Screenshot --object-path /org/gnome/Shell/Screenshot --method org.gnome.Shell.Screenshot.Screenshot false false "$OUT/dialog.png" 2>&1
for i in $(seq 1 14); do sleep 5; kill -0 "$GS" 2>/dev/null || { echo "session ended after about $((i * 5 + 5)) s"; break; }; done
kill -0 "$GS" 2>/dev/null && echo "session still running after 75 s"
kill "$HOLDER" "$SHELL_PID" "$GS" 2>/dev/null
echo "--- shell log"; tail -n 40 "$OUT/gnome-shell.log"
echo "--- session log"; tail -n 60 "$OUT/gnome-session.log"
