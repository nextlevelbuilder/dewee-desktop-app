"""The GTK 3 windows the element actions' self-test works on, each run as a process of its
own, so a real toolkit publishes a real accessibility tree.

`app` is the window the agent is granted: fields, a password field, a check box, a slider,
a combo box, a menu button, a modal dialog and list rows. `login` is a user name, a password
and a field of several lines, for the checks before typing. `person` stands for the person:
one entry with the keyboard focus, which also owns the clipboard. `big` is a list large
enough that reading it takes a while, for the stop latency.

It reads one JSON command per line on standard input and answers each with one JSON line.
"""

import json
import sys
import time

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GLib, Gtk  # noqa: E402

role, title, x, y = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
PASSWORD = "selftest-password"
count = {"saved": 0, "confirmed": 0, "deleted": 0}
widgets = {}

# What covers another window is one the window manager does not place.
kind = Gtk.WindowType.POPUP if role == "cover" else Gtk.WindowType.TOPLEVEL
window = Gtk.Window(type=kind, title=title)
window.connect("destroy", Gtk.main_quit)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)


def named(widget, name):
    widget.get_accessible().set_name(name)
    return widget


def counted(name):
    def clicked(_button):
        count[name] += 1

    return clicked


def save_button():
    button = Gtk.Button(label="Save")
    button.connect("clicked", counted("saved"))
    return button


def open_dialog(_button):
    dialog = Gtk.Dialog(title="Selftest dialog", transient_for=window, modal=True)
    dialog.add_button("Confirm", Gtk.ResponseType.OK)

    def answered(d, _response):
        count["confirmed"] += 1
        d.destroy()

    dialog.connect("response", answered)
    dialog.show_all()


def app():
    box.add(Gtk.Label(label="Title:"))
    widgets["title"] = named(Gtk.Entry(), "Title")
    widgets["title"].set_text("old title")
    box.add(widgets["title"])
    widgets["password"] = named(Gtk.Entry(), "Password")
    widgets["password"].set_visibility(False)
    widgets["password"].set_text(PASSWORD)
    box.add(widgets["password"])
    view = named(Gtk.TextView(), "Notes")
    view.set_size_request(-1, 60)
    widgets["notes"] = view.get_buffer()
    box.add(view)
    widgets["check"] = Gtk.CheckButton(label="Enable")
    box.add(widgets["check"])
    widgets["volume"] = Gtk.Scale.new_with_range(Gtk.Orientation.HORIZONTAL, 0, 100, 1)
    box.add(named(widgets["volume"], "Volume"))
    combo = Gtk.ComboBoxText()
    combo.append_text("first choice")
    combo.append_text("second choice")
    combo.set_active(0)
    box.add(combo)
    more = Gtk.MenuButton()
    menu = Gtk.Menu()
    menu.append(Gtk.MenuItem(label="Menu entry"))
    menu.show_all()
    more.set_popup(menu)
    box.add(named(more, "More"))
    dialog = Gtk.Button(label="Open dialog")
    dialog.connect("clicked", open_dialog)
    box.add(dialog)
    widgets["save"] = save_button()
    widgets["save_at"] = len(box.get_children())
    box.add(widgets["save"])
    rows = Gtk.ListBox()
    for name in ("report.txt", "notes.txt"):
        row = Gtk.ListBoxRow()
        line = Gtk.Box(spacing=6)
        label = Gtk.Label(label=name)
        widgets.setdefault("row", label)
        line.add(label)
        delete = Gtk.Button(label="Delete")
        delete.connect("clicked", counted("deleted"))
        line.add(delete)
        row.add(line)
        rows.add(row)
    box.add(rows)
    # Its role is a push button's; pressing it would open the person's browser.
    box.add(Gtk.LinkButton(uri="https://example.invalid/help", label="Help online"))
    window.add(box)


def login():
    widgets["title"] = named(Gtk.Entry(), "User")
    box.add(widgets["title"])
    widgets["password"] = named(Gtk.Entry(), "Password")
    widgets["password"].set_visibility(False)
    box.add(widgets["password"])
    view = named(Gtk.TextView(), "Notes")
    view.set_size_request(-1, 80)
    widgets["view"] = view
    box.add(view)
    window.add(box)


def person():
    widgets["title"] = Gtk.Entry()
    box.add(widgets["title"])
    window.add(box)


def big():
    rows = Gtk.ListBox()
    for n in range(1500):
        row = Gtk.ListBoxRow()
        row.add(Gtk.Label(label=f"row {n}"))
        rows.add(row)
    scrolled = Gtk.ScrolledWindow()
    scrolled.add(rows)
    window.add(scrolled)


def plain(colour, mark=None):
    """A window of one colour, with a patch of `mark` when given."""
    style = Gtk.CssProvider()
    css = f"window {{ background: {colour}; }}"
    fixed = Gtk.Fixed()
    if mark:
        css += f" #mark {{ background: {mark}; }}"
        patch = Gtk.EventBox()
        patch.set_name("mark")
        patch.set_size_request(90, 70)
        fixed.put(patch, 40, 40)
    style.load_from_data(css.encode())
    Gtk.StyleContext.add_provider_for_screen(
        Gdk.Screen.get_default(), style, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
    )
    window.add(fixed)


def painted():
    plain("#00a000", "#0000c0")


def cover():
    plain("#ff8c00")
    window.set_size_request(440, 400)


roles = {"app": app, "login": login, "person": person, "big": big, "painted": painted, "cover": cover}
roles[role]()
window.set_default_size(360, 300 if role != "app" else 600)
window.move(x, y)
window.show_all()
if role == "person":
    widgets["title"].grab_focus()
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
    if name == "state":
        state = dict(count)
        for key in ("title", "password"):
            if key in widgets:
                state[key] = widgets[key].get_text()
        if "notes" in widgets:
            start, end = widgets["notes"].get_bounds()
            state["notes"] = widgets["notes"].get_text(start, end, True)
            state["checked"] = widgets["check"].get_active()
            state["volume"] = widgets["volume"].get_value()
        answer(state)
    elif name == "login":
        start, end = widgets["view"].get_buffer().get_bounds()
        answer(
            {
                "user": widgets["title"].get_text(),
                "password": widgets["password"].get_text(),
                "notes": widgets["view"].get_buffer().get_text(start, end, True),
            }
        )
    elif name == "clear":
        widgets["title"].set_text("")
        widgets["password"].set_text("")
        widgets["view"].get_buffer().set_text("")
        answer({})
    elif name == "focus":
        widgets[{"user": "title", "password": "password", "notes": "view"}[request["on"]]].grab_focus()
        answer({})
    elif name == "where":
        # The middle of each field, on the screen.
        _, ox, oy = window.get_window().get_origin()
        where = {}
        for key, widget in (("user", "title"), ("password", "password"), ("notes", "view")):
            area = widgets[widget].get_allocation()
            x, y = widgets[widget].translate_coordinates(window, area.width // 2, area.height // 2)
            where[key] = [ox + x, oy + y]
        answer(where)
    elif name == "replace":
        # Another button, of the same name, where the first one was.
        widgets["save"].destroy()
        widgets["save"] = save_button()
        box.add(widgets["save"])
        box.reorder_child(widgets["save"], widgets["save_at"])
        widgets["save"].show()
        answer({})
    elif name == "relabel":
        widgets["row"].set_text(request["text"])
        answer({})
    elif name == "iconify":
        window.iconify()
        answer({})
    elif name == "deiconify":
        window.present()
        answer({})
    elif name == "move":
        window.move(request["x"], request["y"])
        answer({})
    elif name == "copy":
        clipboard.set_text(request["text"], -1)
        answer({})
    elif name == "hang":
        # The main thread, which answers the accessibility bus, stops for a while.
        answer({})
        GLib.idle_add(lambda: time.sleep(request["seconds"]))
    elif name == "dialog":
        # The modal dialog, opened as its button opens it.
        open_dialog(None)
        answer({})
    elif name == "paste_read":
        answer({"text": clipboard.wait_for_text()})
    else:
        answer({"error": "unknown command"})
    return True


GLib.io_add_watch(sys.stdin, GLib.IO_IN | GLib.IO_HUP, command)
GLib.idle_add(lambda: answer({"ready": True}))
Gtk.main()
