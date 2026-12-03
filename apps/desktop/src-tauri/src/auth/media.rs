//! Files attached to a chat turn. A file is uploaded on its own (`client_upload`), and the
//! server answers with an opaque reference to its stored copy; the turn then names that
//! reference in `media`. The bounds here are the server's own, checked again so a file or
//! a reference the server would refuse never leaves the device. The server checks every
//! reference once more when the turn runs, including that the file is the member's own.
//!
//! The WebView hands the host the file's bytes, never a path: the host reads no file the
//! WebView names.

use serde::{Deserialize, Serialize};
use url::form_urlencoded;

/// Largest file the server stores: 10 MiB.
pub const MAX_MEDIA_BYTES: usize = 10 * 1024 * 1024;
/// Most files one turn may name.
pub const MAX_MEDIA_FILES: usize = 10;
/// Longest file name, in UTF-16 code units, as the server counts it.
const MAX_FILENAME: usize = 255;
/// Longest stored-file reference.
const MAX_PATH: usize = 1024;
/// Longest media type.
const MAX_TYPE: usize = 127;
/// Longest upload metadata header the host reads.
const MAX_META: usize = 4096;

/// A stored file a turn names, exactly as the relay's `chat/stream` body takes it.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct MediaRef {
    pub path: String,
    pub filename: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
}

/// Non-empty, at most `max` UTF-16 code units, and no control character.
fn bounded(value: &str, max: usize) -> bool {
    !value.is_empty() && value.encode_utf16().count() <= max && !value.chars().any(char::is_control)
}

/// A turn's references: at most `MAX_MEDIA_FILES`, each within the server's bounds.
pub fn check_media(media: &[MediaRef]) -> Result<(), &'static str> {
    if media.len() > MAX_MEDIA_FILES {
        return Err("too many files");
    }
    let valid = media.iter().all(|m| {
        bounded(&m.path, MAX_PATH)
            && bounded(&m.filename, MAX_FILENAME)
            && m.mime_type
                .as_deref()
                .map_or(true, |t| bounded(t, MAX_TYPE))
    });
    if valid {
        Ok(())
    } else {
        Err("invalid file reference")
    }
}

/// What an upload names besides its bytes, from its form-encoded metadata header.
#[derive(Debug, PartialEq, Eq)]
pub struct UploadMeta {
    pub workspace_id: String,
    pub file_name: String,
    /// The id a `client_cancel` stops it with.
    pub request_id: String,
    /// The channel progress goes to (`__CHANNEL__:<id>`).
    pub progress: String,
}

/// Reads an upload's metadata: exactly the keys `workspace`, `name`, `request` and
/// `progress`, each once, with a file name the server accepts.
pub fn parse_upload_meta(header: &str) -> Result<UploadMeta, &'static str> {
    if header.len() > MAX_META {
        return Err("invalid upload");
    }
    let (mut workspace, mut name, mut request, mut progress) = (None, None, None, None);
    for (key, value) in form_urlencoded::parse(header.as_bytes()) {
        let slot = match key.as_ref() {
            "workspace" => &mut workspace,
            "name" => &mut name,
            "request" => &mut request,
            "progress" => &mut progress,
            _ => return Err("invalid upload"),
        };
        if slot.replace(value.into_owned()).is_some() {
            return Err("invalid upload");
        }
    }
    let (Some(workspace_id), Some(file_name), Some(request_id), Some(progress)) =
        (workspace, name, request, progress)
    else {
        return Err("invalid upload");
    };
    if !bounded(&file_name, MAX_FILENAME) {
        return Err("invalid file name");
    }
    Ok(UploadMeta {
        workspace_id,
        file_name,
        request_id,
        progress,
    })
}

/// A file the server would store: at least one byte and at most `MAX_MEDIA_BYTES`.
pub fn check_file(bytes: &[u8]) -> Result<(), &'static str> {
    if bytes.is_empty() {
        return Err("the file is empty");
    }
    if bytes.len() > MAX_MEDIA_BYTES {
        return Err("the file is larger than 10 MB");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn media(path: &str, filename: &str, mime_type: Option<&str>) -> MediaRef {
        MediaRef {
            path: path.into(),
            filename: filename.into(),
            mime_type: mime_type.map(Into::into),
        }
    }

    #[test]
    fn a_turn_names_at_most_ten_files_within_the_server_bounds() {
        let one = media("/uploads/a.png", "a.png", Some("image/png"));
        assert!(check_media(&vec![one.clone(); 10]).is_ok());
        assert!(check_media(&vec![one; 11]).is_err());
        assert!(check_media(&[media("", "a.png", None)]).is_err());
        assert!(check_media(&[media("/a", "a\nb.png", None)]).is_err());
        assert!(check_media(&[media(&"p".repeat(1025), "a.png", None)]).is_err());
        assert!(check_media(&[media("/a", "a.png", Some(&"t".repeat(128)))]).is_err());
        // Counted as the server counts: UTF-16 code units, not bytes.
        assert!(check_media(&[media("/a", &"ầ".repeat(255), None)]).is_ok());
        assert!(check_media(&[media("/a", &"ầ".repeat(256), None)]).is_err());
    }

    #[test]
    fn a_reference_with_any_other_key_is_refused() {
        let extra = serde_json::json!({ "path": "/a", "filename": "a", "owner": "x" });
        assert!(serde_json::from_value::<MediaRef>(extra).is_err());
        let typed = serde_json::json!({ "path": "/a", "filename": "a", "mime_type": "image/png" });
        assert_eq!(
            serde_json::from_value::<MediaRef>(typed).unwrap(),
            media("/a", "a", Some("image/png"))
        );
    }

    #[test]
    fn upload_metadata_has_exactly_its_keys_once() {
        let meta = parse_upload_meta(
            "workspace=ws_acme&name=B%C3%A1o%20c%C3%A1o.pdf&request=r1&progress=__CHANNEL__%3A7",
        )
        .unwrap();
        assert_eq!(meta.workspace_id, "ws_acme");
        assert_eq!(meta.file_name, "Báo cáo.pdf");
        assert_eq!(meta.request_id, "r1");
        assert_eq!(meta.progress, "__CHANNEL__:7");
        for bad in [
            "workspace=w&name=a&request=r",
            "workspace=w&name=a&request=r&progress=p&path=%2Fetc%2Fpasswd",
            "workspace=w&workspace=v&name=a&request=r&progress=p",
            "workspace=w&name=&request=r&progress=p",
            "workspace=w&name=a%0Ab&request=r&progress=p",
        ] {
            assert!(parse_upload_meta(bad).is_err(), "{bad}");
        }
        assert!(parse_upload_meta(&"a".repeat(MAX_META + 1)).is_err());
    }

    #[test]
    fn a_file_is_one_byte_to_ten_mib() {
        assert!(check_file(&[]).is_err());
        assert!(check_file(&[0]).is_ok());
        assert!(check_file(&vec![0; MAX_MEDIA_BYTES]).is_ok());
        assert!(check_file(&vec![0; MAX_MEDIA_BYTES + 1]).is_err());
    }
}
