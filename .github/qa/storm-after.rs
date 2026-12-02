
#[cfg(test)]
mod qa_storm {
    use super::table;
    use std::net::{Ipv4Addr, SocketAddrV4};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    fn addr(port: u16) -> SocketAddrV4 {
        SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)
    }

    /// 16 checks back to back for 10 s, each table read taking 50 ms: how long one check
    /// waits, and how many reads start while it does.
    #[test]
    #[ignore]
    fn qa_storm() {
        let mut text = String::from("header\n");
        for port in 40000..40016 {
            text += &format!(
                "   0: {} {} 01 00000000:00000000 00:00000000 00000000  1000        0 1 1\n",
                table::v4(addr(port)),
                table::v4(addr(5555))
            );
        }
        let begun = Arc::new(AtomicUsize::new(0));
        let count = begun.clone();
        let shared = Arc::new(table::Shared::new(move || {
            count.fetch_add(1, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(50));
            Ok(std::io::Cursor::new(text.clone()))
        }));
        let until = Instant::now() + Duration::from_secs(10);
        let threads: Vec<_> = (0..16u16)
            .map(|i| {
                let (shared, begun) = (shared.clone(), begun.clone());
                std::thread::spawn(move || {
                    let (mut calls, mut slowest, mut most) = (0u32, Duration::ZERO, 0usize);
                    while Instant::now() < until {
                        let (before, started) = (begun.load(Ordering::SeqCst), Instant::now());
                        let owner = shared
                            .owner(table::v4(addr(40000 + i)), table::v4(addr(5555)))
                            .unwrap();
                        assert_eq!(owner, Some(1000));
                        slowest = slowest.max(started.elapsed());
                        most = most.max(begun.load(Ordering::SeqCst) - before);
                        calls += 1;
                    }
                    (calls, slowest, most)
                })
            })
            .collect();
        let (mut calls, mut slowest, mut most) = (0, Duration::ZERO, 0);
        for thread in threads {
            let (c, s, m) = thread.join().unwrap();
            calls += c;
            slowest = slowest.max(s);
            most = most.max(m);
        }
        println!(
            "storm: {calls} checks, {} reads; slowest check {slowest:?}; most reads started during one check {most}",
            begun.load(Ordering::SeqCst)
        );
    }
}
