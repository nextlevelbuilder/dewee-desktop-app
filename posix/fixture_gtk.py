"""GTK 3 fixture for the Linux part of the Computer Use P0 spike.

Same JSON-lines protocol as the Win32 fixture: events on stdout, commands on
stdin (state, recreate_edit, open_modal, close_modal, quit). The three controls
carry accessible names the drivers look up: "Name", "Submit", "Đồng ý (agree)".
Usage: python3 fixture_gtk.py --label A --x 100 --y 100 [--focus]
"""

import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import gi  # noqa: E402

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GLib, Gtk  # noqa: E402

from common import emit, now_us, stdin_watchdog  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("--label", default="A")
ap.add_argument("--x", type=int, default=100)
ap.add_argument("--y", type=int, default=100)
ap.add_argument("--focus", action="store_true", help="decoy use, CI only: take the focus when shown")
args = ap.parse_args()
label = args.label
st = {"submits": 0, "text_events": 0, "modal": None}


def ev(name, **kw):
    d = {"ev": name, "label": label, "ts": now_us()}
    d.update(kw)
    emit(d)


win = Gtk.Window(title=f"CuP0Fixture GTK {label}")
win.set_default_size(440, 200)
win.move(args.x, args.y)
# Do not take focus when mapped, the same intent as WS_EX_NOACTIVATE.
win.set_focus_on_map(args.focus)
win.set_accept_focus(True)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
win.add(box)


def new_edit():
    e = Gtk.Entry()
    e.get_accessible().set_name("Name")

    def changed(w):
        st["text_events"] += 1
        ev("text", text=w.get_text())

    e.connect("changed", changed)
    return e


edit = new_edit()
box.pack_start(edit, False, False, 0)
submit = Gtk.Button(label="Submit")
submit.get_accessible().set_name("Submit")


def on_submit(_b):
    st["submits"] += 1
    ev("submit", count=st["submits"], text=edit.get_text(), checked=check.get_active())


submit.connect("clicked", on_submit)
box.pack_start(submit, False, False, 0)
check = Gtk.CheckButton(label="Đồng ý (agree)")
check.connect("toggled", lambda c: ev("check", checked=c.get_active()))
box.pack_start(check, False, False, 0)
win.connect("focus-in-event", lambda *_: ev("activate"))
win.connect("destroy", lambda *_: Gtk.main_quit())
win.show_all()
if args.focus:
    win.present()


def xid():
    w = win.get_window()
    try:
        return w.get_xid()
    except AttributeError:
        return 0


def state():
    ev("state", text=edit.get_text(), checked=check.get_active(), submits=st["submits"],
       text_events=st["text_events"], modal=st["modal"] is not None,
       enabled=win.get_sensitive() and st["modal"] is None, exstyle=None)


def command(line):
    global edit
    c = line.strip()
    if c == "state":
        state()
    elif c == "recreate_edit":
        text = edit.get_text()
        pos = box.get_children().index(edit)
        box.remove(edit)
        edit = new_edit()
        edit.set_text(text)
        box.pack_start(edit, False, False, 0)
        box.reorder_child(edit, pos)
        edit.show()
        ev("recreated", edit_hwnd=0)
    elif c == "open_modal" and st["modal"] is None:
        d = Gtk.Window(title="Fixture modal", transient_for=win, modal=True)
        d.set_focus_on_map(False)
        d.add(Gtk.Label(label="Fixture modal"))
        d.show_all()
        st["modal"] = d
        ev("modal_open")
    elif c == "close_modal" and st["modal"] is not None:
        st["modal"].destroy()
        st["modal"] = None
        ev("modal_closed")
    elif c == "quit":
        Gtk.main_quit()
    return False


def on_eof():
    GLib.idle_add(Gtk.main_quit)
    GLib.timeout_add(2000, lambda: os._exit(0))


stdin_watchdog(lambda line: GLib.idle_add(command, line), on_eof)
GLib.idle_add(lambda: (ev("ready", pid=os.getpid(), hwnd=xid(), edit_hwnd=0, dpi=None, toolkit="gtk3",
                          backend=type(Gdk.Display.get_default()).__name__), False)[1])
Gtk.main()
