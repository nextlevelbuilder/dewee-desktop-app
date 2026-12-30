"""A GTK 3 window with one text view, run by the Linux parity self-test as a process of
its own: a real toolkit that receives the typed text and owns, or reads, the clipboard.

It reads one JSON command per line on standard input and answers each with one JSON line.
"""

import json
import sys
import time

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GLib, Gtk  # noqa: E402

title, x, y = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])

window = Gtk.Window(title=title)
window.set_default_size(520, 420)
view = Gtk.TextView()
view.set_wrap_mode(Gtk.WrapMode.CHAR)
window.add(view)
window.connect("destroy", Gtk.main_quit)
window.move(x, y)
window.show_all()
view.grab_focus()
buffer = view.get_buffer()
clipboard = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)


def answer(value):
    sys.stdout.write(json.dumps(value) + "\n")
    sys.stdout.flush()


def command(source, _condition):
    line = source.readline()
    if not line:
        Gtk.main_quit()
        return False
    request = json.loads(line)
    name = request["cmd"]
    if name == "text":
        start, end = buffer.get_bounds()
        answer({"text": buffer.get_text(start, end, True)})
    elif name == "clear":
        buffer.set_text("")
        view.grab_focus()
        answer({})
    elif name == "paste_read":
        answer({"text": clipboard.wait_for_text()})
    elif name == "busy":
        # Answers first, then handles no event for a while, as an app loading fonts,
        # laying out a long document or collecting garbage does.
        answer({})
        GLib.timeout_add(20, lambda: time.sleep(request["ms"] / 1000) and False)
    elif name == "copy":
        clipboard.set_text(request["text"], -1)
        answer({})
    else:
        answer({"error": "unknown command"})
    return True


GLib.io_add_watch(sys.stdin, GLib.IO_IN | GLib.IO_HUP, command)
GLib.idle_add(lambda: answer({"ready": True}))
Gtk.main()
