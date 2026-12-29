//! A small HTTPS server for tests: it presents a chosen certificate chain, records each
//! request it receives and how each TLS session began, and answers the client API paths
//! the pin tests use. Its key is made while the tests run.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::{HandshakeKind, ServerConfig, ServerConnection, StreamOwned};

#[derive(Default)]
pub struct Seen {
    /// Request lines, such as `GET /api/client/v1/me HTTP/1.1`.
    pub requests: Vec<String>,
    /// How each completed TLS session began.
    pub handshakes: Vec<HandshakeKind>,
}

pub struct TlsServer {
    pub port: u16,
    pub seen: Arc<Mutex<Seen>>,
}

impl TlsServer {
    /// Serve `chain` (leaf first) with `key` on a loopback port.
    pub fn start(chain: Vec<CertificateDer<'static>>, key: PrivateKeyDer<'static>) -> Self {
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let mut config = ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(chain, key)
            .unwrap();
        config.alpn_protocols = vec![b"http/1.1".to_vec()];
        let config = Arc::new(config);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Seen::default()));
        let record = seen.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { return };
                let (config, record) = (config.clone(), record.clone());
                thread::spawn(move || serve(stream, config, record));
            }
        });
        Self { port, seen }
    }

    /// The origin, as a pinned issuer names it.
    pub fn origin(&self) -> String {
        format!("https://localhost:{}", self.port)
    }

    pub fn requests(&self) -> Vec<String> {
        self.seen.lock().unwrap().requests.clone()
    }

    pub fn handshakes(&self) -> Vec<HandshakeKind> {
        self.seen.lock().unwrap().handshakes.clone()
    }
}

fn serve(stream: std::net::TcpStream, config: Arc<ServerConfig>, seen: Arc<Mutex<Seen>>) {
    let Ok(conn) = ServerConnection::new(config) else {
        return;
    };
    let tls = StreamOwned::new(conn, stream);
    let mut reader = BufReader::new(tls);
    let mut first = true;
    loop {
        let mut line = String::new();
        // A refused handshake ends here, before any request line is read.
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        let request = line.trim_end().to_string();
        let mut length = 0usize;
        loop {
            let mut header = String::new();
            if reader.read_line(&mut header).unwrap_or(0) == 0 {
                return;
            }
            let header = header.trim_end();
            if header.is_empty() {
                break;
            }
            if let Some((name, value)) = header.split_once(':') {
                if name.eq_ignore_ascii_case("content-length") {
                    length = value.trim().parse().unwrap_or(0);
                }
            }
        }
        let mut body = vec![0; length];
        if reader.read_exact(&mut body).is_err() {
            return;
        }
        {
            let mut seen = seen.lock().unwrap();
            if first {
                if let Some(kind) = reader.get_ref().conn.handshake_kind() {
                    seen.handshakes.push(kind);
                }
                first = false;
            }
            seen.requests.push(request.clone());
        }
        if request.starts_with("POST /api/client/v1/open/stream ") {
            // One event, then silence: the answer never ends.
            let out = reader.get_mut();
            let _ = out.write_all(
                b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n12\r\nevent: a\ndata: 1\n\n\r\n",
            );
            let _ = out.flush();
            let mut rest = [0; 1];
            let _ = reader.read(&mut rest);
            return;
        }
        let answer = answer(&request);
        let out = reader.get_mut();
        if out.write_all(answer.as_bytes()).is_err() || out.flush().is_err() {
            return;
        }
    }
}

fn answer(request: &str) -> String {
    let (status, kind, body) = if request.starts_with("GET /api/client/v1/me ") {
        (
            "401 Unauthorized",
            "application/json",
            r#"{"error":{"code":"unauthenticated","message":"sign in"}}"#,
        )
    } else if request.starts_with("POST /api/client/v1/chat/stream ") {
        (
            "200 OK",
            "text/event-stream",
            "event: done\ndata: {\"ok\":true}\n\n",
        )
    } else {
        ("200 OK", "application/json", r#"{"ok":true}"#)
    };
    format!(
        "HTTP/1.1 {status}\r\ncontent-type: {kind}\r\ncontent-length: {}\r\n\r\n{body}",
        body.len()
    )
}
