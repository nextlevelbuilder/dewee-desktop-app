//! Opening a file an agent linked in chat, against the fake server (`client_chat_file_open`).

use std::path::PathBuf;
use std::sync::Mutex;

use serde_json::{json, Value};

use super::super::files;
use super::super::session::{
    ChatFileOpenRequest, ClientError, SavedFile, SessionView, UNEXPECTED_ANSWER,
};
use super::{Browser, Harness};

const FILE_PATH: &str = "/v1/files/app/u_1/q3%20final.pdf";
const KEY: &str = "agent:super-agent:app:direct:u_1";

fn file_open(path: &str) -> ChatFileOpenRequest {
    ChatFileOpenRequest {
        workspace_id: "ws_acme".into(),
        session_key: KEY.into(),
        path: path.into(),
    }
}

fn refused(result: Result<SavedFile, ClientError>) -> ClientError {
    result.expect_err("expected the open to be refused")
}

/// A scratch cache folder for one test, gone when it ends.
struct Cache(PathBuf);

impl Cache {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("dewee-opened-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        Self(dir)
    }
}

impl Drop for Cache {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn answer_with(h: &Harness, raw: String) {
    h.server.with(|s| s.file_answer = Some(raw.into_bytes()));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_open_posts_the_path_as_written_and_saves_the_file_in_the_accounts_own_folder() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    let cache = Cache::new("save");
    let saved = h
        .manager
        .chat_file_open(&file_open(FILE_PATH), &cache.0)
        .await
        .unwrap();
    assert_eq!(saved.file_name, "q3.pdf");
    assert!(saved.passive_type);
    // Marked as downloaded on a volume that keeps the mark, so nothing to warn about.
    assert!(!saved.unmarked);
    let folder = files::account_folder(&cache.0, &account.id);
    assert_eq!(saved.path.parent(), Some(folder.as_path()));
    assert_eq!(std::fs::read(&saved.path).unwrap(), b"%PDF-1.7");
    assert_eq!(
        files::disposition(&saved.path, saved.passive_type),
        files::Disposition::Open
    );
    let sent: Vec<Value> = h
        .server
        .with(|s| s.file_opens.clone())
        .iter()
        .map(|b| serde_json::from_str(b).unwrap())
        .collect();
    assert_eq!(sent, vec![json!({ "session_key": KEY, "path": FILE_PATH })]);
    // Every open asks again, and never overwrites the last.
    let again = h
        .manager
        .chat_file_open(&file_open(FILE_PATH), &cache.0)
        .await
        .unwrap();
    assert_eq!(again.file_name, "q3 (2).pdf");
    assert_eq!(h.server.with(|s| s.file_opens.len()), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_open_refuses_a_path_or_conversation_it_would_not_send() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let cache = Cache::new("refuse");
    for path in [
        "https://evil.example/v1/files/a.pdf",
        "/v1/files/a/../b.pdf",
        "/v1/files/a%2Fb.pdf",
        "/v1/files/a.pdf?ft=x",
        "/v1/media/a.png",
        "/v1/files/a\\b.pdf",
    ] {
        let error = refused(h.manager.chat_file_open(&file_open(path), &cache.0).await);
        assert_eq!(error.code, "INVALID_REQUEST", "{path}");
    }
    let mut bad_key = file_open(FILE_PATH);
    bad_key.session_key = "a/b".into();
    assert_eq!(
        refused(h.manager.chat_file_open(&bad_key, &cache.0).await).code,
        "INVALID_REQUEST"
    );
    assert!(h.server.with(|s| s.file_opens.is_empty()));
    assert!(!cache.0.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_open_never_follows_a_redirect() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let cache = Cache::new("redirect");
    let to = format!("https://127.0.0.1:{}/followed", h.server.port);
    answer_with(
        &h,
        format!("HTTP/1.1 302 Found\r\nLocation: {to}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
    );
    let error = refused(
        h.manager
            .chat_file_open(&file_open(FILE_PATH), &cache.0)
            .await,
    );
    assert_eq!(error.code, "UNAVAILABLE");
    assert_eq!(
        error.details,
        Some(json!({ "relay_code": UNEXPECTED_ANSWER }))
    );
    assert!(!h.server.with(|s| s.followed));
    assert!(!cache.0.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_past_the_limit_is_refused_whatever_it_declared() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let cache = Cache::new("cap");
    answer_with(
        &h,
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            files::MAX_FILE_BYTES + 1
        ),
    );
    let error = refused(
        h.manager
            .chat_file_open(&file_open(FILE_PATH), &cache.0)
            .await,
    );
    assert_eq!(error.code, "REQUEST_TOO_LARGE");
    assert_eq!(
        error.details.as_ref().unwrap()["relay_code"],
        json!("file_too_large")
    );
    // No declared length, and one byte past the limit.
    let mut streamed =
        b"HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nConnection: close\r\n\r\n".to_vec();
    streamed.resize(streamed.len() + files::MAX_FILE_BYTES + 1, b'x');
    h.server.with(|s| s.file_answer = Some(streamed));
    let error = refused(
        h.manager
            .chat_file_open(&file_open(FILE_PATH), &cache.0)
            .await,
    );
    assert_eq!(error.code, "REQUEST_TOO_LARGE");
    assert!(!cache.0.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_of_any_other_type_is_saved_to_be_shown_in_its_folder_never_opened() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let cache = Cache::new("reveal");
    for (content_type, name) in [
        ("text/html", "page.html"),
        ("application/octet-stream", "setup.exe"),
        ("image/svg+xml", "chart.svg"),
        // A passive name the server served as something else is not opened either.
        ("text/html", "notes.txt"),
    ] {
        answer_with(
            &h,
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Disposition: attachment; filename=\"{name}\"\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi"
            ),
        );
        let saved = h
            .manager
            .chat_file_open(&file_open(FILE_PATH), &cache.0)
            .await
            .unwrap();
        assert_eq!(saved.file_name, name);
        assert_eq!(
            files::disposition(&saved.path, saved.passive_type),
            files::Disposition::Reveal,
            "{name}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_file_open_says_why_and_never_holds_the_bearer() {
    let h = Harness::new(Browser::Approve).await;
    h.sign_in().await;
    let cache = Cache::new("refusals");
    for (status, sent, expected) in [
        (403, "file_forbidden", "PERMISSION_DENIED"),
        (404, "file_not_found", "NOT_FOUND"),
        (404, "not_found", "NOT_FOUND"),
        (413, "file_too_large", "REQUEST_TOO_LARGE"),
        (429, "rate_limited", "RATE_LIMITED"),
    ] {
        let body = json!({ "error": { "code": sent, "message": "refused" } }).to_string();
        answer_with(
            &h,
            format!(
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            ),
        );
        let error = refused(
            h.manager
                .chat_file_open(&file_open(FILE_PATH), &cache.0)
                .await,
        );
        assert_eq!(error.code, expected, "{sent}");
        assert_eq!(error.details.as_ref().unwrap()["relay_code"], json!(sent));
        let shown = serde_json::to_string(&error).unwrap();
        assert!(
            !shown.contains("dfa_") && !shown.contains("Bearer"),
            "{shown}"
        );
    }
    assert!(!cache.0.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn opened_files_are_cleared_when_the_account_signs_out() {
    let h = Harness::new(Browser::Approve).await;
    let account = h.sign_in().await;
    let cache = Cache::new("sign-out");
    let last = Mutex::new(files::AccountFiles::default());
    // As the host's session notifier does on each change it announces.
    let follow = |view: SessionView| {
        let now = match view {
            SessionView::SignedIn { account } => Some(account.id),
            SessionView::SignedOut { .. } => None,
        };
        files::clear_on_account_change(&last, now.as_deref(), &cache.0);
    };
    follow(h.manager.session());
    let saved = h
        .manager
        .chat_file_open(&file_open(FILE_PATH), &cache.0)
        .await
        .unwrap();
    follow(h.manager.session());
    assert!(saved.path.exists());
    h.manager.sign_out(&account.id).await.unwrap();
    follow(h.manager.session());
    assert!(!saved.path.exists());
    let error = refused(
        h.manager
            .chat_file_open(&file_open(FILE_PATH), &cache.0)
            .await,
    );
    assert_eq!(error.code, "UNAUTHENTICATED");
}
