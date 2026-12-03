"""AppKit fixture for the macOS part of the Computer Use P0 spike.

Same JSON-lines protocol as the Win32 and GTK fixtures: events on stdout,
commands on stdin (state, recreate_edit, open_modal, close_modal, quit). The
controls carry AX identifiers "101" (text field), "102" (Submit) and "103"
(checkbox). The app is an accessory app and orders its window front without
activating, the macOS counterpart of WS_EX_NOACTIVATE. The modal is a sheet on
the main window. `--focus` (decoy use, CI only) activates the app instead.
Usage: python3 fixture_mac.py --label A --x 100 --y 100 [--focus]
"""

import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import objc  # noqa: E402
from AppKit import (  # noqa: E402
    NSApplication,
    NSApplicationActivationPolicyAccessory,
    NSBackingStoreBuffered,
    NSButton,
    NSButtonTypeSwitch,
    NSMakeRect,
    NSObject,
    NSTextField,
    NSWindow,
    NSWindowStyleMaskTitled,
)
from PyObjCTools import AppHelper  # noqa: E402

from common import emit, now_us, stdin_watchdog  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("--label", default="A")
ap.add_argument("--x", type=int, default=100)
ap.add_argument("--y", type=int, default=100)
ap.add_argument("--focus", action="store_true")
args = ap.parse_args()
label = args.label
st = {"submits": 0, "modal": None}


def ev(name, **kw):
    d = {"ev": name, "label": label, "ts": now_us()}
    d.update(kw)
    emit(d)


class Target(NSObject):
    def submit_(self, _sender):
        st["submits"] += 1
        ev("submit", count=st["submits"], text=ui["edit"].stringValue(), checked=bool(ui["check"].state()))

    def toggled_(self, sender):
        ev("check", checked=bool(sender.state()))

    def windowDidBecomeKey_(self, _note):
        ev("activate")


app = NSApplication.sharedApplication()
app.setActivationPolicy_(NSApplicationActivationPolicyAccessory)
target = Target.alloc().init()
win = NSWindow.alloc().initWithContentRect_styleMask_backing_defer_(
    NSMakeRect(args.x, args.y, 440, 200), NSWindowStyleMaskTitled, NSBackingStoreBuffered, False)
win.setTitle_(f"CuP0Fixture mac {label}")
win.setReleasedWhenClosed_(False)
win.setDelegate_(target)
content = win.contentView()
ui = {}


def new_edit(text=""):
    e = NSTextField.alloc().initWithFrame_(NSMakeRect(20, 150, 400, 24))
    e.setIdentifier_("101")
    e.setStringValue_(text)
    content.addSubview_(e)
    return e


ui["edit"] = new_edit()
b = NSButton.alloc().initWithFrame_(NSMakeRect(20, 100, 120, 32))
b.setTitle_("Submit")
b.setIdentifier_("102")
b.setTarget_(target)
b.setAction_(objc.selector(target.submit_, signature=b"v@:@"))
content.addSubview_(b)
c = NSButton.alloc().initWithFrame_(NSMakeRect(20, 60, 300, 24))
c.setButtonType_(NSButtonTypeSwitch)
c.setTitle_("Đồng ý (agree)")
c.setIdentifier_("103")
c.setTarget_(target)
c.setAction_(objc.selector(target.toggled_, signature=b"v@:@"))
content.addSubview_(c)
ui["check"] = c

if args.focus:
    app.activateIgnoringOtherApps_(True)
    win.makeKeyAndOrderFront_(None)
else:
    win.orderFrontRegardless()


def state():
    ev("state", text=ui["edit"].stringValue(), checked=bool(ui["check"].state()), submits=st["submits"],
       modal=st["modal"] is not None, enabled=st["modal"] is None, exstyle=None)


def command(line):
    cmd = line.strip()
    if cmd == "state":
        state()
    elif cmd == "recreate_edit":
        text = ui["edit"].stringValue()
        ui["edit"].removeFromSuperview()
        ui["edit"] = new_edit(text)
        ev("recreated", edit_hwnd=0)
    elif cmd == "open_modal" and st["modal"] is None:
        sheet = NSWindow.alloc().initWithContentRect_styleMask_backing_defer_(
            NSMakeRect(0, 0, 300, 100), NSWindowStyleMaskTitled, NSBackingStoreBuffered, False)
        sheet.setTitle_("Fixture modal")
        win.beginSheet_completionHandler_(sheet, None)
        st["modal"] = sheet
        ev("modal_open")
    elif cmd == "close_modal" and st["modal"] is not None:
        win.endSheet_(st["modal"])
        st["modal"] = None
        ev("modal_closed")
    elif cmd == "quit":
        AppHelper.stopEventLoop()


def on_eof():
    AppHelper.callAfter(AppHelper.stopEventLoop)
    AppHelper.callLater(2.0, lambda: os._exit(0))


stdin_watchdog(lambda line: AppHelper.callAfter(command, line), on_eof)
AppHelper.callAfter(lambda: ev("ready", pid=os.getpid(), hwnd=int(win.windowNumber()), edit_hwnd=0, toolkit="appkit"))
AppHelper.runEventLoop(installInterrupt=False)
