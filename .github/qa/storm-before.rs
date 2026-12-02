
#[cfg(test)]
mod qa_storm {
    use super::table;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    /// 16 checks back to back for 10 s, each table read taking 50 ms: how long one check
    /// waits, and how many reads start while it does.
    #[test]
    #[ignore]
    fn qa_storm() {
        let begun = Arc::new(AtomicUsize::new(0));
        let count = begun.clone();
        let shared = Arc::new(table::Shared::new(move || {
            count.fetch_add(1, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(50));
            Ok("header\n".to_string())
        }));
        let until = Instant::now() + Duration::from_secs(10);
        let threads: Vec<_> = (0..16)
            .map(|_| {
                let (shared, begun) = (shared.clone(), begun.clone());
                std::thread::spawn(move || {
                    let (mut calls, mut slowest, mut most) = (0u32, Duration::ZERO, 0usize);
                    while Instant::now() < until {
                        let (before, started) = (begun.load(Ordering::SeqCst), Instant::now());
                        shared.fresh().unwrap();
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
