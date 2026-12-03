"""Native Linux provider for the Computer Use P0 spike: AT-SPI semantic actions.

Drives only the bound process: the app is found by its AT-SPI process id, and
every element's owning process is rechecked before an effect, as are a modal
window in the same app and the stop flag. Pixels use X11 XGetImage of the
fixture's own window; under Wayland there is no per-window capture without a
portal consent dialog, so observe_pixels reports `unsupported`.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import gi  # noqa: E402

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi  # noqa: E402

from common import process_stats  # noqa: E402
from driver_common import STOP, Fail, run_loop, serve  # noqa: E402

Atspi.init()

TARGETS = {
    "101": ({Atspi.Role.TEXT, Atspi.Role.ENTRY}, "Name"),
    "102": ({Atspi.Role.PUSH_BUTTON, getattr(Atspi.Role, "BUTTON", Atspi.Role.PUSH_BUTTON)}, "Submit"),
    "103": ({Atspi.Role.CHECK_BOX}, None),
}


class Driver:
    def __init__(self):
        self.scope = None
        self.xid = 0
        self.cached = None

    def granted(self, requested):
        if self.scope is None:
            raise Fail("no_grant", "driver is not bound")
        want = self.scope if requested is None else int(requested)
        if want != self.scope:
            raise Fail("out_of_scope", f"pid {want} is not the granted pid")
        return self.scope

    def app(self, pid):
        desk = Atspi.get_desktop(0)
        for i in range(desk.get_child_count()):
            a = desk.get_child_at_index(i)
            if a is not None and a.get_process_id() == pid:
                return a
        raise Fail("no_window", f"no accessible app for pid {pid}")

    def walk(self, acc, depth=0):
        yield acc
        if depth > 40:
            return
        for i in range(acc.get_child_count()):
            c = acc.get_child_at_index(i)
            if c is not None:
                yield from self.walk(c, depth + 1)

    def find(self, pid, target):
        roles, name = TARGETS[target]
        for acc in self.walk(self.app(pid)):
            if acc.get_role() in roles and (name is None or acc.get_name() == name):
                return acc
        raise Fail("no_element", f"target {target} not found")

    def guard(self, scope, el):
        try:
            pid = el.get_process_id()
        except Exception as e:  # noqa: BLE001 - a defunct element is the stale case
            raise Fail("stale", str(e)) from e
        if pid != scope:
            raise Fail("out_of_scope", f"element pid {pid} is not the granted pid")
        states = el.get_state_set()
        if states.contains(Atspi.StateType.DEFUNCT):
            raise Fail("stale", "element is defunct")
        # A modal window of the same app blocks the main window.
        app = self.app(scope)
        for i in range(app.get_child_count()):
            w = app.get_child_at_index(i)
            if w is not None and w.get_state_set().contains(Atspi.StateType.MODAL) and w.get_state_set().contains(Atspi.StateType.SHOWING):
                raise Fail("modal_blocked", "a modal window of the target is open")
        if not states.contains(Atspi.StateType.SENSITIVE):
            raise Fail("element_disabled", "element is not sensitive")
        if STOP.is_set():
            raise Fail("stopped", "stop is set")

    def set_value(self, cmd):
        scope = self.granted(cmd.get("window_pid"))
        if cmd.get("use_cached"):
            if self.cached is None:
                raise Fail("no_cache", "nothing cached")
            el = self.cached
        else:
            el = self.find(scope, cmd.get("target", "101"))
        # `bypass_guard` exists only to measure what raw AT-SPI does under a modal.
        if cmd.get("bypass_guard") is not True:
            self.guard(scope, el)
        try:
            ok = Atspi.EditableText.set_text_contents(el, cmd.get("text", ""))
        except Exception as e:  # noqa: BLE001
            raise Fail("os_error", str(e)) from e
        if not ok:
            raise Fail("os_error", "set_text_contents returned false")
        return {}

    def action(self, el, names):
        n = Atspi.Action.get_n_actions(el)
        for i in range(n):
            if Atspi.Action.get_action_name(el, i) in names:
                if not Atspi.Action.do_action(el, i):
                    raise Fail("os_error", "do_action returned false")
                return
        raise Fail("no_pattern", f"no action among {sorted(names)}")

    def invoke(self, cmd):
        scope = self.granted(cmd.get("window_pid"))
        el = self.find(scope, cmd.get("target", "102"))
        if cmd.get("bypass_guard") is not True:
            self.guard(scope, el)
        self.action(el, {"click", "press", "activate"})
        return {}

    def toggle(self, cmd):
        scope = self.granted(cmd.get("window_pid"))
        el = self.find(scope, cmd.get("target", "103"))
        on = el.get_state_set().contains(Atspi.StateType.CHECKED)
        want = cmd.get("want")
        if want is not None and bool(want) == on:
            return {"changed": False, "on": on}
        self.guard(scope, el)
        self.action(el, {"click", "toggle", "press"})
        return {"changed": True, "was_on": on}

    def cache_edit(self, cmd):
        scope = self.granted(None)
        self.cached = self.find(scope, cmd.get("target", "101"))
        return {}

    def observe_tree(self, cmd):
        scope = self.granted(None)
        nodes = []
        for acc in self.walk(self.app(scope)):
            nodes.append({"role": acc.get_role_name(), "name": acc.get_name()})
        out = {"count": len(nodes)}
        if cmd.get("full"):
            out["nodes"] = nodes
        return out

    def observe_pixels(self, cmd):
        self.granted(None)
        if not os.environ.get("DISPLAY") or os.environ.get("XDG_SESSION_TYPE") == "wayland" or not self.xid:
            raise Fail("unsupported", "no per-window capture without X11 (Wayland needs a portal consent dialog)")
        from Xlib import X, display

        d = display.Display()
        try:
            w = d.create_resource_object("window", self.xid)
            g = w.get_geometry()
            img = w.get_image(0, 0, g.width, g.height, X.ZPixmap, 0xFFFFFFFF)
            data = img.data
            stride = len(data) // g.height if g.height else 0
            rows = sum(1 for r in range(g.height) if len(set(data[r * stride:(r + 1) * stride])) > 1)
            return {"w": g.width, "h": g.height, "non_uniform_rows": rows}
        finally:
            d.close()

    def handle(self, cmd):
        op = cmd.get("op", "")
        if op == "bind":
            self.scope = int(cmd["pid"])
            self.xid = int(cmd.get("xid") or 0)
            self.cached = None
            return {"scope": self.scope}
        if op == "clear_stop":
            # Only the supervisor (the stop authority) clears a stop; bind never does.
            STOP.clear()
            return {}
        if op == "unbind":
            self.scope = None
            self.cached = None
            return {}
        if op == "post_chars":
            raise Fail("unsupported", "no window-message path on Linux")
        if op == "run_loop":
            return run_loop(cmd, self.set_value)
        if op == "stats":
            return process_stats(os.getpid())
        fn = {"set_value": self.set_value, "invoke": self.invoke, "toggle": self.toggle, "cache_edit": self.cache_edit,
              "observe_tree": self.observe_tree, "observe_pixels": self.observe_pixels}.get(op)
        if fn is None:
            raise Fail("bad_request", f"unknown op {op}")
        return fn(cmd)


if __name__ == "__main__":
    d = Driver()
    serve(d.handle, None, {"provider": "native-atspi"})
