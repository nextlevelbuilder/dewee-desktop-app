//! Waiting until the windows typed into have read what was sent to them: each is sent a
//! `_NET_WM_PING`, which a client answers when it comes to it in its event queue, so after
//! the key presses sent before it.

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{
    AtomEnum, ChangeWindowAttributesAux, ClientMessageEvent, ConnectionExt as _, EventMask, Window,
};
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;

/// How long a window that answers pings may take.
pub(super) const ANSWER_WITHIN: Duration = Duration::from_secs(10);
/// How long a window that answers none is given to read what was typed.
pub(super) const SILENT_WINDOW_GRACE: Duration = Duration::from_secs(1);

x11rb::atom_manager! {
    Atoms: AtomsCookie {
        WM_PROTOCOLS,
        _NET_WM_PING,
    }
}

/// What the pings say now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Answer {
    /// Every window has read what was sent to it, or is gone.
    Read,
    Waiting,
    /// Time is up for a window that answers no ping: nothing says whether it read it all.
    Unknown,
    /// Time is up for a window that answers pings: it has not read it all.
    Unread,
}

/// Pings under way, on a connection of their own.
pub(super) struct Ping {
    conn: RustConnection,
    atoms: Atoms,
    /// The pinged windows that have not answered, with the stamp each must send back.
    waiting: Vec<(Window, u32)>,
    /// A window typed into answers no ping.
    silent: bool,
    started: Instant,
    asked: Instant,
}

impl std::fmt::Debug for Ping {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Ping")
            .field("waiting", &self.waiting.len())
            .field("silent", &self.silent)
            .finish_non_exhaustive()
    }
}

/// The window `from` or one above it that answers pings; `Some(None)` when none does, and
/// `None` when `from` is gone.
fn pingable(conn: &RustConnection, atoms: &Atoms, from: Window) -> Option<Option<Window>> {
    let mut window = from;
    loop {
        let protocols = conn
            .get_property(false, window, atoms.WM_PROTOCOLS, AtomEnum::ATOM, 0, 64)
            .ok()?
            .reply()
            .ok()?;
        if protocols
            .value32()
            .is_some_and(|mut v| v.any(|a| a == atoms._NET_WM_PING))
        {
            return Some(Some(window));
        }
        let tree = conn.query_tree(window).ok()?.reply().ok()?;
        if tree.parent == x11rb::NONE || tree.parent == tree.root {
            return Some(None);
        }
        window = tree.parent;
    }
}

impl Ping {
    /// Pings `windows`; `no_window` is set when some keys went to no window that can be
    /// asked. The caller has made the server handle those keys. `None` when the server
    /// cannot be reached.
    pub(super) fn send(windows: &BTreeSet<Window>, no_window: bool) -> Option<Self> {
        static STAMP: AtomicU32 = AtomicU32::new(0x4457_0000);
        let (conn, screen) = x11rb::connect(None).ok()?;
        let root = conn.setup().roots[screen].root;
        let atoms = Atoms::new(&conn).ok()?.reply().ok()?;
        // The answers are sent to the root window.
        conn.change_window_attributes(
            root,
            &ChangeWindowAttributesAux::new().event_mask(EventMask::SUBSTRUCTURE_NOTIFY),
        )
        .ok()?
        .check()
        .ok()?;
        let mut waiting = Vec::new();
        let mut silent = no_window;
        for focus in windows {
            match pingable(&conn, &atoms, *focus) {
                Some(Some(window)) => {
                    let stamp = STAMP.fetch_add(1, Ordering::Relaxed);
                    let ping = ClientMessageEvent::new(
                        32,
                        window,
                        atoms.WM_PROTOCOLS,
                        [atoms._NET_WM_PING, stamp, window, 0, 0],
                    );
                    conn.send_event(false, window, EventMask::NO_EVENT, ping)
                        .ok()?;
                    waiting.push((window, stamp));
                }
                Some(None) => silent = true,
                // Gone: it reads nothing any more.
                None => {}
            }
        }
        conn.flush().ok()?;
        let now = Instant::now();
        Some(Self {
            conn,
            atoms,
            waiting,
            silent,
            started: now,
            asked: now,
        })
    }

    /// True when nobody asked about these pings for a while: the action that waited for
    /// them ended.
    pub(super) fn abandoned(&self) -> bool {
        self.asked.elapsed() > SILENT_WINDOW_GRACE
    }

    pub(super) fn answer(&mut self) -> Answer {
        self.asked = Instant::now();
        while let Ok(Some(event)) = self.conn.poll_for_event() {
            if let Event::ClientMessage(m) = event {
                let data = m.data.as_data32();
                if m.type_ == self.atoms.WM_PROTOCOLS && data[0] == self.atoms._NET_WM_PING {
                    self.waiting
                        .retain(|(w, stamp)| !(*w == data[2] && *stamp == data[1]));
                }
            }
        }
        let conn = &self.conn;
        self.waiting.retain(|(w, _)| {
            conn.get_window_attributes(*w)
                .ok()
                .is_some_and(|c| c.reply().is_ok())
        });
        let waited = self.started.elapsed();
        match (self.waiting.is_empty(), self.silent) {
            (true, false) => Answer::Read,
            (true, true) if waited >= SILENT_WINDOW_GRACE => Answer::Unknown,
            (false, _) if waited >= ANSWER_WITHIN => Answer::Unread,
            _ => Answer::Waiting,
        }
    }
}
