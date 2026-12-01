//! RFC 8252 loopback redirect: a one-shot listener on `127.0.0.1` with an ephemeral
//! port, bound before the browser opens. It answers exactly one `GET /callback`,
//! checks `state`, then closes. Anything else on the port gets a 404 and is ignored.

use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

use super::secret::{constant_time_eq, Secret};

const CALLBACK_PATH: &str = "/callback";
/// A browser's request head is far smaller; anything bigger is not our callback.
const MAX_HEAD: usize = 8 * 1024;
/// A connection that sends nothing in this time is dropped so it cannot hold the listener.
const READ_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, PartialEq, Eq)]
pub enum CallbackError {
    /// The person declined in the browser (`error=access_denied`).
    Denied,
    /// The server redirected with another OAuth error.
    Refused(String),
    /// The callback's `state` did not match, or `code` was missing.
    Invalid,
    Expired,
    Cancelled,
    Io,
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

    /// Wait for the one callback, until `timeout` or `cancel`. Consumes the listener,
    /// so the port closes whatever the outcome.
    pub async fn wait(
        self,
        state: &str,
        timeout: Duration,
        mut cancel: oneshot::Receiver<()>,
    ) -> Result<Secret, CallbackError> {
        let deadline = tokio::time::sleep(timeout);
        tokio::pin!(deadline);
        loop {
            let (stream, _) = tokio::select! {
                _ = &mut deadline => return Err(CallbackError::Expired),
                _ = &mut cancel => return Err(CallbackError::Cancelled),
                accepted = self.listener.accept() => accepted.map_err(|_| CallbackError::Io)?,
            };
            if let Some(outcome) = handle(stream, state).await {
                return outcome;
            }
        }
    }
}

/// `None` when the request was not the callback, so the listener keeps waiting.
async fn handle(mut stream: TcpStream, state: &str) -> Option<Result<Secret, CallbackError>> {
    let head = match tokio::time::timeout(READ_TIMEOUT, read_head(&mut stream)).await {
        Ok(Some(head)) => head,
        _ => return None,
    };
    let Some(target) = callback_target(&head) else {
        respond(&mut stream, "404 Not Found", "Not found.").await;
        return None;
    };
    let outcome = parse_callback(&target, state);
    let page = match &outcome {
        Ok(_) => "Signed in. You can close this tab and return to Dewee.",
        Err(CallbackError::Denied) => "Sign-in was cancelled. You can close this tab.",
        Err(_) => "Sign-in didn't finish. Return to Dewee and try again.",
    };
    respond(&mut stream, "200 OK", page).await;
    Some(outcome)
}

async fn read_head(stream: &mut TcpStream) -> Option<String> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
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

fn parse_callback(target: &str, expected_state: &str) -> Result<Secret, CallbackError> {
    let url = url::Url::parse(&format!("http://127.0.0.1{target}"))
        .map_err(|_| CallbackError::Invalid)?;
    let (mut code, mut state, mut error) = (None, None, None);
    for (key, value) in url.query_pairs() {
        // A repeated parameter is ambiguous; refuse rather than pick one.
        let slot = match key.as_ref() {
            "code" => &mut code,
            "state" => &mut state,
            "error" => &mut error,
            _ => continue,
        };
        if slot.replace(value.into_owned()).is_some() {
            return Err(CallbackError::Invalid);
        }
    }
    let state_ok = state
        .as_deref()
        .is_some_and(|s| constant_time_eq(s.as_bytes(), expected_state.as_bytes()));
    if let Some(error) = error {
        // The issuer adds `state` to error redirects when it was valid; without a
        // matching state the error did not come from our sign-in.
        if !state_ok {
            return Err(CallbackError::Invalid);
        }
        return Err(if error == "access_denied" {
            CallbackError::Denied
        } else {
            CallbackError::Refused(error)
        });
    }
    match (state_ok, code) {
        (true, Some(code)) if !code.is_empty() && code.len() <= 512 => Ok(Secret::new(code)),
        _ => Err(CallbackError::Invalid),
    }
}

async fn respond(stream: &mut TcpStream, status: &str, message: &str) {
    let body = format!(
        "<!doctype html><meta charset=\"utf-8\"><title>Dewee</title><p style=\"font-family:system-ui;margin:3em\">{message}</p>"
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
        let waiter = tokio::spawn(loopback.wait("expected-state", timeout, cancel_rx));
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
    async fn refuses_a_state_mismatch() {
        let outcome = run(
            &["/callback?code=dfc_abc&state=other"],
            Duration::from_secs(5),
        )
        .await;
        assert_eq!(outcome.unwrap_err(), CallbackError::Invalid);
    }

    #[tokio::test]
    async fn ignores_other_paths_and_keeps_waiting() {
        let outcome = run(
            &[
                "/",
                "/callback/extra?code=x&state=expected-state",
                "/favicon.ico",
                "/callback?code=dfc_ok&state=expected-state",
            ],
            Duration::from_secs(5),
        )
        .await;
        assert_eq!(outcome.unwrap(), "dfc_ok");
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
    async fn refuses_repeated_parameters() {
        let outcome = run(
            &["/callback?code=a&code=b&state=expected-state"],
            Duration::from_secs(5),
        )
        .await;
        assert_eq!(outcome.unwrap_err(), CallbackError::Invalid);
    }

    #[tokio::test]
    async fn times_out_and_closes_the_port() {
        let loopback = Loopback::bind().await.unwrap();
        let port = loopback.port;
        let (_tx, rx) = oneshot::channel();
        let outcome = loopback.wait("s", Duration::from_millis(50), rx).await;
        assert!(matches!(outcome, Err(CallbackError::Expired)));
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    }

    #[tokio::test]
    async fn stops_when_cancelled() {
        let loopback = Loopback::bind().await.unwrap();
        let (tx, rx) = oneshot::channel();
        let waiter = tokio::spawn(loopback.wait("s", Duration::from_secs(5), rx));
        tx.send(()).unwrap();
        assert!(matches!(
            waiter.await.unwrap(),
            Err(CallbackError::Cancelled)
        ));
    }
}
