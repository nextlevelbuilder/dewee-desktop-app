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
        match std::env::var("QA_MODE").as_deref() {
            Ok("control") => Arc::new(|_, _| Ok(true)),
            Ok("proc") => peer::for_this_platform()[1]().expect("proc lookup"),
            _ => peer::choose(&peer::for_this_platform()).expect("a lookup"),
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

    /// The browser's one callback while the flood runs, many times over. QA_FAMILY=6 makes
    /// the browser connect from an AF_INET6 socket to ::ffff:127.0.0.1 (dual-stack).
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore]
    async fn qa_linux_flood() {
        let dual = std::env::var("QA_FAMILY").as_deref() == Ok("6");
        // The browser connection's own check, timed apart from its wait in the queue.
        let inner = check();
        let target = Arc::new(std::sync::atomic::AtomicU16::new(0));
        let checked = Arc::new(std::sync::Mutex::new(None::<Duration>));
        let (t, c) = (target.clone(), checked.clone());
        let check: SameUser = Arc::new(move |peer, local| {
            let began = Instant::now();
            let answer = inner(peer, local);
            if peer.port() == t.load(std::sync::atomic::Ordering::SeqCst) {
                *c.lock().unwrap() = Some(began.elapsed());
            }
            answer
        });
        let mut unfinished = 0u32;
        let mut checks: Vec<u128> = Vec::new();
        let mut ends: Vec<u128> = Vec::new();
        let mut families: BTreeMap<&str, u32> = BTreeMap::new();
        // How long one real lookup takes now, from the browser's family.
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let local = listener.local_addr().unwrap();
        let _client = if dual {
            std::net::TcpStream::connect(SocketAddr::from((
                std::net::Ipv4Addr::LOCALHOST.to_ipv6_mapped(),
                local.port(),
            )))
            .unwrap()
        } else {
            std::net::TcpStream::connect(local).unwrap()
        };
        let (_accepted, me) = listener.accept().unwrap();
        let started = Instant::now();
        for _ in 0..10 {
            assert_eq!(check(me, local), Ok(true));
        }
        let lookup = started.elapsed() / 10;
        let trials: u32 = std::env::var("QA_TRIALS")
            .ok()
            .and_then(|t| t.parse().ok())
            .unwrap_or(20);
        let mut kinds: BTreeMap<&str, u32> = BTreeMap::new();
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
                Duration::from_secs(60),
                rx,
                PageLocale::En,
            ));
            tokio::time::sleep(Duration::from_millis(400)).await;
            let began = Instant::now();
            let to: SocketAddr = if dual {
                SocketAddr::from((std::net::Ipv4Addr::LOCALHOST.to_ipv6_mapped(), port))
            } else {
                SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, port))
            };
            *checked.lock().unwrap() = None;
            let kind = match TcpStream::connect(to).await {
                Err(_) => "refused",
                Ok(mut stream) => {
                    let mine = stream.local_addr().unwrap();
                    *families
                        .entry(if mine.ip().is_ipv6() { "v6-socket" } else { "v4-socket" })
                        .or_default() += 1;
                    target.store(mine.port(), std::sync::atomic::Ordering::SeqCst);
                    let _ = stream
                        .write_all(if start { format!("GET /start HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").into_bytes().leak() } else { b"GET /callback?code=dfc_ok&state=dummy-state HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".as_slice() })
                        .await;
                    let mut out = Vec::new();
                    let _ = tokio::time::timeout(Duration::from_secs(40), stream.read_to_end(&mut out)).await;
                    let answered = out.starts_with(b"HTTP/1.1 200") || out.starts_with(b"HTTP/1.1 302");
                    if answered {
                        "ok"
                    } else if out.is_empty() {
                        "empty"
                    } else {
                        "other"
                    }
                }
            };
            ends.push(began.elapsed().as_millis());
            match checked.lock().unwrap().take() {
                Some(took) => checks.push(took.as_millis()),
                None => unfinished += 1,
            }
            *kinds.entry(kind).or_default() += 1;
            waiter.abort();
        }
        let mut sorted = checks.clone();
        sorted.sort_unstable();
        put(
            "flood-result",
            &format!(
                "lookup {lookup:?}; outcomes {kinds:?} of {trials}; browser sockets {families:?}; browser check ms (sorted) {sorted:?}, unfinished {unfinished}; end-to-end ms {ends:?}"
            ),
        );
    }
}
