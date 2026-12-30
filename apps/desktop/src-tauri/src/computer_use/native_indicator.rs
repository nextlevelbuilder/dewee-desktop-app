//! The access indicator on screen: a small window at the bottom of the main display, above
//! other windows and on every workspace, made without the page. It never takes the keyboard
//! focus when it appears, stays below the system's own dialogs, and does not animate.
//!
//! It comes back when it was minimised, hidden or covered. The broker refuses an agent's
//! clicks on it and keys into it like those on any window of Dewee's, where the system lets
//! it tell (X11, macOS and Windows). An agent can still open a window that looks like it.
//! The Windows window is in `native_indicator_windows.rs`.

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
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{ConnectionExt, MapState};
    use x11rb::rust_connection::RustConnection;

    use super::super::indicator::{Area, Event, Events, Seen, Words};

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
        /// The words it has now have been drawn, not only its frame mapped.
        drawn: Cell<bool>,
        /// The person put it somewhere else; it stays there.
        moved: Cell<bool>,
    }

    thread_local! {
        /// The indicator on screen, on the main thread.
        static SHOWN: RefCell<Option<Rc<Shown>>> = const { RefCell::new(None) };
        /// Its own connection to the X server, made when first needed and after it failed.
        static DISPLAY: RefCell<Option<Display>> = const { RefCell::new(None) };
    }

    struct Display {
        x: RustConnection,
        root: u32,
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
        // From here on it answers for these words, which are not drawn yet.
        *shown.events.borrow_mut() = events;
        shown.drawn.set(false);
        apply(&shown, &words);
        shown.window.show();
        shown.window.queue_draw();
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

        let label = |bold: bool, scale: f64| {
            let label = gtk::Label::new(None);
            label.set_xalign(0.0);
            label.set_line_wrap(true);
            label.set_line_wrap_mode(gtk::pango::WrapMode::WordChar);
            label.set_max_width_chars(44);
            let attributes = gtk::pango::AttrList::new();
            attributes.insert(gtk::pango::AttrFloat::new_scale(scale));
            if bold {
                attributes.insert(gtk::pango::AttrInt::new_weight(gtk::pango::Weight::Bold));
            }
            label.set_attributes(Some(&attributes));
            label
        };
        // The note is smaller, not dimmed: dimmed text is too faint on the light theme.
        let (title, line) = (label(true, 1.0), label(false, 1.0));
        let note = label(false, gtk::pango::SCALE_SMALL);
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
        // A window group of its own. As a utility window in the app's group, some window
        // managers minimise it, and move it between workspaces, with the app's main window.
        window.realize();
        if let Some(own) = window.window() {
            own.set_group(Some(&own));
        }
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

    /// What keeps the person from seeing the window, on X11 with a window manager that says.
    /// XWayland lists only its own windows; the supervisor knows such a session from the
    /// broker.
    #[derive(Debug)]
    enum Over {
        Nothing,
        /// A window it may be raised above, or it is on another workspace.
        Window,
        /// A dialog, which it leaves on top.
        Dialog,
        /// It is not all on a monitor's work area.
        OffScreen,
        /// The display did not answer what else is above it. It can say, so this holds the
        /// agent until it does.
        Unread,
        /// This system cannot say.
        Unknown,
    }

    fn over(shown: &Shown) -> Over {
        let Some(own) = shown.window.window() else {
            return Over::Unknown;
        };
        if !own.display().backend().is_x11() {
            return Over::Unknown;
        }
        // Another program can close a window while it is read here. GDK ends the whole app
        // on an X error nobody expects.
        gdk::error_trap_push();
        let found = first_over(shown, &own);
        gdk::error_trap_pop_ignored();
        found
    }

    fn area(r: gdk::Rectangle) -> Area {
        Area {
            x: r.x(),
            y: r.y(),
            width: r.width(),
            height: r.height(),
        }
    }

    fn first_over(shown: &Shown, own: &gdk::Window) -> Over {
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
            if minimised(w)
                || on_another_workspace(w, current)
                || here.intersect(&w.frame_extents()).is_none()
            {
                continue;
            }
            if w.type_hint() == gdk::WindowTypeHint::Dialog {
                return Over::Dialog;
            }
            found = Over::Window;
        }
        if matches!(found, Over::Window) {
            return found;
        }
        let Some(others) = unmanaged_above(own, &stack) else {
            return Over::Unread;
        };
        if area(here).hidden_by(stop_area(shown, own), &others) {
            return Over::Window;
        }
        let display = own.display();
        let screens: Vec<_> = (0..display.n_monitors())
            .filter_map(|n| display.monitor(n))
            .map(|m| area(m.workarea()))
            .collect();
        if !area(here).is_on(&screens) {
            return Over::OffScreen;
        }
        found
    }

    /// Where the Stop button is on screen.
    fn stop_area(shown: &Shown, own: &gdk::Window) -> Area {
        let (_, left, top) = own.origin();
        let (x, y) = shown
            .stop
            .translate_coordinates(&shown.window, 0, 0)
            .unwrap_or_default();
        let size = shown.stop.allocation();
        Area {
            x: left + x,
            y: top + y,
            width: size.width(),
            height: size.height(),
        }
    }

    /// The mapped windows above `own` that are not in the window manager's `stack`: menus,
    /// tooltips, notifications, and any program that draws over everything. Nothing says
    /// whether such a window is transparent, so it counts as covering. `None` when the
    /// display does not answer.
    fn unmanaged_above(own: &gdk::Window, stack: &[gdk::Window]) -> Option<Vec<Area>> {
        let id = |w: &gdk::Window| {
            let w = w.downcast_ref::<gdkx11::X11Window>()?;
            u32::try_from(w.xid()).ok()
        };
        let own_id = id(own)?;
        let managed: Vec<u32> = stack.iter().filter_map(id).collect();
        let scale = own.scale_factor().max(1);
        DISPLAY.with(|d| {
            let mut d = d.borrow_mut();
            if d.is_none() {
                let (x, screen) = RustConnection::connect(Some(&own.display().name())).ok()?;
                let root = x.setup().roots.get(screen)?.root;
                *d = Some(Display { x, root });
            }
            let found = d.as_ref()?.above(own_id, &managed, scale);
            if found.is_none() {
                *d = None;
            }
            found
        })
    }

    impl Display {
        fn above(&self, own: u32, managed: &[u32], scale: i32) -> Option<Vec<Area>> {
            // Bottom to top, frames of the window manager included.
            let tree = self.x.query_tree(self.root).ok()?.reply().ok()?.children;
            let own = self.top(own)?;
            let at = tree.iter().position(|w| *w == own)?;
            let above = &tree[at + 1..];
            if above.is_empty() {
                return Some(Vec::new());
            }
            // The caller has judged these, by their place in the window manager's order.
            let judged: Vec<u32> = managed.iter().filter_map(|w| self.top(*w)).collect();
            // A window's id says which program made it. The one the server itself makes is
            // what a compositor draws the whole screen into, this window included.
            let of_a_program = !self.x.setup().resource_id_mask & 0x1fff_ffff;
            Some(
                above
                    .iter()
                    .filter(|w| **w & of_a_program != 0 && !judged.contains(w))
                    .filter_map(|w| self.shown_area(*w, scale))
                    .collect(),
            )
        }

        /// The ancestor of `window` that is a child of the root window. `None` if it closed.
        fn top(&self, mut window: u32) -> Option<u32> {
            loop {
                let parent = self.x.query_tree(window).ok()?.reply().ok()?.parent;
                if parent == self.root {
                    return Some(window);
                }
                if parent == x11rb::NONE {
                    return None;
                }
                window = parent;
            }
        }

        /// Where `window` is, in GDK's units, if it is mapped. `None` if it closed.
        fn shown_area(&self, window: u32, scale: i32) -> Option<Area> {
            let state = self.x.get_window_attributes(window).ok()?.reply().ok()?;
            if state.map_state != MapState::VIEWABLE {
                return None;
            }
            let g = self.x.get_geometry(window).ok()?.reply().ok()?;
            let border = 2 * i32::from(g.border_width);
            Some(Area {
                x: i32::from(g.x) / scale,
                y: i32::from(g.y) / scale,
                width: (i32::from(g.width) + border) / scale,
                height: (i32::from(g.height) + border) / scale,
            })
        }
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
                        place(shown);
                        // The window manager forgets this when a window is unmapped.
                        shown.window.stick();
                    }
                    Seen::No
                } else if !shown.drawn.get() {
                    Seen::No
                } else {
                    match over(shown) {
                        Over::Nothing => Seen::Yes,
                        Over::Unknown => Seen::MayBeCovered,
                        Over::Dialog | Over::Unread => Seen::No,
                        Over::OffScreen => {
                            // Its monitor went away or shrank, or it was moved past the edge.
                            if fix {
                                shown.moved.set(false);
                                place(shown);
                            }
                            Seen::No
                        }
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
                    place(shown);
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

        use x11rb::protocol::randr::{ConnectionExt as _, ModeInfo, Rotation, SetConfig};
        use x11rb::protocol::xproto::{
            AtomEnum, ClientMessageEvent, ConfigureWindowAux, CreateWindowAux, EventMask,
            ImageFormat, PropMode, StackMode, WindowClass,
        };
        use x11rb::wrapper::ConnectionExt as _;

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

        /// The same, asking with `ask` again and again until then. Not at every turn: a window
        /// manager flooded with requests is seconds behind.
        fn until_asked(what: &str, ask: impl Fn(), mut test: impl FnMut() -> bool) {
            ask();
            let mut asked = Instant::now();
            until(what, || {
                if asked.elapsed() > Duration::from_millis(200) {
                    asked = Instant::now();
                    ask();
                }
                test()
            });
        }

        fn other(title: &str, hint: gdk::WindowTypeHint) -> gtk::Window {
            let window = gtk::Window::new(gtk::WindowType::Toplevel);
            window.set_title(title);
            window.set_type_hint(hint);
            window.set_default_size(300, 200);
            window
        }

        /// Another program: windows of its own on the display.
        struct App {
            x: RustConnection,
            root: u32,
        }

        /// Everything a test display shows.
        const ALL: (i16, i16, u16, u16) = (0, 0, 1100, 700);

        impl App {
            fn new(display: &str) -> Self {
                let (x, screen) = RustConnection::connect(Some(display)).unwrap();
                let root = x.setup().roots[screen].root;
                Self { x, root }
            }

            fn id(&self, w: &gdk::Window) -> u32 {
                let w = w.downcast_ref::<gdkx11::X11Window>().unwrap();
                w.xid() as u32
            }

            fn atom(&self, name: &str) -> u32 {
                let atom = self.x.intern_atom(false, name.as_bytes()).unwrap();
                atom.reply().unwrap().atom
            }

            /// A window kept above others that never asks for the focus. Without a `kind` the
            /// window manager does not manage it.
            fn window(&self, at: (i16, i16, u16, u16), kind: Option<&str>) -> u32 {
                let id = self.x.generate_id().unwrap();
                let look = CreateWindowAux::new()
                    .background_pixel(0x0033_6699)
                    .override_redirect(u32::from(kind.is_none()));
                let (x, y, width, height) = at;
                self.x
                    .create_window(
                        x11rb::COPY_FROM_PARENT as u8,
                        id,
                        self.root,
                        x,
                        y,
                        width,
                        height,
                        0,
                        WindowClass::INPUT_OUTPUT,
                        x11rb::COPY_FROM_PARENT,
                        &look,
                    )
                    .unwrap();
                if let Some(kind) = kind {
                    let set = |property: &str, of: AtomEnum, value: u32| {
                        let property = self.atom(property);
                        self.x
                            .change_property32(PropMode::REPLACE, id, property, of, &[value])
                            .unwrap();
                    };
                    set("_NET_WM_WINDOW_TYPE", AtomEnum::ATOM, self.atom(kind));
                    let above = self.atom("_NET_WM_STATE_ABOVE");
                    set("_NET_WM_STATE", AtomEnum::ATOM, above);
                    set("_NET_WM_USER_TIME", AtomEnum::CARDINAL, 0);
                }
                self.map(id);
                id
            }

            fn map(&self, id: u32) {
                self.x.map_window(id).unwrap();
                self.x.flush().unwrap();
            }

            fn raise(&self, id: u32) {
                let above = ConfigureWindowAux::new().stack_mode(StackMode::ABOVE);
                self.x.configure_window(id, &above).unwrap();
                self.x.flush().unwrap();
            }

            fn close(&self, id: u32) {
                self.x.destroy_window(id).unwrap();
                self.x.flush().unwrap();
            }

            /// Asks the window manager, as a pager does.
            fn ask(&self, window: u32, what: &str, value: u32) {
                let data = [value, 2, 0, 0, 0];
                let event = ClientMessageEvent::new(32, window, self.atom(what), data);
                let to = EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY;
                self.x.send_event(false, self.root, to, event).unwrap();
                self.x.flush().unwrap();
            }
        }

        /// The contrast of the text `label` shows with what is behind it, as drawn. Asks the
        /// display: reading GDK's own surface back aborts with the cairo of Ubuntu 22.04.
        fn contrast(app: &App, shown: &Shown, label: &gtk::Label) -> f64 {
            let own = app.id(&shown.window.window().unwrap());
            let (x, y) = label.translate_coordinates(&shown.window, 0, 0).unwrap();
            let size = label.allocation();
            let (width, height) = (size.width() as u16, size.height() as u16);
            let picture = app
                .x
                .get_image(
                    ImageFormat::Z_PIXMAP,
                    own,
                    x as i16,
                    y as i16,
                    width,
                    height,
                    !0,
                )
                .unwrap()
                .reply()
                .unwrap();
            // Four bytes a pixel, blue first: what Xvfb has at a depth of 24.
            assert!(picture.depth >= 24);
            assert_eq!(
                picture.data.len(),
                usize::from(width) * usize::from(height) * 4
            );
            let channel = |c: u8| {
                let c = f64::from(c) / 255.0;
                match c <= 0.040_45 {
                    true => c / 12.92,
                    false => ((c + 0.055) / 1.055).powf(2.4),
                }
            };
            let light = picture
                .data
                .chunks_exact(4)
                .map(|p| 0.2126 * channel(p[2]) + 0.7152 * channel(p[1]) + 0.0722 * channel(p[0]));
            let (low, high) = light.fold((1.0_f64, 0.0_f64), |(l, h), v| (l.min(v), h.max(v)));
            (high + 0.05) / (low + 0.05)
        }

        /// One test, as GTK belongs to one thread. CI runs it with `--ignored`:
        /// `xvfb-run -s "-screen 0 1100x700x24" sh -c 'openbox & cargo test ...'`.
        #[test]
        #[ignore = "needs an X11 display with a window manager"]
        fn on_a_real_x11_display() {
            gtk::init().unwrap();
            let name = gdk::Display::default().unwrap().name().to_string();
            let app = App::new(&name);
            let ready = app.atom("_NET_SUPPORTING_WM_CHECK");
            until("a window manager", || {
                let found = app
                    .x
                    .get_property(false, app.root, ready, AtomEnum::WINDOW, 0, 1);
                found.unwrap().reply().unwrap().value_len == 1
            });

            let seen = Arc::new(Mutex::new(Vec::new()));
            let log = seen.clone();
            let events: Events = Arc::new(move |e| log.lock().unwrap().push(e));
            let clear = || seen.lock().unwrap().clear();
            let has = |e| seen.lock().unwrap().contains(&e);
            // Asks as the supervisor does, until the answer comes.
            let looks = |what: &str, want: Seen| {
                clear();
                until_asked(what, check, || has(Event::Seen(want)));
            };

            let work = other("work", gdk::WindowTypeHint::Normal);
            let present = || work.present();
            until_asked("the person's window has the focus", present, || {
                work.is_active()
            });

            show(words(true), events.clone());
            check();
            assert!(!has(Event::Seen(Seen::Yes)), "not drawn yet");
            looks("shown", Seen::Yes);
            let shown = current().unwrap();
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
            keeps_focus("when it appeared");

            // It answers for new words only once they are drawn.
            clear();
            let mut next = words(true);
            next.line
                .push_str(" 2 permissions are active for this agent.");
            show(next, events.clone());
            check();
            assert!(!has(Event::Seen(Seen::Yes)), "new words not drawn yet");
            looks("the new words", Seen::Yes);

            let settings = gtk::Settings::default().unwrap();
            settings.set_gtk_theme_name(Some("Adwaita"));
            for dark in [false, true] {
                settings.set_gtk_application_prefer_dark_theme(dark);
                let end = Instant::now() + Duration::from_millis(400);
                until("the theme", || Instant::now() > end);
                for label in [&shown.title, &shown.line, &shown.note] {
                    let ratio = contrast(&app, &shown, label);
                    assert!(ratio >= 4.5, "{} has {ratio:.1}", label.text());
                }
            }
            settings.set_gtk_application_prefer_dark_theme(false);

            let on_every_workspace = || {
                until("on every workspace", || {
                    let on = number(&shown.window.window().unwrap(), "_NET_WM_DESKTOP");
                    on.is_some_and(|on| on & 0xFFFF_FFFF == 0xFFFF_FFFF)
                });
            };
            on_every_workspace();

            let first = shown.window.window().unwrap().frame_extents();
            assert!(
                first.y() + first.height() > i32::from(ALL.3) - 50,
                "{first:?}"
            );
            shown.window.iconify();
            until("minimised", || {
                let state = shown.window.window().unwrap().state();
                state.contains(gdk::WindowState::ICONIFIED)
            });
            looks("back after it was minimised", Seen::Yes);
            keeps_focus("after it was minimised");
            assert_eq!(shown.window.window().unwrap().frame_extents(), first);
            on_every_workspace();

            // The app's own window takes neither the indicator with it nor to every workspace.
            let on = number(&work.window().unwrap(), "_NET_WM_DESKTOP");
            assert_eq!(on, Some(0), "the person's window");
            app.ask(app.id(&work.window().unwrap()), "WM_CHANGE_STATE", 3);
            until("the person's window is minimised", || {
                let state = work.window().unwrap().state();
                state.contains(gdk::WindowState::ICONIFIED)
            });
            looks("still there", Seen::Yes);
            assert!(!has(Event::Seen(Seen::No)));
            work.present();
            until("the person's window is back", || work.is_active());

            shown.window.close();
            looks("still there after a close", Seen::Yes);
            shown.window.hide();
            looks("back after it was hidden", Seen::Yes);
            keeps_focus("after it was hidden");
            assert_eq!(shown.window.window().unwrap().frame_extents(), first);
            on_every_workspace();

            // Whether the window manager lists `id` above the indicator.
            let listed_above = |id: u32| {
                let own = shown.window.window().unwrap();
                let stack = own.screen().window_stack();
                let place = |id| stack.iter().position(|w| app.id(w) == id);
                place(id) > place(app.id(&own))
            };
            // Puts `id` on top until it covers the indicator, which may come back above it at
            // first on its own.
            let covers = |what: &str, id: u32| {
                let on_top = || {
                    app.map(id);
                    app.raise(id);
                };
                until_asked(what, on_top, || {
                    listed_above(id) && matches!(over(&shown), Over::Window)
                });
            };
            let is_above = |id: u32| {
                let stack = app
                    .x
                    .query_tree(app.root)
                    .unwrap()
                    .reply()
                    .unwrap()
                    .children;
                let d = Display {
                    x: App::new(&name).x,
                    root: app.root,
                };
                let own = shown.window.window().unwrap();
                let place = |w| stack.iter().position(|s| Some(*s) == d.top(w));
                place(id) > place(app.id(&own))
            };

            // Another app's window over the whole display: the indicator goes above it.
            let cover = app.window(ALL, Some("_NET_WM_WINDOW_TYPE_NORMAL"));
            covers("covered by an ordinary window", cover);
            looks("above the window that covered it", Seen::Yes);
            assert!(!is_above(cover));
            keeps_focus("after it was covered");

            // Minimised, that window covers nothing wherever it is in the order.
            covers("covered again", cover);
            app.ask(cover, "WM_CHANGE_STATE", 3);
            let raise = || app.raise(cover);
            until_asked("minimised above it", raise, || {
                let stack = shown.window.window().unwrap().screen().window_stack();
                let cover_now = stack.iter().find(|w| app.id(w) == cover);
                listed_above(cover) && cover_now.is_some_and(minimised)
            });
            assert!(matches!(over(&shown), Over::Nothing));

            // Nor does it on another workspace, until the person goes there.
            covers("covered once more", cover);
            app.ask(cover, "_NET_WM_DESKTOP", 1);
            until("nothing on this workspace", || {
                matches!(over(&shown), Over::Nothing)
            });
            let workspace = |n: u32| {
                app.ask(app.root, "_NET_CURRENT_DESKTOP", n);
                let root = shown.window.window().unwrap().screen().root_window();
                let root = root.unwrap();
                until("the workspace", || {
                    number(&root, "_NET_CURRENT_DESKTOP") == Some(n as usize)
                });
            };
            workspace(1);
            covers("covered on the other workspace", cover);
            looks("above it there too", Seen::Yes);
            app.close(cover);

            workspace(0);

            // Sent to another workspace, it does not count as seen until it is back on all.
            let own = shown.window.window().unwrap();
            app.ask(app.id(&own), "_NET_WM_DESKTOP", 1);
            until("on another workspace", || {
                matches!(over(&shown), Over::Window)
            });
            looks("back on every workspace", Seen::Yes);
            on_every_workspace();
            work.present();
            until("the person's window has the focus again", || {
                work.is_active()
            });

            let dock = app.window(ALL, Some("_NET_WM_WINDOW_TYPE_DOCK"));
            covers("covered by a panel", dock);
            app.close(dock);
            looks("seen once the panel closed", Seen::Yes);

            // A window the window manager does not list, as a menu or a tooltip.
            let popup = app.window(ALL, None);
            looks("under a popup", Seen::No);
            assert!(!has(Event::Seen(Seen::Yes)));
            app.close(popup);
            looks("seen once the popup closed", Seen::Yes);
            let (stop, here) = (stop_area(&shown, &own), own.frame_extents());
            let at = |x: i32, y: i32, width: i32, height: i32| {
                (x as i16, y as i16, width as u16, height as u16)
            };
            let popup = app.window(at(stop.x, stop.y, stop.width, stop.height), None);
            looks("Stop under a popup", Seen::No);
            assert!(!has(Event::Seen(Seen::Yes)));
            app.close(popup);
            looks("Stop free again", Seen::Yes);

            // A display that takes no more connections does not say what is above, though
            // it still lists the windows of the window manager.
            DISPLAY.with(|d| *d.borrow_mut() = None);
            let mut others = Vec::new();
            while let Ok(other) = RustConnection::connect(None) {
                others.push(other);
                assert!(others.len() < 5000, "the display takes any number");
            }
            assert!(matches!(over(&shown), Over::Unread));
            looks("the display does not answer", Seen::No);
            assert!(!has(Event::Seen(Seen::MayBeCovered)));
            drop(others);
            looks("the display answers again", Seen::Yes);
            let popup = app.window(at(here.x(), here.y() - 20, 150, 60), None);
            until("a tooltip at its edge", || is_above(popup));
            looks("seen beside a tooltip", Seen::Yes);
            assert!(is_above(popup) && !has(Event::Seen(Seen::No)));
            app.close(popup);

            // Windows that close while they are read must not end this process.
            let display = name.clone();
            let busy = std::thread::spawn(move || {
                let app = App::new(&display);
                let end = Instant::now() + Duration::from_millis(700);
                while Instant::now() < end {
                    let id = app.window(ALL, Some("_NET_WM_WINDOW_TYPE_NORMAL"));
                    std::thread::sleep(Duration::from_millis(4));
                    app.close(id);
                }
            });
            while !busy.is_finished() {
                over(&shown);
            }
            busy.join().unwrap();
            looks("seen once they are gone", Seen::Yes);

            // Moved by the person, it stays there while it can be used.
            shown.moved.set(true);
            shown.window.move_(20, 30);
            until("moved", || shown.window.position() == (20, 30));
            looks("seen where the person put it", Seen::Yes);
            assert!(shown.moved.get());
            shown.window.move_(ALL.2.into(), 30);
            until("past the edge", || matches!(over(&shown), Over::OffScreen));
            looks("back from past the edge", Seen::Yes);
            assert_eq!(own.frame_extents(), here);

            // The display it was put on shrinks, or is unplugged.
            shown.moved.set(true);
            let screen = app.x.randr_get_screen_resources(app.root).unwrap();
            let screen = screen.reply().unwrap();
            let mode = ModeInfo {
                width: 800,
                height: 500,
                dot_clock: 24_000_000,
                htotal: 800,
                vtotal: 500,
                name_len: 7,
                ..ModeInfo::default()
            };
            let mode = app.x.randr_create_mode(app.root, mode, b"smaller");
            let mode = mode.unwrap().reply().unwrap().mode;
            let output = screen.outputs[0];
            let added = app.x.randr_add_output_mode(output, mode).unwrap();
            added.check().unwrap();
            let set = app.x.randr_set_crtc_config(
                screen.crtcs[0],
                x11rb::CURRENT_TIME,
                screen.config_timestamp,
                0,
                0,
                mode,
                Rotation::ROTATE0,
                &[output],
            );
            let status = set.unwrap().reply().unwrap().status;
            assert_eq!(status, SetConfig::SUCCESS);
            until("a smaller display", || {
                let area = work.display().monitor(0).unwrap().geometry();
                (area.width(), area.height()) == (800, 500)
            });
            looks("seen on the smaller display", Seen::Yes);
            let now = own.frame_extents();
            assert!(now.x() + now.width() <= 800 && now.y() + now.height() <= 500);
            work.present();
            until("the person's window has the focus still", || {
                work.is_active()
            });

            // A dialog over it stays on top, and the indicator does not count as seen.
            let dialog = other("dialog", gdk::WindowTypeHint::Dialog);
            dialog.set_keep_above(true);
            dialog.set_default_size(4000, 3000);
            dialog.show();
            until("a dialog over it", || matches!(over(&shown), Over::Dialog));
            looks("under the dialog", Seen::No);
            assert!(!has(Event::Seen(Seen::Yes)));
            assert!(matches!(over(&shown), Over::Dialog));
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

    use super::super::indicator::{Area, Event, Events, Seen, Words};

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
            apply(mtm, shown, &words);
            // In front without making Dewee active or taking the keyboard.
            shown.panel.orderFrontRegardless();
            // Drawn now, as from here on it answers for these words.
            shown.panel.displayIfNeeded();
            *shown.target.ivars().events.borrow_mut() = events;
        });
    }

    pub fn hide() {
        if let Some(shown) = SHOWN.with(|s| s.borrow_mut().take()) {
            shown.panel.orderOut(None);
        }
    }

    pub fn check() {
        // The events only queue for the supervisor, so nothing comes back here meanwhile.
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        SHOWN.with(|s| {
            let mut s = s.borrow_mut();
            let Some(shown) = s.as_mut() else {
                return;
            };
            let on_a_display = is_on_a_display(mtm, shown);
            if !on_a_display {
                // Its display went away or shrank, or it was moved past the edge.
                place(mtm, shown);
            }
            // The system counts it as visible while any part of it is.
            let on_screen = on_a_display
                && shown.panel.isVisible()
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

    /// Whether all of it is on the displays, clear of the menu bar and the Dock.
    fn is_on_a_display(mtm: MainThreadMarker, shown: &Shown) -> bool {
        // Whole points: outwards for a display, inwards for the panel.
        let area = |r: NSRect, inwards: bool| {
            let (left, bottom) = (r.origin.x, r.origin.y);
            let (right, top) = (left + r.size.width, bottom + r.size.height);
            let whole = |v: f64, up: bool| (if up { v.ceil() } else { v.floor() }) as i32;
            let (x, y) = (whole(left, inwards), whole(bottom, inwards));
            Area {
                x,
                y,
                width: whole(right, !inwards) - x,
                height: whole(top, !inwards) - y,
            }
        };
        let screens = NSScreen::screens(mtm);
        let displays: Vec<_> = (0..screens.count())
            .map(|n| area(screens.objectAtIndex(n).visibleFrame(), false))
            .collect();
        area(shown.panel.frame(), true).is_on(&displays)
    }

    /// The bottom centre of the main display.
    fn place(mtm: MainThreadMarker, shown: &mut Shown) {
        // The first screen is the main display, the one with the menu bar.
        let Some(screen) = NSScreen::screens(mtm).firstObject() else {
            return;
        };
        let area = screen.visibleFrame();
        let size = shown.panel.frame().size;
        shown.panel.setFrameOrigin(NSPoint::new(
            area.origin.x + (area.size.width - size.width) / 2.0,
            area.origin.y + MARGIN,
        ));
        shown.placed = Some(shown.panel.frame().origin);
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
        let note = text(mtm, &NSFont::systemFontOfSize(11.0), &NSColor::labelColor());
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
        } else {
            place(mtm, shown);
        }
    }
}

#[cfg(windows)]
#[path = "native_indicator_windows.rs"]
mod imp;

/// No broker runs here, so no agent ever holds access to show.
#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
mod imp {
    use super::super::indicator::{Events, Words};

    pub fn show(_words: Words, _events: Events) {}

    pub fn check() {}

    pub fn hide() {}
}
