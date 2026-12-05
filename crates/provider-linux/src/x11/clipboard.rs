//! The clipboard (the `CLIPBOARD` selection) as plain UTF-8 text. Reading asks the owner
//! to convert it on a connection of its own; writing makes a thread own the selection and
//! answer requests for it until another client takes it.

use super::{Atoms, X11Error};
use dewee_desktop_control::ProviderError;
use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{
    AtomEnum, ConnectionExt as _, CreateWindowAux, EventMask, PropMode, SelectionNotifyEvent,
    SelectionRequestEvent, Window, WindowClass, SELECTION_NOTIFY_EVENT,
};
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;
use x11rb::{COPY_DEPTH_FROM_PARENT, CURRENT_TIME, NONE};

/// How long the clipboard's owner gets to answer.
const ANSWER_WITHIN: Duration = Duration::from_secs(2);
/// The most clipboard bytes read; the contract cuts the text far shorter.
const MAX_READ: usize = 1 << 20;

fn gone<E>(_: E) -> ProviderError {
    ProviderError::TargetGone
}

/// A connection with an unmapped window of its own, to own or receive a selection.
struct Endpoint {
    conn: RustConnection,
    window: Window,
    atoms: Atoms,
}

fn open() -> Result<Endpoint, ProviderError> {
    let (conn, screen) = x11rb::connect(None)
        .map_err(|e| X11Error::Connect(e.to_string()))
        .map_err(|_: X11Error| ProviderError::UnsupportedEnvironment)?;
    let atoms = Atoms::new(&conn).map_err(gone)?.reply().map_err(gone)?;
    let root = conn.setup().roots[screen].root;
    let window = conn.generate_id().map_err(gone)?;
    conn.create_window(
        COPY_DEPTH_FROM_PARENT,
        window,
        root,
        0,
        0,
        1,
        1,
        0,
        WindowClass::INPUT_ONLY,
        0,
        &CreateWindowAux::new().event_mask(EventMask::PROPERTY_CHANGE),
    )
    .map_err(gone)?
    .check()
    .map_err(gone)?;
    Ok(Endpoint {
        conn,
        window,
        atoms,
    })
}

/// The next event, waiting until `deadline`.
fn next_event(conn: &RustConnection, deadline: Instant) -> Option<Event> {
    loop {
        if let Some(e) = conn.poll_for_event().ok()? {
            return Some(e);
        }
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// The clipboard's text, `None` when it is empty or holds no text.
pub fn read() -> Result<Option<String>, ProviderError> {
    let e = open()?;
    let owner = e
        .conn
        .get_selection_owner(e.atoms.CLIPBOARD)
        .map_err(gone)?
        .reply()
        .map_err(gone)?
        .owner;
    if owner == NONE {
        return Ok(None);
    }
    for target in [e.atoms.UTF8_STRING, u32::from(AtomEnum::STRING)] {
        e.conn
            .convert_selection(
                e.window,
                e.atoms.CLIPBOARD,
                target,
                e.atoms.DEWEE_CLIPBOARD,
                CURRENT_TIME,
            )
            .map_err(gone)?;
        e.conn.flush().map_err(gone)?;
        let deadline = Instant::now() + ANSWER_WITHIN;
        let notify = loop {
            match next_event(&e.conn, deadline) {
                Some(Event::SelectionNotify(n)) => break Some(n),
                Some(_) => continue,
                None => break None,
            }
        };
        let Some(notify) = notify else {
            return Err(ProviderError::TargetGone);
        };
        if notify.property == NONE {
            continue;
        }
        let bytes = take(&e, deadline)?;
        let text = if target == e.atoms.UTF8_STRING {
            String::from_utf8_lossy(&bytes).into_owned()
        } else {
            bytes.iter().map(|b| char::from(*b)).collect()
        };
        return Ok(Some(text));
    }
    Ok(None)
}

/// Reads and deletes the converted property, following an incremental (`INCR`) transfer.
fn take(e: &Endpoint, deadline: Instant) -> Result<Vec<u8>, ProviderError> {
    let get = || {
        e.conn
            .get_property(
                true,
                e.window,
                e.atoms.DEWEE_CLIPBOARD,
                AtomEnum::ANY,
                0,
                u32::MAX / 4,
            )
            .map_err(gone)?
            .reply()
            .map_err(gone)
    };
    let first = get()?;
    if first.type_ != e.atoms.INCR {
        return Ok(first.value);
    }
    e.conn.flush().map_err(gone)?;
    let mut out = Vec::new();
    loop {
        match next_event(&e.conn, deadline) {
            Some(Event::PropertyNotify(p))
                if p.atom == e.atoms.DEWEE_CLIPBOARD
                    && p.state == x11rb::protocol::xproto::Property::NEW_VALUE =>
            {
                let chunk = get()?;
                e.conn.flush().map_err(gone)?;
                if chunk.value.is_empty() {
                    return Ok(out);
                }
                out.extend_from_slice(&chunk.value);
                if out.len() > MAX_READ {
                    out.truncate(MAX_READ);
                    return Ok(out);
                }
            }
            Some(_) => continue,
            None => return Err(ProviderError::TargetGone),
        }
    }
}

/// Answers one request for the selection holding `text`.
fn answer(e: &Endpoint, req: &SelectionRequestEvent, text: &str) {
    let a = &e.atoms;
    let property = if req.property == NONE {
        req.target
    } else {
        req.property
    };
    let latin1: Option<Vec<u8>> = text
        .chars()
        .map(|c| u8::try_from(u32::from(c)).ok())
        .collect();
    let done = if req.target == a.TARGETS {
        let targets = [
            a.TARGETS,
            a.UTF8_STRING,
            a.TEXT_PLAIN,
            a.TEXT,
            u32::from(AtomEnum::STRING),
        ];
        e.conn
            .change_property32(
                PropMode::REPLACE,
                req.requestor,
                property,
                AtomEnum::ATOM,
                &targets,
            )
            .is_ok()
    } else if [a.UTF8_STRING, a.TEXT_PLAIN, a.TEXT].contains(&req.target) {
        e.conn
            .change_property8(
                PropMode::REPLACE,
                req.requestor,
                property,
                a.UTF8_STRING,
                text.as_bytes(),
            )
            .is_ok()
    } else if req.target == u32::from(AtomEnum::STRING) {
        latin1.is_some_and(|bytes| {
            e.conn
                .change_property8(
                    PropMode::REPLACE,
                    req.requestor,
                    property,
                    AtomEnum::STRING,
                    &bytes,
                )
                .is_ok()
        })
    } else {
        false
    };
    let reply = SelectionNotifyEvent {
        response_type: SELECTION_NOTIFY_EVENT,
        sequence: 0,
        time: req.time,
        requestor: req.requestor,
        selection: req.selection,
        target: req.target,
        property: if done { property } else { NONE },
    };
    let _ = e
        .conn
        .send_event(false, req.requestor, EventMask::NO_EVENT, reply);
    let _ = e.conn.flush();
}

/// Makes the clipboard hold `text`, served from a thread until another client takes it.
pub fn write(text: &str) -> Result<(), ProviderError> {
    let e = open()?;
    e.conn
        .set_selection_owner(e.window, e.atoms.CLIPBOARD, CURRENT_TIME)
        .map_err(gone)?;
    let owner = e
        .conn
        .get_selection_owner(e.atoms.CLIPBOARD)
        .map_err(gone)?
        .reply()
        .map_err(gone)?
        .owner;
    if owner != e.window {
        return Err(ProviderError::TargetGone);
    }
    let text = text.to_owned();
    std::thread::Builder::new()
        .name("dewee-clipboard".into())
        .spawn(move || loop {
            match e.conn.wait_for_event() {
                Ok(Event::SelectionRequest(req)) => answer(&e, &req, &text),
                Ok(Event::SelectionClear(_)) | Err(_) => return,
                Ok(_) => {}
            }
        })
        .map_err(|_| ProviderError::TargetGone)?;
    Ok(())
}
