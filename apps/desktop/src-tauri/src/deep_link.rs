//! `dewee://` links: they name a conversation to look at, and nothing else.
//!
//! A link comes from anywhere (a web page, a mail, another program), so only one exact shape is
//! taken, the rest is dropped, and nothing is done on the host: the link is held in memory for a
//! few minutes until the WebView asks for it, signed in. The server still decides whether the
//! person may read what it names.
//!
//! `dewee://open/w/{workspace}/{rooms|dm}/{room}[/m/{message}]`

use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

/// Event telling the main window to ask for the link; it carries nothing.
pub const EVENT: &str = "dewee://deep-link";
/// How long a link waits for a sign-in before it is forgotten.
pub const TTL: Duration = Duration::from_secs(5 * 60);
const PREFIX: &str = "dewee://open/w/";
/// Longest link read at all.
const MAX_LINK: usize = 512;
/// Longest id of a workspace, room or message.
const MAX_ID: usize = 128;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeepLink {
    pub workspace_id: String,
    /// `rooms` or `dm`.
    pub kind: &'static str,
    pub room_id: String,
    pub message_id: Option<String>,
}

/// An id as one path segment: ASCII letters, digits, `-` and `_` only, so it can neither climb
/// nor carry an escape.
fn id(segment: &str) -> Option<String> {
    let fits = !segment.is_empty() && segment.len() <= MAX_ID;
    let plain = segment
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    (fits && plain).then(|| segment.to_string())
}

/// The link, when it is exactly one of the shapes above, matched as text.
///
/// The system's links arrive through the deep-link plugin already read by a URL parser, which
/// resolves `.` and `..` segments (also written as `%2e`) first. So what is matched here is the
/// resolved link; it can name only what a link written plainly could.
pub fn parse(raw: &str) -> Option<DeepLink> {
    if raw.len() > MAX_LINK {
        return None;
    }
    let parts: Vec<&str> = raw.strip_prefix(PREFIX)?.split('/').collect();
    let (workspace, kind, room, message) = match parts.as_slice() {
        [workspace, kind, room] => (workspace, kind, room, None),
        [workspace, kind, room, "m", message] => (workspace, kind, room, Some(message)),
        _ => return None,
    };
    let kind = match *kind {
        "r" | "rooms" => "rooms",
        "dm" => "dm",
        _ => return None,
    };
    Some(DeepLink {
        workspace_id: id(workspace)?,
        kind,
        room_id: id(room)?,
        message_id: match message {
            Some(message) => Some(id(message)?),
            None => None,
        },
    })
}

/// The last link opened and not yet taken. Never written to disk or a log.
#[derive(Default)]
pub struct Pending(Mutex<Option<(DeepLink, Instant)>>);

impl Pending {
    fn put(&self, link: DeepLink, now: Instant) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = Some((link, now));
    }

    /// The waiting link, once; nothing once it is older than `TTL`.
    fn take(&self, now: Instant) -> Option<DeepLink> {
        let (link, at) = self
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()?;
        (now.saturating_duration_since(at) <= TTL).then_some(link)
    }
}

/// Keeps the newest valid link of `urls` and tells the main window. Returns whether there was
/// one; a link of any other shape is dropped without a word of it in the log.
pub fn receive<R: Runtime>(app: &AppHandle<R>, urls: &[String]) -> bool {
    let Some(link) = urls.iter().rev().find_map(|url| parse(url)) else {
        eprintln!("Link: a link this app does not open was ignored");
        return false;
    };
    app.state::<Pending>().put(link, Instant::now());
    if let Err(error) = app.emit_to(crate::MAIN_WINDOW, EVENT, ()) {
        eprintln!("Link: the main window could not be told: {error}");
    }
    true
}

#[tauri::command]
pub fn deep_link_take(pending: State<'_, Pending>) -> Option<DeepLink> {
    pending.take(Instant::now())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(kind: &'static str, message: Option<&str>) -> Option<DeepLink> {
        Some(DeepLink {
            workspace_id: "ws-1".into(),
            kind,
            room_id: "room_2".into(),
            message_id: message.map(Into::into),
        })
    }

    #[test]
    fn takes_a_room_a_dm_and_a_message() {
        assert_eq!(parse("dewee://open/w/ws-1/r/room_2"), link("rooms", None));
        assert_eq!(
            parse("dewee://open/w/ws-1/rooms/room_2"),
            link("rooms", None)
        );
        assert_eq!(
            parse("dewee://open/w/ws-1/dm/room_2/m/m9"),
            link("dm", Some("m9"))
        );
    }

    #[test]
    fn drops_every_other_shape() {
        let long = format!("dewee://open/w/ws-1/r/{}", "a".repeat(MAX_ID + 1));
        for hostile in [
            "",
            "https://open/w/ws-1/r/room_2",
            "dewee://open/w/ws-1",
            "dewee://open/w/ws-1/r/room_2/",
            "dewee://open/w/ws-1/r/room_2?token=x",
            "dewee://open/w/ws-1/r/room_2#x",
            "dewee://open/w/ws-1/r/..",
            "dewee://open/w/ws-1/r/%2e%2e",
            "dewee://open/w/../r/room_2",
            "dewee://open/w/ws-1/settings/room_2",
            "dewee://open/w/ws-1/r/room_2/approve/1",
            "dewee://open/w/ws-1/r/room 2",
            "dewee://open/w/ws-1/r/phòng",
            "dewee://open@evil/w/ws-1/r/room_2",
            "dewee://evil/w/ws-1/r/room_2",
            "--flag=dewee://open/w/ws-1/r/room_2",
            long.as_str(),
        ] {
            assert_eq!(parse(hostile), None, "{hostile}");
        }
    }

    #[test]
    fn a_link_resolved_by_the_url_parser_is_still_held_to_the_shape() {
        let read = |raw: &str| url::Url::parse(raw).map(|url| url.to_string()).unwrap();
        assert_eq!(
            parse(&read("dewee://open/w/ws-1/r/x/%2e%2e/room_2")),
            link("rooms", None)
        );
        assert_eq!(parse(&read("dewee://open/w/ws-1/r/room_2/..")), None);
        assert_eq!(parse(&read("dewee://open/w/ws-1/r/a%2Fb")), None);
    }

    #[test]
    fn a_link_is_taken_once_and_not_after_its_time() {
        let pending = Pending::default();
        let now = Instant::now();
        pending.put(link("rooms", None).unwrap(), now);
        assert_eq!(pending.take(now + TTL), link("rooms", None));
        assert_eq!(pending.take(now), None);
        pending.put(link("rooms", None).unwrap(), now);
        assert_eq!(pending.take(now + TTL + Duration::from_secs(1)), None);
    }
}
