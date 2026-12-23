//! The access indicator on screen: a small window at the bottom of the main display, above
//! other windows and on every workspace, made without the page. It never takes the keyboard
//! focus when it appears, stays below the system's own dialogs, and does not animate.
//!
//! It comes back when it was minimised, hidden or covered. The broker refuses an agent's
//! clicks on it and keys into it like those on any window of Dewee's, where the system lets
//! it tell (X11 and macOS). An agent can still open a window that looks like it.

use tauri::AppHandle;

use super::indicator::{Events, Indicator, Words};

/// The native indicator.
pub struct NativeIndicator {
    app: AppHandle,
}

impl NativeIndicator {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }

    /// If the main thread cannot take it, the window never says it can be seen, and the
    /// broker runs nothing.
    fn on_main(&self, f: impl FnOnce() + Send + 'static) {
        if self.app.run_on_main_thread(f).is_err() {
            eprintln!("Computer Use: the access indicator could not be shown");
        }
    }
}

impl Indicator for NativeIndicator {
    fn show(&self, words: Words, events: Events) {
        self.on_main(move || imp::show(words, events));
    }

    fn check(&self) {
        self.on_main(imp::check);
    }

    fn hide(&self) {
        self.on_main(imp::hide);
    }
}

#[cfg(target_os = "linux")]
mod imp {
    //! A GTK window the window manager looks after, not an override-redirect one, so it can
    //! be reached from the keyboard and system dialogs can be above it.

    use std::cell::{Cell, RefCell};
    use std::rc::Rc;
    use std::time::Duration;

    use gtk::atk;
    use gtk::atk::prelude::AtkObjectExt;
    use gtk::gdk;
    use gtk::glib;
    use gtk::prelude::*;

    use super::super::indicator::{Event, Events, Seen, Words};

    /// The window's width, and its distance from the bottom of the display.
    const WIDTH: i32 = 440;
    const MARGIN: i32 = 24;
    /// How long the window manager has to bring the window back before it counts as not seen.
    const SETTLE: Duration = Duration::from_millis(150);

    struct Shown {
        window: gtk::Window,
        title: gtk::Label,
        line: gtk::Label,
        note: gtk::Label,
        stop: gtk::Button,
        events: RefCell<Events>,
        /// Its words have been drawn, not only its frame mapped.
        drawn: Cell<bool>,
        /// The person put it somewhere else; it stays there.
        moved: Cell<bool>,
    }

    thread_local! {
        /// The indicator on screen, on the main thread.
        static SHOWN: RefCell<Option<Rc<Shown>>> = const { RefCell::new(None) };
    }

    fn current() -> Option<Rc<Shown>> {
        SHOWN.with(|s| s.borrow().clone())
    }

    pub fn show(words: Words, events: Events) {
        let shown = current().unwrap_or_else(|| {
            let made = build(events.clone());
            SHOWN.with(|s| *s.borrow_mut() = Some(made.clone()));
            made
        });
        *shown.events.borrow_mut() = events;
        apply(&shown, &words);
        shown.window.show();
        place(&shown);
    }

    pub fn hide() {
        if let Some(shown) = SHOWN.with(|s| s.borrow_mut().take()) {
            // SAFETY: a top-level window this module made and no longer keeps; its handlers
            // hold only weak references to it.
            unsafe { shown.window.destroy() };
        }
    }

    pub fn check() {
        if let Some(shown) = current() {
            look(&shown, true);
        }
    }

    fn build(events: Events) -> Rc<Shown> {
        let window = gtk::Window::new(gtk::WindowType::Toplevel);
        window.set_decorated(false);
        window.set_resizable(false);
        window.set_deletable(false);
        window.set_type_hint(gdk::WindowTypeHint::Utility);
        window.set_keep_above(true);
        window.stick();
        // It never takes the focus by appearing; the person can still move to it.
        window.set_focus_on_map(false);
        window.set_accept_focus(true);
        window.set_size_request(WIDTH, -1);

        let label = |bold: bool| {
            let label = gtk::Label::new(None);
            label.set_xalign(0.0);
            label.set_line_wrap(true);
            label.set_line_wrap_mode(gtk::pango::WrapMode::WordChar);
            label.set_max_width_chars(44);
            if bold {
                let attributes = gtk::pango::AttrList::new();
                attributes.insert(gtk::pango::AttrInt::new_weight(gtk::pango::Weight::Bold));
                label.set_attributes(Some(&attributes));
            }
            label
        };
        let (title, line, note) = (label(true), label(false), label(false));
        note.style_context().add_class("dim-label");
        let text = gtk::Box::new(gtk::Orientation::Vertical, 4);
        for l in [&title, &line, &note] {
            text.pack_start(l, false, false, 0);
        }
        let stop = gtk::Button::new();
        stop.style_context().add_class("destructive-action");
        stop.set_valign(gtk::Align::Center);
        let row = gtk::Box::new(gtk::Orientation::Horizontal, 12);
        row.set_border_width(12);
        row.pack_start(&text, true, true, 0);
        row.pack_end(&stop, false, false, 0);
        // An edge of its own, so it stands out from a window of the same colour.
        let frame = gtk::Frame::new(None);
        frame.add(&row);
        window.add(&frame);
        frame.show_all();

        let shown = Rc::new(Shown {
            window,
            title,
            line,
            note,
            stop,
            events: RefCell::new(events),
            drawn: Cell::new(false),
            moved: Cell::new(false),
        });

        let weak = Rc::downgrade(&shown);
        shown.stop.connect_clicked(move |_| {
            if let Some(shown) = weak.upgrade() {
                emit(&shown, Event::Stop);
            }
        });
        // Alt+F4 or a taskbar's Close does not hide who has access.
        shown
            .window
            .connect_delete_event(|_, _| glib::Propagation::Stop);
        let weak = Rc::downgrade(&shown);
        shown.window.connect_draw(move |_, _| {
            if let Some(shown) = weak.upgrade() {
                if !shown.drawn.replace(true) {
                    look_soon();
                }
            }
            glib::Propagation::Proceed
        });
        shown.window.connect_window_state_event(|_, _| {
            look_soon();
            glib::Propagation::Proceed
        });
        let weak = Rc::downgrade(&shown);
        shown.window.connect_size_allocate(move |_, _| {
            if let Some(shown) = weak.upgrade() {
                place(&shown);
            }
        });
        shown.window.add_events(gdk::EventMask::BUTTON_PRESS_MASK);
        let weak = Rc::downgrade(&shown);
        shown
            .window
            .connect_button_press_event(move |window, press| {
                if press.button() == 1 {
                    if let Some(shown) = weak.upgrade() {
                        shown.moved.set(true);
                    }
                    let (x, y) = press.root();
                    window.begin_move_drag(1, x as i32, y as i32, press.time());
                }
                glib::Propagation::Proceed
            });
        shown
    }

    fn emit(shown: &Shown, event: Event) {
        let events = shown.events.borrow().clone();
        events(event);
    }

    fn apply(shown: &Shown, words: &Words) {
        shown.window.set_title(words.title);
        shown.title.set_text(words.title);
        shown.line.set_text(&words.line);
        shown.note.set_text(&words.note);
        shown.note.set_visible(!words.note.is_empty());
        shown.stop.set_label(words.stop);
        shown.stop.set_sensitive(words.can_stop);
        if let Some(a) = shown.stop.accessible() {
            a.set_name(words.stop_name);
        }
        if let Some(a) = shown.window.accessible() {
            // Read out when it appears and when its words change, without the focus.
            a.set_role(atk::Role::Alert);
            a.set_name(words.title);
            a.set_description(&format!("{} {}", words.line, words.note));
        }
    }

    /// The bottom centre of the main display, clear of panels, until the person moves it.
    fn place(shown: &Shown) {
        if shown.moved.get() {
            return;
        }
        let display = shown.window.display();
        let Some(monitor) = display.primary_monitor().or_else(|| display.monitor(0)) else {
            return;
        };
        let area = monitor.workarea();
        let (width, height) = shown.window.size();
        shown.window.move_(
            area.x() + (area.width() - width) / 2,
            area.y() + area.height() - height - MARGIN,
        );
    }

    fn look_soon() {
        glib::idle_add_local_once(check);
    }

    /// What is over the window, on X11 with a window manager that says. XWayland lists only
    /// its own windows; the supervisor knows such a session from the broker.
    enum Over {
        Nothing,
        /// A window it may be raised above, or it is on another workspace.
        Window,
        /// A dialog, which it leaves on top.
        Dialog,
        Unknown,
    }

    fn over(own: &gdk::Window) -> Over {
        if !own.display().backend().is_x11() {
            return Over::Unknown;
        }
        // Another program can close a window while it is read here. GDK ends the whole app
        // on an X error nobody expects.
        gdk::error_trap_push();
        let found = first_over(own);
        gdk::error_trap_pop_ignored();
        found
    }

    fn first_over(own: &gdk::Window) -> Over {
        let stack = own.screen().window_stack();
        let Some(at) = stack.iter().position(|w| w == own) else {
            return Over::Unknown;
        };
        let here = own.frame_extents();
        // Read afresh for each window. What GDK itself says of another program's window
        // (`is_visible`, `state`) is from when it first saw it, often before it was mapped.
        let root = own.screen().root_window();
        let current = root.and_then(|root| number(&root, "_NET_CURRENT_DESKTOP"));
        if on_another_workspace(own, current) {
            return Over::Window;
        }
        let mut found = Over::Nothing;
        for w in &stack[at + 1..] {
            let hint = w.type_hint();
            if hint == gdk::WindowTypeHint::Dock
                || minimised(w)
                || on_another_workspace(w, current)
                || here.intersect(&w.frame_extents()).is_none()
            {
                continue;
            }
            if hint == gdk::WindowTypeHint::Dialog {
                return Over::Dialog;
            }
            found = Over::Window;
        }
        found
    }

    /// Whether the window manager lists `w` as minimised.
    fn minimised(w: &gdk::Window) -> bool {
        // GDK gives a list of atoms as its own atoms, each as wide as a pointer.
        let hidden = atom_value(gdk::Atom::intern("_NET_WM_STATE_HIDDEN"));
        values(w, "_NET_WM_STATE", "ATOM").contains(&hidden)
    }

    /// Whether `w` is on a workspace that is not the `current` one. If the window manager
    /// does not say, it counts as being here.
    fn on_another_workspace(w: &gdk::Window, current: Option<usize>) -> bool {
        const EVERY: usize = 0xFFFF_FFFF;
        match (number(w, "_NET_WM_DESKTOP"), current) {
            (Some(on), Some(current)) => on & EVERY != EVERY && on != current,
            _ => false,
        }
    }

    fn number(w: &gdk::Window, property: &str) -> Option<usize> {
        values(w, property, "CARDINAL").first().copied()
    }

    /// The values of a 32-bit property, which X gives as longs.
    fn values(w: &gdk::Window, property: &str, kind: &str) -> Vec<usize> {
        let (property, kind) = (gdk::Atom::intern(property), gdk::Atom::intern(kind));
        let Some((_, _, bytes)) = gdk::property_get(w, &property, &kind, 0, 1024, 0) else {
            return Vec::new();
        };
        bytes
            .chunks_exact(size_of::<usize>())
            .map(|c| {
                let mut value = [0; size_of::<usize>()];
                value.copy_from_slice(c);
                usize::from_ne_bytes(value)
            })
            .collect()
    }

    fn atom_value(atom: gdk::Atom) -> usize {
        use gtk::glib::translate::ToGlibPtr;
        let raw: gdk::ffi::GdkAtom = atom.to_glib_none().0;
        raw as usize
    }

    /// Reports whether the person can see the window; brings it back first when `fix`.
    fn look(shown: &Rc<Shown>, fix: bool) {
        let seen = match shown.window.window() {
            Some(own) if shown.window.is_mapped() => {
                let away = gdk::WindowState::ICONIFIED | gdk::WindowState::WITHDRAWN;
                if own.state().intersects(away) {
                    if fix {
                        // Mapped afresh, not restored: a window manager gives a window it
                        // restores the focus.
                        shown.window.hide();
                        shown.window.deiconify();
                        shown.window.show();
                        // The window manager forgets this when a window is unmapped.
                        shown.window.stick();
                    }
                    Seen::No
                } else if !shown.drawn.get() {
                    Seen::No
                } else {
                    match over(&own) {
                        Over::Nothing => Seen::Yes,
                        Over::Unknown => Seen::MayBeCovered,
                        Over::Dialog => Seen::No,
                        Over::Window => {
                            if fix {
                                shown.window.set_keep_above(true);
                                shown.window.stick();
                                own.raise();
                            }
                            Seen::No
                        }
                    }
                }
            }
            _ => {
                if fix {
                    shown.window.show();
                    shown.window.stick();
                }
                Seen::No
            }
        };
        if seen == Seen::No && fix {
            // The window manager answers in its own time.
            let weak = Rc::downgrade(shown);
            glib::timeout_add_local_once(SETTLE, move || {
                if let Some(shown) = weak.upgrade() {
                    look(&shown, false);
                }
            });
            return;
        }
        emit(shown, Event::Seen(seen));
    }

    #[cfg(test)]
    mod tests {
        use std::sync::{Arc, Mutex};
        use std::time::Instant;

        use super::*;

        fn words(can_stop: bool) -> Words {
            Words {
                title: "Agent access to this computer",
                line: "“Bot” can use this computer until 14:35.".into(),
                note: "Stop from any app: Ctrl+Alt+Super+. (default).".into(),
                stop: "Stop",
                stop_name: "Stop all agent access to this computer",
                can_stop,
            }
        }

        /// Runs the main loop until `test` holds.
        fn until(what: &str, mut test: impl FnMut() -> bool) {
            let end = Instant::now() + Duration::from_secs(5);
            while !test() {
                assert!(Instant::now() < end, "{what}");
                if !gtk::main_iteration_do(false) {
                    std::thread::sleep(Duration::from_millis(5));
                }
            }
        }

        fn other(title: &str, hint: gdk::WindowTypeHint) -> gtk::Window {
            let window = gtk::Window::new(gtk::WindowType::Toplevel);
            window.set_title(title);
            window.set_type_hint(hint);
            window.set_default_size(300, 200);
            window
        }

        const OTHER_APP: &str =
            "computer_use::native_indicator::imp::tests::a_window_of_another_app";

        /// Started by the test below in a process of its own, which it ends.
        #[test]
        #[ignore = "started by on_a_real_x11_display"]
        fn a_window_of_another_app() {
            gtk::init().unwrap();
            let window = other("another app", gdk::WindowTypeHint::Normal);
            window.set_keep_above(true);
            window.set_default_size(4000, 3000);
            window.present();
            // Comes back to the front now and then, which leaves the indicator its turns.
            let end = Instant::now() + Duration::from_secs(4);
            let mut raised = Instant::now();
            until("its time is over", || {
                if raised.elapsed() > Duration::from_millis(600) {
                    raised = Instant::now();
                    window.window().unwrap().raise();
                }
                Instant::now() > end
            });
        }

        /// One test, as GTK belongs to one thread:
        /// `xvfb-run sh -c 'openbox & cargo test ... -- --ignored on_a_real_x11_display'`.
        #[test]
        #[ignore = "needs an X11 display with a window manager"]
        fn on_a_real_x11_display() {
            gtk::init().unwrap();
            let seen = Arc::new(Mutex::new(Vec::new()));
            let log = seen.clone();
            let events: Events = Arc::new(move |e| log.lock().unwrap().push(e));
            let clear = || seen.lock().unwrap().clear();
            let has = |e| seen.lock().unwrap().contains(&e);
            // Asks as the supervisor does, until the answer comes.
            let looks = |what: &str, want: Seen| {
                clear();
                let mut asked = Instant::now();
                check();
                until(what, || {
                    if asked.elapsed() > Duration::from_millis(400) {
                        asked = Instant::now();
                        check();
                    }
                    has(Event::Seen(want))
                });
            };

            let work = other("work", gdk::WindowTypeHint::Normal);
            work.present();
            until("the person's window has the focus", || work.is_active());

            show(words(true), events.clone());
            until("shown", || has(Event::Seen(Seen::Yes)));
            let shown = current().unwrap();
            assert!(work.is_active() && !shown.window.is_active());
            let button = shown.stop.accessible().unwrap();
            assert_eq!(
                button.name().unwrap(),
                "Stop all agent access to this computer"
            );
            let window = shown.window.accessible().unwrap();
            assert_eq!(window.role(), atk::Role::Alert);

            // The window manager settles the focus a little after it maps a window.
            let keeps_focus = |what: &str| {
                let end = Instant::now() + Duration::from_millis(200);
                until(what, || Instant::now() > end);
                assert!(work.is_active() && !shown.window.is_active(), "{what}");
            };

            let on_every_workspace = || {
                until("on every workspace", || {
                    let on = number(&shown.window.window().unwrap(), "_NET_WM_DESKTOP");
                    on.is_some_and(|on| on & 0xFFFF_FFFF == 0xFFFF_FFFF)
                });
            };
            on_every_workspace();

            shown.window.iconify();
            until("minimised", || {
                let state = shown.window.window().unwrap().state();
                state.contains(gdk::WindowState::ICONIFIED)
            });
            looks("back after it was minimised", Seen::Yes);
            keeps_focus("after it was minimised");
            on_every_workspace();

            shown.window.close();
            looks("still there after a close", Seen::Yes);
            shown.window.hide();
            looks("back after it was hidden", Seen::Yes);
            keeps_focus("after it was hidden");
            on_every_workspace();

            // Windows left on another workspace cover nothing; the indicator is on every one.
            let own = shown.window.window().unwrap();
            let root = own.screen().root_window().unwrap();
            let here = number(&root, "_NET_CURRENT_DESKTOP").unwrap();
            let work_window = work.window().unwrap();
            assert!(!on_another_workspace(&work_window, Some(here)));
            assert!(on_another_workspace(&work_window, Some(here + 1)));
            assert!(!on_another_workspace(&work_window, None));
            assert!(!on_another_workspace(&own, Some(here + 1)));

            // Another app's window, kept above and over the whole display: the indicator goes
            // over it. A window of this app would not do, as a window manager keeps a utility
            // window above the others of its own app.
            let mut app = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--ignored", "--exact", OTHER_APP])
                .spawn()
                .unwrap();
            let covered = Cell::new(false);
            clear();
            until("covered, then above the window that covered it", || {
                let now = over(&shown.window.window().unwrap());
                covered.set(covered.get() || matches!(now, Over::Window));
                if covered.get() {
                    check();
                    return matches!(now, Over::Nothing);
                }
                false
            });
            looks("seen above the other app", Seen::Yes);
            assert!(!shown.window.is_active());
            // Its window goes away while it is being read, which must not end this process.
            app.kill().unwrap();
            let end = Instant::now() + Duration::from_millis(300);
            while Instant::now() < end {
                over(&shown.window.window().unwrap());
            }
            app.wait().unwrap();
            work.present();
            until("the person's window has the focus again", || {
                work.is_active()
            });

            // A dialog over it stays on top, and the indicator does not count as seen.
            let dialog = other("dialog", gdk::WindowTypeHint::Dialog);
            dialog.set_keep_above(true);
            dialog.set_default_size(4000, 3000);
            dialog.show();
            until("a dialog over it", || {
                matches!(over(&shown.window.window().unwrap()), Over::Dialog)
            });
            looks("under the dialog", Seen::No);
            assert!(!has(Event::Seen(Seen::Yes)));
            assert!(matches!(
                over(&shown.window.window().unwrap()),
                Over::Dialog
            ));
            // SAFETY: a window this test made and does not use again.
            unsafe { dialog.destroy() };
            looks("seen once the dialog closed", Seen::Yes);

            clear();
            shown.stop.clicked();
            assert!(has(Event::Stop));
            show(words(false), events);
            assert!(!shown.stop.is_sensitive());

            hide();
            assert!(current().is_none());
        }
    }
}

#[cfg(target_os = "macos")]
mod imp {
    //! A panel that never activates Dewee. It floats above ordinary windows, on every space
    //! and beside full-screen apps, and stays below the system's own dialogs.

    use std::cell::RefCell;

    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, NSObjectProtocol};
    use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{
        NSAccessibility, NSBackingStoreType, NSButton, NSColor, NSFloatingWindowLevel, NSFont,
        NSPanel, NSScreen, NSTextField, NSWindowAnimationBehavior, NSWindowCollectionBehavior,
        NSWindowOcclusionState, NSWindowStyleMask,
    };
    use objc2_foundation::{NSObject, NSPoint, NSRect, NSSize, NSString};

    use super::super::indicator::{Event, Events, Seen, Words};

    const WIDTH: f64 = 460.0;
    const MARGIN: f64 = 24.0;
    const PAD: f64 = 14.0;
    const BUTTON_WIDTH: f64 = 84.0;
    const BUTTON_HEIGHT: f64 = 32.0;

    struct Ivars {
        events: RefCell<Events>,
    }

    define_class!(
        // SAFETY: `NSObject` has no subclassing requirements, and the class has no `Drop`.
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "DeweeAccessIndicatorStop"]
        #[ivars = Ivars]
        struct StopTarget;

        unsafe impl NSObjectProtocol for StopTarget {}

        impl StopTarget {
            #[unsafe(method(stopAccess:))]
            fn stop_access(&self, _sender: Option<&AnyObject>) {
                self.emit(Event::Stop);
            }
        }
    );

    impl StopTarget {
        fn new(mtm: MainThreadMarker, events: Events) -> Retained<Self> {
            let this = Self::alloc(mtm).set_ivars(Ivars {
                events: RefCell::new(events),
            });
            // SAFETY: `NSObject`'s `init`, called once on a new instance.
            unsafe { msg_send![super(this), init] }
        }

        fn emit(&self, event: Event) {
            let events = self.ivars().events.borrow().clone();
            events(event);
        }
    }

    struct Shown {
        panel: Retained<NSPanel>,
        line: Retained<NSTextField>,
        note: Retained<NSTextField>,
        stop: Retained<NSButton>,
        /// The button's target, which the button itself does not keep.
        target: Retained<StopTarget>,
        /// Where the host put it last; elsewhere, the person moved it.
        placed: Option<NSPoint>,
    }

    thread_local! {
        /// The indicator on screen, on the main thread.
        static SHOWN: RefCell<Option<Shown>> = const { RefCell::new(None) };
    }

    pub fn show(words: Words, events: Events) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        SHOWN.with(|s| {
            let mut s = s.borrow_mut();
            let shown = s.get_or_insert_with(|| build(mtm, events.clone()));
            *shown.target.ivars().events.borrow_mut() = events;
            apply(mtm, shown, &words);
            // In front without making Dewee active or taking the keyboard.
            shown.panel.orderFrontRegardless();
        });
    }

    pub fn hide() {
        if let Some(shown) = SHOWN.with(|s| s.borrow_mut().take()) {
            shown.panel.orderOut(None);
        }
    }

    pub fn check() {
        // The events only queue for the supervisor, so nothing comes back here meanwhile.
        SHOWN.with(|s| {
            let s = s.borrow();
            let Some(shown) = s.as_ref() else {
                return;
            };
            if !shown.panel.isVisible() {
                shown.panel.orderFrontRegardless();
            }
            let on_screen = shown.panel.isVisible()
                && shown
                    .panel
                    .occlusionState()
                    .contains(NSWindowOcclusionState::Visible);
            if !on_screen {
                shown.panel.orderFrontRegardless();
            }
            let seen = if on_screen { Seen::Yes } else { Seen::No };
            shown.target.emit(Event::Seen(seen));
        });
    }

    fn text(mtm: MainThreadMarker, font: &NSFont, color: &NSColor) -> Retained<NSTextField> {
        let field = NSTextField::wrappingLabelWithString(&NSString::new(), mtm);
        field.setSelectable(false);
        field.setFont(Some(font));
        field.setTextColor(Some(color));
        field
    }

    fn build(mtm: MainThreadMarker, events: Events) -> Shown {
        let frame = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(WIDTH, 100.0));
        let panel = NSPanel::initWithContentRect_styleMask_backing_defer(
            NSPanel::alloc(mtm),
            frame,
            NSWindowStyleMask::Titled
                | NSWindowStyleMask::UtilityWindow
                | NSWindowStyleMask::NonactivatingPanel,
            NSBackingStoreType::Buffered,
            false,
        );
        // SAFETY: the panel is kept by `Shown` and only ordered out, never closed, so it is
        // not released twice.
        unsafe { panel.setReleasedWhenClosed(false) };
        panel.setFloatingPanel(true);
        panel.setLevel(NSFloatingWindowLevel);
        panel.setHidesOnDeactivate(false);
        panel.setCanHide(false);
        panel.setBecomesKeyOnlyIfNeeded(true);
        panel.setMovableByWindowBackground(true);
        panel.setAnimationBehavior(NSWindowAnimationBehavior::None);
        panel.setCollectionBehavior(
            NSWindowCollectionBehavior::CanJoinAllSpaces
                | NSWindowCollectionBehavior::FullScreenAuxiliary
                | NSWindowCollectionBehavior::Stationary
                | NSWindowCollectionBehavior::IgnoresCycle,
        );
        let body = NSFont::systemFontOfSize(13.0);
        let line = text(mtm, &body, &NSColor::labelColor());
        let note = text(
            mtm,
            &NSFont::systemFontOfSize(11.0),
            &NSColor::secondaryLabelColor(),
        );
        let target = StopTarget::new(mtm, events);
        // SAFETY: the target implements the selector with one object argument, and `Shown`
        // keeps it as long as the button.
        let stop = unsafe {
            NSButton::buttonWithTitle_target_action(
                &NSString::new(),
                Some(&target),
                Some(sel!(stopAccess:)),
                mtm,
            )
        };
        if let Some(content) = panel.contentView() {
            content.addSubview(&line);
            content.addSubview(&note);
            content.addSubview(&stop);
        }
        Shown {
            panel,
            line,
            note,
            stop,
            target,
            placed: None,
        }
    }

    fn apply(mtm: MainThreadMarker, shown: &mut Shown, words: &Words) {
        shown.panel.setTitle(&NSString::from_str(words.title));
        shown.line.setStringValue(&NSString::from_str(&words.line));
        shown.note.setStringValue(&NSString::from_str(&words.note));
        shown.stop.setTitle(&NSString::from_str(words.stop));
        shown.stop.setEnabled(words.can_stop);
        shown
            .stop
            .setAccessibilityLabel(Some(&NSString::from_str(words.stop_name)));

        // The words stand one above the other beside the button; the panel is as high as
        // they need. AppKit counts upwards.
        let width = WIDTH - 3.0 * PAD - BUTTON_WIDTH;
        let mut y = PAD;
        for field in [&shown.note, &shown.line] {
            let needed = field.sizeThatFits(NSSize::new(width, f64::MAX));
            let empty = field.stringValue().length() == 0;
            let height = if empty { 0.0 } else { needed.height.ceil() };
            field.setFrame(NSRect::new(
                NSPoint::new(PAD, y),
                NSSize::new(width, height),
            ));
            y += if empty { 0.0 } else { height + 4.0 };
        }
        let height = y - 4.0 + PAD;
        shown.stop.setFrame(NSRect::new(
            NSPoint::new(WIDTH - PAD - BUTTON_WIDTH, (height - BUTTON_HEIGHT) / 2.0),
            NSSize::new(BUTTON_WIDTH, BUTTON_HEIGHT),
        ));
        let at = shown.panel.frame().origin;
        let moved = shown.placed.is_some_and(|p| p != at);
        shown.panel.setContentSize(NSSize::new(WIDTH, height));
        if moved {
            shown.panel.setFrameOrigin(at);
            // Never equal to where it is, so it stays where the person put it.
            shown.placed = Some(NSPoint::new(f64::NAN, f64::NAN));
        } else if let Some(screen) = NSScreen::screens(mtm).firstObject() {
            // The first screen is the main display, the one with the menu bar.
            let area = screen.visibleFrame();
            let size = shown.panel.frame().size;
            shown.panel.setFrameOrigin(NSPoint::new(
                area.origin.x + (area.size.width - size.width) / 2.0,
                area.origin.y + MARGIN,
            ));
            shown.placed = Some(shown.panel.frame().origin);
        }
    }
}

/// No broker runs here, so no agent ever holds access to show.
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod imp {
    use super::super::indicator::{Events, Words};

    pub fn show(_words: Words, _events: Events) {}

    pub fn check() {}

    pub fn hide() {}
}
