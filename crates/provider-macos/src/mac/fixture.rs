//! A window this process opens for itself, for the self-test and physical tests: the only
//! window they drive.

use super::running_app_id;
use dewee_desktop_control::{AppId, WindowId};
use objc2::rc::Retained;
use objc2::{MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSApplication, NSApplicationActivationPolicy, NSBackingStoreType, NSEventMask,
    NSRunningApplication, NSTextView, NSWindow, NSWindowStyleMask,
};
use objc2_foundation::{NSDate, NSDefaultRunLoopMode, NSPoint, NSRect, NSSize, NSString};
use std::fmt;

/// A titled window holding one text view, owned by this process.
pub struct FixtureWindow {
    window: Retained<NSWindow>,
    text: Retained<NSTextView>,
}

impl fmt::Debug for FixtureWindow {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("FixtureWindow")
    }
}

impl FixtureWindow {
    /// Opens the window in front, with keyboard focus in its text view, making this
    /// process a regular app so it can be in front.
    pub fn open(main: MainThreadMarker, title: &str) -> Self {
        let app = NSApplication::sharedApplication(main);
        app.setActivationPolicy(NSApplicationActivationPolicy::Regular);
        app.finishLaunching();
        let frame = NSRect::new(NSPoint::new(240.0, 240.0), NSSize::new(640.0, 400.0));
        let style = NSWindowStyleMask::Titled | NSWindowStyleMask::Closable;
        // SAFETY: a new window on the main thread (the marker proves it); it is set not to
        // release itself when closed right after, so the Retained handle stays its only
        // owner.
        let window = unsafe {
            let window = NSWindow::initWithContentRect_styleMask_backing_defer(
                NSWindow::alloc(main),
                frame,
                style,
                NSBackingStoreType::Buffered,
                false,
            );
            window.setReleasedWhenClosed(false);
            window
        };
        window.setTitle(&NSString::from_str(title));
        let text = NSTextView::initWithFrame(
            NSTextView::alloc(main),
            NSRect::new(NSPoint::new(0.0, 0.0), frame.size),
        );
        // Exact text: no correction, substitution or completion of what is typed.
        text.setContinuousSpellCheckingEnabled(false);
        text.setGrammarCheckingEnabled(false);
        text.setAutomaticSpellingCorrectionEnabled(false);
        text.setAutomaticQuoteSubstitutionEnabled(false);
        text.setAutomaticDashSubstitutionEnabled(false);
        text.setAutomaticTextReplacementEnabled(false);
        text.setAutomaticLinkDetectionEnabled(false);
        text.setAutomaticDataDetectionEnabled(false);
        text.setAutomaticTextCompletionEnabled(false);
        window.setContentView(Some(&text));
        window.makeKeyAndOrderFront(None);
        window.makeFirstResponder(Some(&text));
        #[allow(deprecated)]
        app.activateIgnoringOtherApps(true);
        Self { window, text }
    }

    /// The window's id, as the provider names it.
    pub fn id(&self) -> Option<WindowId> {
        WindowId::new(self.window.windowNumber().to_string()).ok()
    }

    /// The text typed into it so far.
    pub fn text(&self) -> String {
        self.text.string().to_string()
    }
}

impl Drop for FixtureWindow {
    fn drop(&mut self) {
        self.window.orderOut(None);
    }
}

/// This process's app id, as the provider names it: a generated `pid.` id when it has no
/// bundle id, as for a binary run from Terminal.
pub fn own_app_id() -> Option<AppId> {
    running_app_id(&NSRunningApplication::currentApplication())
}

/// Runs this app's event loop on the main thread until `done` returns true, checking it at
/// least every 50 ms. Window events and the stop hotkey are delivered meanwhile.
pub fn run_until(main: MainThreadMarker, mut done: impl FnMut() -> bool) {
    let app = NSApplication::sharedApplication(main);
    // SAFETY: NSDefaultRunLoopMode is an immutable Foundation string constant, initialised
    // when Foundation loads.
    let mode = unsafe { NSDefaultRunLoopMode };
    while !done() {
        let until = NSDate::dateWithTimeIntervalSinceNow(0.05);
        if let Some(event) = app.nextEventMatchingMask_untilDate_inMode_dequeue(
            NSEventMask::Any,
            Some(&until),
            mode,
            true,
        ) {
            app.sendEvent(&event);
        }
    }
}
