//! RFC 8252 loopback redirect: a listener on `127.0.0.1` with an ephemeral port, bound
//! before the browser opens. Each connection is served on its own task with a short
//! read deadline, so an idle or speculative connection never holds up the next one.
//! Before anything is read, a connection must be owned by this app's OS account (see
//! `peer`); any other is closed without an answer. Only `GET /callback` with the exact
//! `state` ends the wait. When served, `GET /start` redirects to the authorization URL
//! and the wait goes on. Any other request gets a 400 and the listener keeps waiting
//! until that callback, the timeout or a cancel.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio::task::{AbortHandle, JoinSet};

use super::peer::{SameUser, Unchecked};
use super::secret::{constant_time_eq, Secret};

const CALLBACK_PATH: &str = "/callback";
/// Redirects to the authorization URL, when served (see `Loopback::serve_start`).
const START_PATH: &str = "/start";
/// A browser's request head is far smaller; anything bigger is not our callback.
const MAX_HEAD: usize = 8 * 1024;
/// A connection that has not sent its request head by then is closed.
const READ_TIMEOUT: Duration = Duration::from_secs(2);
/// Connections served at once. A new connection beyond this closes the oldest idle one
/// (no complete request line yet), so a flood of idle connections cannot keep the
/// browser's callback out. Only this sign-in's callback (`GET /callback` with the exact
/// `state`) marks a connection busy, and a busy connection is never closed for a
/// newcomer; any other request line is answered with a 400 and closed at once, so it
/// frees its slot. When every slot is busy, the newcomer is closed instead.
const MAX_CONNECTIONS: usize = 16;

/// A connection's progress, shared by its task and the eviction in `wait`.
const IDLE: u8 = 0;
/// Its request line is this sign-in's callback: its answer is moments away.
const BUSY: u8 = 1;
/// Closed to make room; its task is being stopped.
const EVICTED: u8 = 2;

struct Connection {
    task: AbortHandle,
    progress: Arc<AtomicU8>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CallbackError {
    /// The person declined in the browser (`error=access_denied`).
    Denied,
    /// The server redirected with another OAuth error.
    Refused(String),
    Expired,
    Cancelled,
    /// The owner of a connection could not be looked up, so no callback can be trusted.
    Unchecked,
    Io,
}

/// The language of the page the browser shows when it returns to the app.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PageLocale {
    En,
    Vi,
}

impl PageLocale {
    pub fn parse(tag: Option<&str>) -> Self {
        match tag {
            Some(t)
                if t.eq_ignore_ascii_case("vi") || t.to_ascii_lowercase().starts_with("vi-") =>
            {
                Self::Vi
            }
            _ => Self::En,
        }
    }

    fn page(self, page: Page) -> (&'static str, &'static str) {
        let lang = match self {
            Self::En => "en",
            Self::Vi => "vi",
        };
        let text = match (self, page) {
            (Self::En, Page::SignedIn) => "Signed in. You can close this tab and return to Dewee.",
            (Self::En, Page::Declined) => "Sign-in was cancelled. You can close this tab.",
            (Self::En, Page::Unfinished) => "Sign-in didn't finish. Return to Dewee and try again.",
            (Self::En, Page::NotThisRequest) => {
                "This link doesn't belong to the sign-in Dewee is waiting for."
            }
            (Self::Vi, Page::SignedIn) => {
                "Đã đăng nhập. Bạn có thể đóng thẻ này và quay lại Dewee."
            }
            (Self::Vi, Page::Declined) => "Đã hủy đăng nhập. Bạn có thể đóng thẻ này.",
            (Self::Vi, Page::Unfinished) => {
                "Đăng nhập chưa hoàn tất. Hãy quay lại Dewee và thử lại."
            }
            (Self::Vi, Page::NotThisRequest) => {
                "Liên kết này không thuộc lần đăng nhập mà Dewee đang chờ."
            }
        };
        (lang, text)
    }
}

#[derive(Clone, Copy)]
enum Page {
    SignedIn,
    Declined,
    Unfinished,
    NotThisRequest,
}

pub struct Loopback {
    listener: TcpListener,
    port: u16,
    same_user: SameUser,
    /// Where `GET /start` redirects, when it is served.
    start: Option<Arc<str>>,
}

impl Loopback {
    /// Bind the listener; it answers only connections `same_user` accepts.
    pub async fn bind(same_user: SameUser) -> std::io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        Ok(Self {
            listener,
            port,
            same_user,
            start: None,
        })
    }

    /// The exact redirect URI the issuer must match: `http://127.0.0.1:<port>/callback`.
    pub fn redirect_uri(&self) -> String {
        format!("http://127.0.0.1:{}{CALLBACK_PATH}", self.port)
    }

    /// Serve `GET /start` as a redirect to `authorize_url`, and return that start address
    /// (`http://127.0.0.1:<port>/start`). It carries no secret, so the browser can be
    /// opened at it instead of the authorization URL. Like every request, it is answered
    /// only on connections `same_user` accepts, as often as asked, and it never holds a
    /// slot or ends the wait.
    pub fn serve_start(&mut self, authorize_url: &str) -> String {
        self.start = Some(Arc::from(authorize_url));
        format!("http://127.0.0.1:{}{START_PATH}", self.port)
    }

    /// Wait for the callback carrying `state`, until `timeout` or `cancel`. Consumes the
    /// listener and stops every connection task, so the port closes whatever the outcome.
    pub async fn wait(
        self,
        state: &str,
        timeout: Duration,
        mut cancel: oneshot::Receiver<()>,
        locale: PageLocale,
    ) -> Result<Secret, CallbackError> {
        let expect = Arc::new(Expect {
            state: Arc::from(state),
            start: self.start.clone(),
            locale,
            same_user: self.same_user.clone(),
        });
        let (outcome_tx, mut outcomes) = mpsc::channel(1);
        let mut connections = JoinSet::new();
        // Running connections, oldest first.
        let mut open = VecDeque::new();
        let deadline = tokio::time::sleep(timeout);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                _ = &mut deadline => return Err(CallbackError::Expired),
                _ = &mut cancel => return Err(CallbackError::Cancelled),
                Some(outcome) = outcomes.recv() => return outcome,
                Some(_) = connections.join_next(), if !connections.is_empty() => {}
                accepted = self.listener.accept() => {
                    let (stream, _) = accepted.map_err(|_| CallbackError::Io)?;
                    open.retain(|c: &Connection| !c.task.is_finished());
                    if open.len() >= MAX_CONNECTIONS {
                        // Claim the oldest idle connection; one whose request line proves
                        // to be the callback at the same moment wins that race and is kept.
                        let idle = open.iter().position(|c| {
                            c.progress
                                .compare_exchange(IDLE, EVICTED, Ordering::SeqCst, Ordering::SeqCst)
                                .is_ok()
                        });
                        match idle.and_then(|i| open.remove(i)) {
                            Some(evicted) => evicted.task.abort(),
                            // Every connection is mid-request: close the newcomer.
                            None => continue,
                        }
                    }
                    let (expect, outcome_tx) = (expect.clone(), outcome_tx.clone());
                    let progress = Arc::new(AtomicU8::new(IDLE));
                    let shared = progress.clone();
                    let task = connections.spawn(async move {
                        if let Some(outcome) = handle(stream, &expect, &shared).await {
                            let _ = outcome_tx.send(outcome).await;
                        }
                    });
                    open.push_back(Connection { task, progress });
                }
            }
        }
    }
}

/// What every connection of one wait is checked against.
struct Expect {
    state: Arc<str>,
    /// Where `GET /start` redirects, when it is served.
    start: Option<Arc<str>>,
    locale: PageLocale,
    same_user: SameUser,
}

/// What a connection's request line turned out to be.
enum Request {
    /// The callback for this sign-in, with its head read in full.
    Callback(Result<Secret, CallbackError>),
    /// `GET /start` while it is served, with its head read in full.
    Start,
    /// Any other request line, including a bare line break or a wrong `state`.
    Other,
}

/// `None` when the request was not the callback for this sign-in, so the wait goes on.
async fn handle(
    mut stream: TcpStream,
    expect: &Expect,
    progress: &AtomicU8,
) -> Option<Result<Secret, CallbackError>> {
    // Another account's connection is closed before a byte is read or sent: it gets
    // neither the start redirect nor a slot, and not even the exact `state` ends the wait.
    match owned_here(&stream, expect.same_user.clone()).await {
        Ok(true) => {}
        Ok(false) => return None,
        Err(Unchecked) => return Some(Err(CallbackError::Unchecked)),
    }
    let locale = expect.locale;
    let request = tokio::time::timeout(READ_TIMEOUT, read_request(&mut stream, expect, progress));
    let outcome = match request.await {
        Ok(Some(Request::Callback(outcome))) => outcome,
        Ok(Some(Request::Start)) => {
            if let Some(target) = &expect.start {
                redirect(&mut stream, target).await;
            }
            return None;
        }
        Ok(Some(Request::Other)) => {
            respond(&mut stream, "400 Bad Request", locale, Page::NotThisRequest).await;
            return None;
        }
        _ => return None,
    };
    let page = match &outcome {
        Ok(_) => Page::SignedIn,
        Err(CallbackError::Denied) => Page::Declined,
        Err(_) => Page::Unfinished,
    };
    respond(&mut stream, "200 OK", locale, page).await;
    Some(outcome)
}

/// Whether `stream` is owned by this app's OS account. The lookup reads a file, so it
/// runs off the async workers. A connection that is already gone is not ours.
async fn owned_here(stream: &TcpStream, same_user: SameUser) -> Result<bool, Unchecked> {
    let (Ok(peer), Ok(local)) = (stream.peer_addr(), stream.local_addr()) else {
        return Ok(false);
    };
    tokio::task::spawn_blocking(move || same_user(peer, local))
        .await
        .map_err(|_| Unchecked)?
}

/// Read the request line and decide on it alone: anything but this sign-in's callback or
/// a served `GET /start` is `Other` straight away, without waiting for the rest of the
/// head. The callback marks the connection busy, which keeps it from being evicted;
/// `/start` does not. Either has its head read in full before the answer, so closing
/// after it leaves nothing unread. `None` if the connection closed, sent too much, or
/// was evicted.
async fn read_request(
    stream: &mut TcpStream,
    expect: &Expect,
    progress: &AtomicU8,
) -> Option<Request> {
    let mut buf = Vec::with_capacity(1024);
    let line_end = read_until(stream, &mut buf, b"\r\n").await?;
    let line = std::str::from_utf8(&buf[..line_end]).ok();
    if expect.start.is_some() && line.is_some_and(is_start) {
        read_until(stream, &mut buf, b"\r\n\r\n").await?;
        return Some(Request::Start);
    }
    let outcome = line
        .and_then(callback_target)
        .and_then(|target| parse_callback(&target, &expect.state));
    let Some(outcome) = outcome else {
        return Some(Request::Other);
    };
    progress
        .compare_exchange(IDLE, BUSY, Ordering::SeqCst, Ordering::SeqCst)
        .ok()?;
    read_until(stream, &mut buf, b"\r\n\r\n").await?;
    Some(Request::Callback(outcome))
}

/// Read until `buf` holds `marker`, and return where it starts. `None` when the
/// connection closes or fails, or the head grows past `MAX_HEAD` first.
async fn read_until(stream: &mut TcpStream, buf: &mut Vec<u8>, marker: &[u8]) -> Option<usize> {
    let mut chunk = [0u8; 1024];
    loop {
        if let Some(at) = buf.windows(marker.len()).position(|w| w == marker) {
            return Some(at);
        }
        if buf.len() > MAX_HEAD {
            return None;
        }
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

/// Whether the request line is exactly `GET /start HTTP/1.x`: no query, no other path.
fn is_start(line: &str) -> bool {
    let mut parts = line.split(' ');
    matches!(
        (parts.next(), parts.next(), parts.next(), parts.next()),
        (Some("GET"), Some(START_PATH), Some(version), None) if version.starts_with("HTTP/1.")
    )
}

/// The request target when the request line is `GET /callback?...`, else `None`.
fn callback_target(line: &str) -> Option<String> {
    let mut parts = line.split(' ');
    let (method, target, version) = (parts.next()?, parts.next()?, parts.next()?);
    if method != "GET" || !version.starts_with("HTTP/1.") || parts.next().is_some() {
        return None;
    }
    let path = target.split('?').next()?;
    (path == CALLBACK_PATH).then(|| target.to_string())
}

/// The outcome of a callback carrying this sign-in's `state`; `None` for any request
/// that does not (wrong or missing state, repeated parameters, no code).
fn parse_callback(target: &str, expected_state: &str) -> Option<Result<Secret, CallbackError>> {
    let url = url::Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    let (mut code, mut state, mut error) = (None, None, None);
    for (key, value) in url.query_pairs() {
        // A repeated parameter is ambiguous; ignore the request rather than pick one.
        let slot = match key.as_ref() {
            "code" => &mut code,
            "state" => &mut state,
            "error" => &mut error,
            _ => continue,
        };
        if slot.replace(value.into_owned()).is_some() {
            return None;
        }
    }
    let state = state?;
    if !constant_time_eq(state.as_bytes(), expected_state.as_bytes()) {
        return None;
    }
    if let Some(error) = error {
        return Some(Err(if error == "access_denied" {
            CallbackError::Denied
        } else {
            CallbackError::Refused(error)
        }));
    }
    match code {
        Some(code) if !code.is_empty() && code.len() <= 512 => Some(Ok(Secret::new(code))),
        _ => None,
    }
}

/// Send the browser on to `target`. Nothing caches the redirect, and the next page is
/// not told where the browser came from.
async fn redirect(stream: &mut TcpStream, target: &str) {
    let response = format!(
        "HTTP/1.1 302 Found\r\nLocation: {target}\r\nContent-Length: 0\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n"
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

async fn respond(stream: &mut TcpStream, status: &str, locale: PageLocale, page: Page) {
    let (lang, message) = locale.page(page);
    let body = format!(
        "<!doctype html><html lang=\"{lang}\"><meta charset=\"utf-8\"><title>Dewee</title><p style=\"font-family:system-ui;margin:3em\">{message}</p></html>"
    );
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::net::SocketAddr;
    use std::sync::Mutex;
    use std::time::Instant;
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpSocket;

    /// Every connection is this account's.
    fn anyone() -> SameUser {
        Arc::new(|_, _| Ok(true))
    }

    async fn get(port: u16, target: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let request = format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut out = String::new();
        let _ = stream.read_to_string(&mut out).await;
        out
    }

    async fn run(requests: &[&str], timeout: Duration) -> Result<String, CallbackError> {
        let loopback = Loopback::bind(anyone()).await.unwrap();
        let port = loopback.port;
        assert_eq!(
            loopback.redirect_uri(),
            format!("http://127.0.0.1:{port}/callback")
        );
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let waiter =
            tokio::spawn(loopback.wait("expected-state", timeout, cancel_rx, PageLocale::En));
        for target in requests {
            get(port, target).await;
        }
        waiter.await.unwrap().map(|code| code.expose().to_string())
    }

    #[tokio::test]
    async fn returns_the_code_for_a_matching_state() {
        let code = run(
            &["/callback?code=dfc_abc&state=expected-state"],
            Duration::from_secs(5),
        )
        .await;
        assert_eq!(code.unwrap(), "dfc_abc");
    }

    #[tokio::test]
    async fn a_forged_or_misdirected_request_does_not_end_the_wait() {
        let loopback = Loopback::bind(anyone()).await.unwrap();
        let port = loopback.port;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(5),
            cancel_rx,
            PageLocale::En,
        ));
        for target in [
            "/callback?state=guess",
            "/callback?code=x&state=guess",
            "/callback?error=access_denied&state=guess",
            "/callback?code=x",
            "/callback?code=a&code=b&state=expected-state",
            "/",
            "/callback/extra?code=x&state=expected-state",
        ] {
            let answer = get(port, target).await;
            assert!(answer.starts_with("HTTP/1.1 400"), "{target}: {answer}");
        }
        let answer = get(port, "/callback?code=dfc_ok&state=expected-state").await;
        assert!(answer.starts_with("HTTP/1.1 200"));
        assert_eq!(waiter.await.unwrap().unwrap().expose(), "dfc_ok");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_idle_connection_does_not_hold_up_the_callback() {
        let loopback = Loopback::bind(anyone()).await.unwrap();
        let port = loopback.port;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(30),
            cancel_rx,
            PageLocale::En,
        ));
        // A browser's speculative preconnect: open, then say nothing.
        let _idle = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let started = Instant::now();
        get(port, "/callback?code=dfc_ok&state=expected-state").await;
        assert_eq!(waiter.await.unwrap().unwrap().expose(), "dfc_ok");
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "{:?}",
            started.elapsed()
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_full_set_of_idle_connections_does_not_keep_the_callback_out() {
        let loopback = Loopback::bind(anyone()).await.unwrap();
        let port = loopback.port;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(30),
            cancel_rx,
            PageLocale::En,
        ));
        let mut idle = Vec::new();
        for _ in 0..MAX_CONNECTIONS {
            idle.push(TcpStream::connect(("127.0.0.1", port)).await.unwrap());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        let started = Instant::now();
        let page = get(port, "/callback?code=dfc_ok&state=expected-state").await;
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert_eq!(waiter.await.unwrap().unwrap().expose(), "dfc_ok");
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "{:?}",
            started.elapsed()
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_connection_mid_callback_is_never_evicted() {
        let loopback = Loopback::bind(anyone()).await.unwrap();
        let port = loopback.port;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(30),
            cancel_rx,
            PageLocale::En,
        ));
        // The browser has sent its request line and part of its headers...
        let mut browser = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        browser
            .write_all(
                b"GET /callback?code=dfc_ok&state=expected-state HTTP/1.1\r\nHost: 127.0.0.1",
            )
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        // ...when a full set of idle connections arrives.
        let mut idle = Vec::new();
        for _ in 0..MAX_CONNECTIONS {
            idle.push(TcpStream::connect(("127.0.0.1", port)).await.unwrap());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        browser.write_all(b"\r\n\r\n").await.unwrap();
        let mut page = String::new();
        let _ = browser.read_to_string(&mut page).await;
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert_eq!(waiter.await.unwrap().unwrap().expose(), "dfc_ok");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn only_the_valid_callback_can_hold_a_slot() {
        let loopback = Loopback::bind(anyone()).await.unwrap();
        let port = loopback.port;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(30),
            cancel_rx,
            PageLocale::En,
        ));
        // Every slot taken by a request line that is not this sign-in's callback: bare
        // line breaks and callbacks with a wrong state, each holding its connection open.
        let mut flood = Vec::new();
        for i in 0..MAX_CONNECTIONS {
            let line: &[u8] = if i % 2 == 0 {
                b"\r\n"
            } else {
                b"GET /callback?code=dfc_forged&state=wrong-state HTTP/1.1\r\n"
            };
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            stream.write_all(line).await.unwrap();
            flood.push(stream);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;

        // The browser's one and only attempt gets through at once.
        let started = Instant::now();
        let page = get(port, "/callback?code=dfc_ok&state=expected-state").await;
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert_eq!(waiter.await.unwrap().unwrap().expose(), "dfc_ok");
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "{:?}",
            started.elapsed()
        );
        // Each of them was answered with a 400 and closed without waiting for more.
        for mut stream in flood {
            let mut answer = String::new();
            let _ = stream.read_to_string(&mut answer).await;
            assert!(answer.starts_with("HTTP/1.1 400"), "{answer}");
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_request_line_that_is_not_the_callback_is_refused_at_once() {
        let loopback = Loopback::bind(anyone()).await.unwrap();
        let port = loopback.port;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let _waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(30),
            cancel_rx,
            PageLocale::En,
        ));
        for line in [
            "\r\n",
            "GET /x HTTP/1.1\r\n",
            "GET /callback?code=x&state=wrong-state HTTP/1.1\r\n",
            "POST /callback?code=x&state=expected-state HTTP/1.1\r\n",
        ] {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            // The rest of the head never comes, and the answer does not wait for it.
            stream.write_all(line.as_bytes()).await.unwrap();
            let started = Instant::now();
            let mut answer = String::new();
            let _ = stream.read_to_string(&mut answer).await;
            assert!(answer.starts_with("HTTP/1.1 400"), "{line:?}: {answer}");
            assert!(started.elapsed() < READ_TIMEOUT, "{line:?}");
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_newcomer_is_closed_while_every_slot_holds_a_callback() {
        let loopback = Loopback::bind(anyone()).await.unwrap();
        let port = loopback.port;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(30),
            cancel_rx,
            PageLocale::En,
        ));
        // Every slot holds a callback with the exact state whose head is still arriving.
        let mut held = Vec::new();
        for i in 0..MAX_CONNECTIONS {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            let line = format!("GET /callback?code=dfc_{i}&state=expected-state HTTP/1.1\r\n");
            stream.write_all(line.as_bytes()).await.unwrap();
            held.push(stream);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;

        // The newcomer is closed straight away, without an answer.
        let mut newcomer = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let started = Instant::now();
        let mut answer = Vec::new();
        let _ = newcomer.read_to_end(&mut answer).await;
        assert!(answer.is_empty(), "{}", String::from_utf8_lossy(&answer));
        assert!(started.elapsed() < READ_TIMEOUT, "{:?}", started.elapsed());

        // None of the held connections was closed to make room for it.
        for (i, stream) in held.iter_mut().enumerate() {
            let mut byte = [0u8; 1];
            let read = tokio::time::timeout(Duration::from_millis(50), stream.read(&mut byte));
            assert!(read.await.is_err(), "held connection {i} was closed");
        }
        // And the oldest one still completes the sign-in.
        held[0].write_all(b"Host: 127.0.0.1\r\n\r\n").await.unwrap();
        let mut page = String::new();
        let _ = held[0].read_to_string(&mut page).await;
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert_eq!(waiter.await.unwrap().unwrap().expose(), "dfc_0");
    }

    /// A listener whose owner lookup calls every port in `foreign` another account's, and
    /// records what it was asked.
    async fn bind_with_others(
        foreign: &Arc<Mutex<HashSet<u16>>>,
        asked: &Arc<Mutex<Vec<(SocketAddr, SocketAddr)>>>,
    ) -> Loopback {
        let (others, record) = (foreign.clone(), asked.clone());
        Loopback::bind(Arc::new(move |peer: SocketAddr, local: SocketAddr| {
            record.lock().unwrap().push((peer, local));
            Ok(!others.lock().unwrap().contains(&peer.port()))
        }))
        .await
        .unwrap()
    }

    /// A connection from another account.
    async fn connect_as_other(port: u16, foreign: &Mutex<HashSet<u16>>) -> TcpStream {
        let socket = TcpSocket::new_v4().unwrap();
        socket.bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
        foreign
            .lock()
            .unwrap()
            .insert(socket.local_addr().unwrap().port());
        socket
            .connect(SocketAddr::from(([127, 0, 0, 1], port)))
            .await
            .unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_connection_from_another_account_gets_no_answer_even_with_the_exact_state() {
        let (foreign, asked) = Default::default();
        let loopback = bind_with_others(&foreign, &asked).await;
        let port = loopback.port;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(30),
            cancel_rx,
            PageLocale::En,
        ));
        let mut other = connect_as_other(port, &foreign).await;
        // The connection may already be closed when this is sent.
        let _ = other
            .write_all(b"GET /callback?code=dfc_other&state=expected-state HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await;
        let mut answer = Vec::new();
        let _ = other.read_to_end(&mut answer).await;
        assert!(answer.is_empty(), "{}", String::from_utf8_lossy(&answer));

        let page = get(port, "/callback?code=dfc_ok&state=expected-state").await;
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert_eq!(waiter.await.unwrap().unwrap().expose(), "dfc_ok");
        // The lookup was about each connecting end and this listener.
        let asked = asked.lock().unwrap();
        assert_eq!(asked.len(), 2);
        for (peer, local) in asked.iter() {
            assert_eq!(local.port(), port);
            assert_ne!(peer.port(), port);
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn connections_from_another_account_never_hold_a_slot() {
        let (foreign, asked) = Default::default();
        let loopback = bind_with_others(&foreign, &asked).await;
        let port = loopback.port;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(30),
            cancel_rx,
            PageLocale::En,
        ));
        // Every slot taken by another account's callback with the exact state, its head
        // still arriving.
        let mut others = Vec::new();
        for i in 0..MAX_CONNECTIONS {
            let mut stream = connect_as_other(port, &foreign).await;
            let line = format!("GET /callback?code=dfc_other{i}&state=expected-state HTTP/1.1\r\n");
            let _ = stream.write_all(line.as_bytes()).await;
            others.push(stream);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;

        // The browser's one and only attempt gets through at once.
        let started = Instant::now();
        let page = get(port, "/callback?code=dfc_ok&state=expected-state").await;
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert_eq!(waiter.await.unwrap().unwrap().expose(), "dfc_ok");
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "{:?}",
            started.elapsed()
        );
        for mut stream in others {
            let mut answer = Vec::new();
            let _ = stream.read_to_end(&mut answer).await;
            assert!(answer.is_empty(), "{}", String::from_utf8_lossy(&answer));
        }
    }

    #[tokio::test]
    async fn an_owner_lookup_that_fails_ends_the_wait_without_an_answer() {
        let loopback = Loopback::bind(Arc::new(|_, _| Err(Unchecked)))
            .await
            .unwrap();
        let port = loopback.port;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(30),
            cancel_rx,
            PageLocale::En,
        ));
        let page = get(port, "/callback?code=dfc_ok&state=expected-state").await;
        assert_eq!(page, "");
        assert_eq!(waiter.await.unwrap().err(), Some(CallbackError::Unchecked));
    }

    const AUTHORIZE: &str =
        "https://issuer.example/oauth/client/authorize?code_challenge=c&state=expected-state";

    /// Send `request` as is and read the whole answer.
    async fn send(port: u16, request: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut out = String::new();
        let _ = stream.read_to_string(&mut out).await;
        out
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_start_page_redirects_this_account_to_the_authorization_url_every_time() {
        let mut loopback = Loopback::bind(anyone()).await.unwrap();
        let port = loopback.port;
        assert_eq!(
            loopback.serve_start(AUTHORIZE),
            format!("http://127.0.0.1:{port}/start")
        );
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(30),
            cancel_rx,
            PageLocale::En,
        ));
        // A reload, Back or "open again" asks again, and gets the same answer.
        for _ in 0..3 {
            let answer = get(port, "/start").await;
            assert!(answer.starts_with("HTTP/1.1 302 Found\r\n"), "{answer}");
            assert!(
                answer.contains(&format!("\r\nLocation: {AUTHORIZE}\r\n")),
                "{answer}"
            );
            assert!(
                answer.contains("\r\nCache-Control: no-store\r\n"),
                "{answer}"
            );
            assert!(
                answer.contains("\r\nReferrer-Policy: no-referrer\r\n"),
                "{answer}"
            );
            assert!(!answer.contains("Set-Cookie"), "{answer}");
        }
        // Only the exact request line is the start page.
        for request in [
            "GET /start?x=1 HTTP/1.1\r\n\r\n",
            "GET /start/ HTTP/1.1\r\n\r\n",
            "POST /start HTTP/1.1\r\n\r\n",
        ] {
            let answer = send(port, request).await;
            assert!(answer.starts_with("HTTP/1.1 400"), "{request:?}: {answer}");
        }
        // None of it ended the wait; the callback does.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!waiter.is_finished());
        let page = get(port, "/callback?code=dfc_ok&state=expected-state").await;
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert_eq!(waiter.await.unwrap().unwrap().expose(), "dfc_ok");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn another_account_gets_no_answer_from_the_start_page() {
        let (foreign, asked) = Default::default();
        let mut loopback = bind_with_others(&foreign, &asked).await;
        loopback.serve_start(AUTHORIZE);
        let port = loopback.port;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(30),
            cancel_rx,
            PageLocale::En,
        ));
        let mut other = connect_as_other(port, &foreign).await;
        // The connection may already be closed when this is sent.
        let _ = other
            .write_all(b"GET /start HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await;
        let mut answer = Vec::new();
        let _ = other.read_to_end(&mut answer).await;
        assert!(answer.is_empty(), "{}", String::from_utf8_lossy(&answer));

        // This account still gets the redirect, and the sign-in goes on.
        assert!(get(port, "/start").await.starts_with("HTTP/1.1 302"));
        let page = get(port, "/callback?code=dfc_ok&state=expected-state").await;
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert_eq!(waiter.await.unwrap().unwrap().expose(), "dfc_ok");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_start_page_never_holds_a_slot() {
        let mut loopback = Loopback::bind(anyone()).await.unwrap();
        loopback.serve_start(AUTHORIZE);
        let port = loopback.port;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(30),
            cancel_rx,
            PageLocale::En,
        ));
        assert!(get(port, "/start").await.starts_with("HTTP/1.1 302"));
        // Every slot taken by a start request whose head is still arriving.
        let mut starts = Vec::new();
        for _ in 0..MAX_CONNECTIONS {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            stream.write_all(b"GET /start HTTP/1.1\r\n").await.unwrap();
            starts.push(stream);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;

        // The browser's one and only callback gets through at once.
        let started = Instant::now();
        let page = get(port, "/callback?code=dfc_ok&state=expected-state").await;
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert_eq!(waiter.await.unwrap().unwrap().expose(), "dfc_ok");
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "{:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn the_start_page_is_not_served_unless_asked() {
        let loopback = Loopback::bind(anyone()).await.unwrap();
        let port = loopback.port;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let _waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(30),
            cancel_rx,
            PageLocale::En,
        ));
        assert!(get(port, "/start").await.starts_with("HTTP/1.1 400"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_idle_connection_does_not_delay_a_cancel() {
        let loopback = Loopback::bind(anyone()).await.unwrap();
        let port = loopback.port;
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let waiter =
            tokio::spawn(loopback.wait("s", Duration::from_secs(30), cancel_rx, PageLocale::En));
        let _idle = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        let started = Instant::now();
        cancel_tx.send(()).unwrap();
        assert!(matches!(
            waiter.await.unwrap(),
            Err(CallbackError::Cancelled)
        ));
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[tokio::test]
    async fn reports_a_declined_consent() {
        let outcome = run(
            &["/callback?error=access_denied&state=expected-state"],
            Duration::from_secs(5),
        )
        .await;
        assert_eq!(outcome.unwrap_err(), CallbackError::Denied);
    }

    #[tokio::test]
    async fn shows_the_result_in_the_app_language() {
        let loopback = Loopback::bind(anyone()).await.unwrap();
        let port = loopback.port;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(5),
            cancel_rx,
            PageLocale::parse(Some("vi")),
        ));
        let page = get(port, "/callback?code=dfc_ok&state=expected-state").await;
        assert!(page.contains("lang=\"vi\"") && page.contains("Đã đăng nhập"));
        waiter.await.unwrap().unwrap();
        assert_eq!(PageLocale::parse(Some("en-US")), PageLocale::En);
        assert_eq!(PageLocale::parse(None), PageLocale::En);
    }

    #[tokio::test]
    async fn times_out_and_closes_the_port() {
        let loopback = Loopback::bind(anyone()).await.unwrap();
        let port = loopback.port;
        let (_tx, rx) = oneshot::channel();
        let outcome = loopback
            .wait("s", Duration::from_millis(50), rx, PageLocale::En)
            .await;
        assert!(matches!(outcome, Err(CallbackError::Expired)));
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    }

    #[tokio::test]
    async fn stops_when_cancelled() {
        let loopback = Loopback::bind(anyone()).await.unwrap();
        let (tx, rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait("s", Duration::from_secs(5), rx, PageLocale::En));
        tx.send(()).unwrap();
        assert!(matches!(
            waiter.await.unwrap(),
            Err(CallbackError::Cancelled)
        ));
    }
}

#[cfg(all(test, target_os = "linux"))]
mod qa_linux_probe {
    use super::*;
    use crate::auth::peer;
    use std::collections::BTreeMap;
    use std::time::Instant;
    use tokio::io::AsyncReadExt;

    fn dir() -> String {
        std::env::var("QA_DIR").unwrap()
    }

    fn check() -> SameUser {
        if std::env::var("QA_MODE").as_deref() == Ok("control") {
            Arc::new(|_, _| Ok(true))
        } else {
            peer::for_this_platform()
        }
    }

    fn put(name: &str, text: &str) {
        let tmp = format!("{}/{name}.tmp", dir());
        std::fs::write(&tmp, text).unwrap();
        std::fs::rename(&tmp, format!("{}/{name}", dir())).unwrap();
    }

    /// One sign-in wait, opened through the real opener with the start address.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore]
    async fn qa_linux_listener() {
        let state = std::fs::read_to_string(format!("{}/state", dir())).unwrap();
        let state = state.trim().to_string();
        let authorize = format!(
            "https://issuer.example/oauth/client/authorize?code_challenge=qa&state={state}"
        );
        let check = check();
        peer::probe(&check).expect("probe");
        let mut loopback = Loopback::bind(check).await.unwrap();
        let start = loopback.serve_start(&authorize);
        put("start-url", &start);
        put("port", &loopback.port.to_string());
        let opened = tauri_plugin_opener::open_url(&start, None::<&str>);
        put("opener", &format!("{opened:?}"));
        let (_cancel, rx) = oneshot::channel();
        let outcome = loopback
            .wait(&state, Duration::from_secs(150), rx, PageLocale::En)
            .await;
        put(
            "outcome",
            &match outcome {
                Ok(code) => format!("ok:{}", code.expose()),
                Err(e) => format!("err:{e:?}"),
            },
        );
    }

    /// The browser's one callback while the flood runs, many times over.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore]
    async fn qa_linux_flood() {
        let check = check();
        // How long one real lookup takes now.
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let local = listener.local_addr().unwrap();
        let _client = std::net::TcpStream::connect(local).unwrap();
        let (_accepted, me) = listener.accept().unwrap();
        let started = Instant::now();
        for _ in 0..10 {
            assert_eq!(check(me, local), Ok(true));
        }
        let lookup = started.elapsed() / 10;
        let trials = 20;
        let mut kinds: BTreeMap<&str, u32> = BTreeMap::new();
        let mut worst = Duration::ZERO;
        for _ in 0..trials {
            let start = std::env::var("QA_TARGET").as_deref() == Ok("start");
            let mut loopback = Loopback::bind(check.clone()).await.unwrap();
            if start {
                loopback.serve_start("https://issuer.example/oauth/client/authorize?state=dummy-state");
            }
            let port = loopback.port;
            put("port", &port.to_string());
            let (_cancel, rx) = oneshot::channel();
            let waiter = tokio::spawn(loopback.wait(
                "dummy-state",
                Duration::from_secs(10),
                rx,
                PageLocale::En,
            ));
            tokio::time::sleep(Duration::from_millis(400)).await;
            let began = Instant::now();
            let kind = match TcpStream::connect(("127.0.0.1", port)).await {
                Err(_) => "refused",
                Ok(mut stream) => {
                    let _ = stream
                        .write_all(if start { b"GET /start HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".as_slice() } else { b"GET /callback?code=dfc_ok&state=dummy-state HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".as_slice() })
                        .await;
                    let mut out = Vec::new();
                    let _ = tokio::time::timeout(Duration::from_secs(5), stream.read_to_end(&mut out)).await;
                    if out.starts_with(b"HTTP/1.1 200") || out.starts_with(b"HTTP/1.1 302") {
                        "ok"
                    } else if out.is_empty() {
                        "empty"
                    } else {
                        "other"
                    }
                }
            };
            worst = worst.max(began.elapsed());
            *kinds.entry(kind).or_default() += 1;
            waiter.abort();
        }
        put(
            "flood-result",
            &format!("lookup {lookup:?}; first attempt {kinds:?} of {trials}; worst {worst:?}"),
        );
    }
}
