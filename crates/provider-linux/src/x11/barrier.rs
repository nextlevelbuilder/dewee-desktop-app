//! Waiting until the window manager has caught up, before a mouse button goes down.
//!
//! A window manager grabs buttons on the windows it manages: a press freezes the pointer
//! until the manager lets it go on, and the release waits behind it. A manager busy with
//! earlier work, above all grabbing its bindings again after each change of the key map,
//! gets to that late, and a button released by a stop stays held for seconds. So it is
//! first asked something it answers in turn: `_NET_REQUEST_FRAME_EXTENTS` for a window of
//! our own. Its answer says it has handled everything that came before.

use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{
    AtomEnum, ChangeWindowAttributesAux, ClientMessageEvent, ConnectionExt as _, CreateWindowAux,
    EventMask, Window, WindowClass,
};
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;

/// How long a window manager is waited for; after that the button goes down regardless.
/// openbox on a slow virtual machine takes some 50 ms for each change of the key map, so
/// this covers several hundred of them.
const ANSWER_WITHIN: Duration = Duration::from_secs(30);
/// How long one call waits, so that an idle manager costs no more than its answer.
const POLL_FOR: Duration = Duration::from_millis(20);
/// A request nobody asked about for this long belongs to a press that was given up.
const ABANDONED_AFTER: Duration = Duration::from_millis(200);

x11rb::atom_manager! {
    Atoms: AtomsCookie {
        _NET_SUPPORTED,
        _NET_REQUEST_FRAME_EXTENTS,
        _NET_FRAME_EXTENTS,
    }
}

struct Asked {
    window: Window,
    since: Instant,
    looked: Instant,
}

/// The barrier, on a connection of its own.
pub(super) struct Barrier {
    conn: RustConnection,
    root: Window,
    atoms: Atoms,
    asked: Option<Asked>,
}

impl std::fmt::Debug for Barrier {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Barrier")
            .field("asked", &self.asked.is_some())
            .finish_non_exhaustive()
    }
}

impl Barrier {
    /// `None` when the server cannot be reached; presses then go out unchecked.
    pub(super) fn open() -> Option<Self> {
        let (conn, screen) = x11rb::connect(None).ok()?;
        let root = conn.setup().roots[screen].root;
        let atoms = Atoms::new(&conn).ok()?.reply().ok()?;
        Some(Self {
            conn,
            root,
            atoms,
            asked: None,
        })
    }

    /// True when a window manager is running that says it answers the request.
    fn manager_answers(&self) -> bool {
        let managed = self
            .conn
            .get_window_attributes(self.root)
            .ok()
            .and_then(|c| c.reply().ok())
            .is_some_and(|a| {
                u32::from(a.all_event_masks) & u32::from(EventMask::SUBSTRUCTURE_REDIRECT) != 0
            });
        managed
            && self
                .conn
                .get_property(
                    false,
                    self.root,
                    self.atoms._NET_SUPPORTED,
                    AtomEnum::ATOM,
                    0,
                    1024,
                )
                .ok()
                .and_then(|c| c.reply().ok())
                .and_then(|r| {
                    r.value32()
                        .map(|mut v| v.any(|a| a == self.atoms._NET_REQUEST_FRAME_EXTENTS))
                })
                .unwrap_or(false)
    }

    fn ask(&self) -> Option<Window> {
        let window = self.conn.generate_id().ok()?;
        self.conn
            .create_window(
                x11rb::COPY_DEPTH_FROM_PARENT,
                window,
                self.root,
                0,
                0,
                1,
                1,
                0,
                WindowClass::INPUT_OUTPUT,
                x11rb::COPY_FROM_PARENT,
                &CreateWindowAux::new(),
            )
            .ok()?;
        self.conn
            .change_window_attributes(
                window,
                &ChangeWindowAttributesAux::new().event_mask(EventMask::PROPERTY_CHANGE),
            )
            .ok()?;
        let request =
            ClientMessageEvent::new(32, window, self.atoms._NET_REQUEST_FRAME_EXTENTS, [0u32; 5]);
        self.conn
            .send_event(
                false,
                self.root,
                EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY,
                request,
            )
            .ok()?;
        self.conn.flush().ok()?;
        Some(window)
    }

    fn done(&mut self) {
        if let Some(asked) = self.asked.take() {
            let _ = self.conn.destroy_window(asked.window);
            let _ = self.conn.flush();
        }
    }

    fn answered(&self, window: Window) -> bool {
        while let Ok(Some(event)) = self.conn.poll_for_event() {
            if let Event::PropertyNotify(p) = event {
                if p.window == window && p.atom == self.atoms._NET_FRAME_EXTENTS {
                    return true;
                }
            }
        }
        false
    }

    /// Whether a button may go down now: `false` while the window manager has not yet
    /// answered, to be asked again shortly. True at once with no manager to ask.
    pub(super) fn ready(&mut self) -> bool {
        if self
            .asked
            .as_ref()
            .is_some_and(|a| a.looked.elapsed() > ABANDONED_AFTER)
        {
            self.done();
        }
        if self.asked.is_none() {
            if !self.manager_answers() {
                return true;
            }
            let Some(window) = self.ask() else {
                return true;
            };
            let now = Instant::now();
            self.asked = Some(Asked {
                window,
                since: now,
                looked: now,
            });
        }
        let Some((window, since)) = self.asked.as_ref().map(|a| (a.window, a.since)) else {
            return true;
        };
        let until = Instant::now() + POLL_FOR;
        loop {
            if self.answered(window) || since.elapsed() >= ANSWER_WITHIN {
                self.done();
                return true;
            }
            if Instant::now() >= until {
                break;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        if let Some(asked) = self.asked.as_mut() {
            asked.looked = Instant::now();
        }
        false
    }
}
