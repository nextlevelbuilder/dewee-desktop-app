"""Native macOS provider for the Computer Use P0 spike: Accessibility (AX) actions.

Public API only: AXUIElement attributes and actions, no private SPI, no event
posting, no cursor moves and no clipboard. Drives only the bound process; before
every effect it rechecks the element's owning pid, a sheet or modal window on
the target app, the element's enabled state and the stop flag. Pixels use
CGWindowListCreateImage of the fixture's own window id, which needs the Screen
Recording permission; without it observe_pixels reports the error.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import ApplicationServices as AS  # noqa: E402
import Quartz  # noqa: E402

from common import process_stats  # noqa: E402
from driver_common import STOP, Fail, run_loop, serve  # noqa: E402

AX_INVALID = -25202  # kAXErrorInvalidUIElement
AX_CANNOT_COMPLETE = -25204


def attr(el, name):
    err, val = AS.AXUIElementCopyAttributeValue(el, name, None)
    if err == AX_INVALID:
        raise Fail("stale", "element is no longer valid")
    if err != 0:
        return None
    return val


class Driver:
    def __init__(self):
        self.scope = None
        self.wid = 0
        self.cached = None
        self.bypass = False

    def granted(self, requested):
        if self.scope is None:
            raise Fail("no_grant", "driver is not bound")
        want = self.scope if requested is None else int(requested)
        if want != self.scope:
            raise Fail("out_of_scope", f"pid {want} is not the granted pid")
        return self.scope

    def walk(self, el, depth=0):
        yield el
        if depth > 30:
            return
        for ch in attr(el, "AXChildren") or []:
            yield from self.walk(ch, depth + 1)

    def find(self, pid, ident):
        root = AS.AXUIElementCreateApplication(pid)
        for el in self.walk(root):
            if attr(el, "AXIdentifier") == ident:
                return el
        raise Fail("no_element", f"identifier {ident} not found")

    def guard(self, scope, el):
        if self.bypass:
            return
        err, pid = AS.AXUIElementGetPid(el, None)
        if err != 0:
            raise Fail("stale", f"AXUIElementGetPid error {err}")
        if pid != scope:
            raise Fail("out_of_scope", f"element pid {pid} is not the granted pid")
        window = attr(el, "AXWindow")
        if window is not None:
            for ch in attr(window, "AXChildren") or []:
                if attr(ch, "AXRole") == "AXSheet":
                    raise Fail("modal_blocked", "a sheet is open on the target window")
        app = AS.AXUIElementCreateApplication(scope)
        for w in attr(app, "AXWindows") or []:
            if attr(w, "AXModal"):
                raise Fail("modal_blocked", "a modal window of the target is open")
        if attr(el, "AXEnabled") is False:
            raise Fail("element_disabled", "element is not enabled")
        if STOP.is_set():
            raise Fail("stopped", "stop is set")

    def check(self, err, what):
        if err == AX_INVALID:
            raise Fail("stale", f"{what}: element is no longer valid")
        if err != 0:
            raise Fail("os_error", f"{what}: AX error {err}")

    def set_value(self, cmd):
        scope = self.granted(cmd.get("window_pid"))
        if cmd.get("use_cached"):
            if self.cached is None:
                raise Fail("no_cache", "nothing cached")
            el = self.cached
        else:
            el = self.find(scope, cmd.get("target", "101"))
        self.bypass = cmd.get("bypass_guard") is True
        try:
            self.guard(scope, el)
        finally:
            self.bypass = False
        self.check(AS.AXUIElementSetAttributeValue(el, "AXValue", cmd.get("text", "")), "set AXValue")
        return {}

    def invoke(self, cmd):
        scope = self.granted(cmd.get("window_pid"))
        el = self.find(scope, cmd.get("target", "102"))
        self.bypass = cmd.get("bypass_guard") is True
        try:
            self.guard(scope, el)
        finally:
            self.bypass = False
        self.check(AS.AXUIElementPerformAction(el, "AXPress"), "AXPress")
        return {}

    def toggle(self, cmd):
        scope = self.granted(cmd.get("window_pid"))
        el = self.find(scope, cmd.get("target", "103"))
        on = bool(attr(el, "AXValue"))
        want = cmd.get("want")
        if want is not None and bool(want) == on:
            return {"changed": False, "on": on}
        self.guard(scope, el)
        self.check(AS.AXUIElementPerformAction(el, "AXPress"), "AXPress")
        return {"changed": True, "was_on": on}

    def cache_edit(self, cmd):
        scope = self.granted(None)
        self.cached = self.find(scope, cmd.get("target", "101"))
        return {}

    def observe_tree(self, cmd):
        scope = self.granted(None)
        nodes = [{"role": attr(el, "AXRole"), "id": attr(el, "AXIdentifier")} for el in self.walk(AS.AXUIElementCreateApplication(scope))]
        out = {"count": len(nodes)}
        if cmd.get("full"):
            out["nodes"] = [{k: (str(v) if v is not None else None) for k, v in n.items()} for n in nodes]
        return out

    def observe_pixels(self, cmd):
        self.granted(None)
        if not self.wid:
            raise Fail("unsupported", "no window id bound")
        img = Quartz.CGWindowListCreateImage(Quartz.CGRectNull, Quartz.kCGWindowListOptionIncludingWindow, self.wid,
                                             Quartz.kCGWindowImageBoundsIgnoreFraming)
        if img is None:
            raise Fail("capture_failed", "CGWindowListCreateImage returned nothing (Screen Recording permission?)")
        w, h = Quartz.CGImageGetWidth(img), Quartz.CGImageGetHeight(img)
        data = Quartz.CGDataProviderCopyData(Quartz.CGImageGetDataProvider(img))
        stride = Quartz.CGImageGetBytesPerRow(img)
        raw = bytes(data)
        rows = sum(1 for r in range(h) if len(set(raw[r * stride:r * stride + w * 4])) > 4)
        return {"w": w, "h": h, "non_uniform_rows": rows, "method": "CGWindowListCreateImage(including window)"}

    def handle(self, cmd):
        op = cmd.get("op", "")
        if op == "bind":
            self.scope = int(cmd["pid"])
            self.wid = int(cmd.get("xid") or 0)
            self.cached = None
            return {"scope": self.scope, "ax_trusted": bool(AS.AXIsProcessTrusted())}
        if op == "clear_stop":
            # Only the supervisor (the stop authority) clears a stop; bind never does.
            STOP.clear()
            return {}
        if op == "unbind":
            self.scope = None
            self.cached = None
            return {}
        if op == "post_chars":
            raise Fail("unsupported", "no window-message path on macOS")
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
    serve(d.handle, None, {"provider": "native-ax", "ax_trusted": bool(AS.AXIsProcessTrusted())})
