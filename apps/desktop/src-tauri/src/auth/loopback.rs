//! RFC 8252 loopback redirect: a listener on `127.0.0.1` with an ephemeral port, bound
//! before the browser opens. Each connection is served on its own task with a short
//! read deadline, so an idle or speculative connection never holds up the next one.
//! Only `GET /callback` with the exact `state` ends the wait; any other request gets a
//! 400 and the listener keeps waiting until that callback, the timeout or a cancel.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio::task::{AbortHandle, JoinSet};

use super::secret::{constant_time_eq, Secret};

const CALLBACK_PATH: &str = "/callback";
/// A browser's request head is far smaller; anything bigger is not our callback.
const MAX_HEAD: usize = 8 * 1024;
/// A connection that has not sent its request head by then is closed.
const READ_TIMEOUT: Duration = Duration::from_secs(2);
/// Connections served at once. A new connection beyond this closes the oldest idle one
/// (no complete request line yet), so a flood of idle connections cannot keep the
/// browser's callback out. A connection that sent its request line is never closed for
/// a newcomer; when all of them have, the newcomer is closed instead, for at most the
/// read deadline.
const MAX_CONNECTIONS: usize = 16;

/// A connection's progress, shared by its task and the eviction in `wait`.
const IDLE: u8 = 0;
/// It sent a complete request line: its answer is moments away.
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
}

impl Loopback {
    pub async fn bind() -> std::io::Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        Ok(Self { listener, port })
    }

    /// The exact redirect URI the issuer must match: `http://127.0.0.1:<port>/callback`.
    pub fn redirect_uri(&self) -> String {
        format!("http://127.0.0.1:{}{CALLBACK_PATH}", self.port)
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
        let state: Arc<str> = Arc::from(state);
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
                        // Claim the oldest idle connection; one that reads its request
                        // line at the same moment wins that race and is kept.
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
                    let (state, outcome_tx) = (state.clone(), outcome_tx.clone());
                    let progress = Arc::new(AtomicU8::new(IDLE));
                    let shared = progress.clone();
                    let task = connections.spawn(async move {
                        if let Some(outcome) = handle(stream, &state, locale, &shared).await {
                            let _ = outcome_tx.send(outcome).await;
                        }
                    });
                    open.push_back(Connection { task, progress });
                }
            }
        }
    }
}

/// `None` when the request was not the callback for this sign-in, so the wait goes on.
async fn handle(
    mut stream: TcpStream,
    state: &str,
    locale: PageLocale,
    progress: &AtomicU8,
) -> Option<Result<Secret, CallbackError>> {
    let head = match tokio::time::timeout(READ_TIMEOUT, read_head(&mut stream, progress)).await {
        Ok(Some(head)) => head,
        _ => return None,
    };
    let outcome = callback_target(&head).and_then(|target| parse_callback(&target, state));
    let Some(outcome) = outcome else {
        respond(&mut stream, "400 Bad Request", locale, Page::NotThisRequest).await;
        return None;
    };
    let page = match &outcome {
        Ok(_) => Page::SignedIn,
        Err(CallbackError::Denied) => Page::Declined,
        Err(_) => Page::Unfinished,
    };
    respond(&mut stream, "200 OK", locale, page).await;
    Some(outcome)
}

/// Read the request head. Once the request line is complete the connection is marked
/// busy, which keeps it from being evicted; `None` if it was evicted first.
async fn read_head(stream: &mut TcpStream, progress: &AtomicU8) -> Option<String> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(2).any(|w| w == b"\r\n")
            && progress.load(Ordering::SeqCst) != BUSY
            && progress
                .compare_exchange(IDLE, BUSY, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
        {
            return None;
        }
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            return String::from_utf8(buf).ok();
        }
        if buf.len() > MAX_HEAD {
            return None;
        }
    }
}

/// The request target when the request is `GET /callback?...`, else `None`.
fn callback_target(head: &str) -> Option<String> {
    let line = head.lines().next()?;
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
    use std::time::Instant;
    use tokio::io::AsyncReadExt;

    async fn get(port: u16, target: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let request = format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut out = String::new();
        let _ = stream.read_to_string(&mut out).await;
        out
    }

    async fn run(requests: &[&str], timeout: Duration) -> Result<String, CallbackError> {
        let loopback = Loopback::bind().await.unwrap();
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
        let loopback = Loopback::bind().await.unwrap();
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
        let loopback = Loopback::bind().await.unwrap();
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
        let loopback = Loopback::bind().await.unwrap();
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
        let loopback = Loopback::bind().await.unwrap();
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
    async fn a_newcomer_is_closed_while_every_connection_is_mid_request() {
        let loopback = Loopback::bind().await.unwrap();
        let port = loopback.port;
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait(
            "expected-state",
            Duration::from_secs(30),
            cancel_rx,
            PageLocale::En,
        ));
        let mut stalled = Vec::new();
        for _ in 0..MAX_CONNECTIONS {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            stream.write_all(b"GET /x HTTP/1.1\r\n").await.unwrap();
            stalled.push(stream);
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        let mut newcomer = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let request = "GET /callback?code=dfc_ok&state=expected-state HTTP/1.1\r\n\r\n";
        let _ = newcomer.write_all(request.as_bytes()).await;
        let mut page = String::new();
        let _ = newcomer.read_to_string(&mut page).await;
        assert!(page.is_empty(), "{page}");
        assert!(!waiter.is_finished());
        // The stalled ones hit the read deadline, and the callback gets through again.
        tokio::time::sleep(READ_TIMEOUT + Duration::from_millis(300)).await;
        let page = get(port, "/callback?code=dfc_ok&state=expected-state").await;
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert_eq!(waiter.await.unwrap().unwrap().expose(), "dfc_ok");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_idle_connection_does_not_delay_a_cancel() {
        let loopback = Loopback::bind().await.unwrap();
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
        let loopback = Loopback::bind().await.unwrap();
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
        let loopback = Loopback::bind().await.unwrap();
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
        let loopback = Loopback::bind().await.unwrap();
        let (tx, rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait("s", Duration::from_secs(5), rx, PageLocale::En));
        tx.send(()).unwrap();
        assert!(matches!(
            waiter.await.unwrap(),
            Err(CallbackError::Cancelled)
        ));
    }
}
