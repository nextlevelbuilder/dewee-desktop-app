
#[cfg(all(test, target_os = "linux"))]
mod qa_base_probe {
    use super::*;
    use std::collections::BTreeMap;
    use std::time::Instant;
    use tokio::io::AsyncReadExt;

    /// The same measurement against the listener before the account check.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore]
    async fn qa_base_flood() {
        let dir = std::env::var("QA_DIR").unwrap();
        let put = |name: &str, text: &str| {
            let tmp = format!("{dir}/{name}.tmp");
            std::fs::write(&tmp, text).unwrap();
            std::fs::rename(&tmp, format!("{dir}/{name}")).unwrap();
        };
        let trials = 20;
        let mut kinds: BTreeMap<&str, u32> = BTreeMap::new();
        let mut worst = Duration::ZERO;
        for _ in 0..trials {
            let loopback = Loopback::bind().await.unwrap();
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
                        .write_all(b"GET /callback?code=dfc_ok&state=dummy-state HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
                        .await;
                    let mut out = Vec::new();
                    let _ = tokio::time::timeout(Duration::from_secs(5), stream.read_to_end(&mut out)).await;
                    if out.starts_with(b"HTTP/1.1 200") {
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
            &format!("first attempt {kinds:?} of {trials}; worst {worst:?}"),
        );
    }
}
