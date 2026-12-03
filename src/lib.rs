//! Shared helpers for the Computer Use P0 spike: a wall clock that is comparable
//! across processes, JSON-line output, and summary statistics.
//!
//! The spike measures; it is not product code and never merges into the app.

use std::io::Write;

/// Microseconds since the Windows epoch from `GetSystemTimePreciseAsFileTime`.
/// Unlike `Instant`, this clock is shared by every process on the machine, so a
/// driver timestamp and a harness timestamp can be compared directly.
#[cfg(windows)]
pub fn now_us() -> u64 {
    // SAFETY: the call has no preconditions and only returns a FILETIME.
    let ft = unsafe { windows::Win32::System::SystemInformation::GetSystemTimePreciseAsFileTime() };
    (((ft.dwHighDateTime as u64) << 32) | ft.dwLowDateTime as u64) / 10
}

/// The same clock on macOS and Linux: microseconds since 1601-01-01, so POSIX
/// timestamps read like the Windows ones (see posix/common.py).
#[cfg(not(windows))]
pub fn now_us() -> u64 {
    const EPOCH_DIFF_US: u64 = 11_644_473_600_000_000;
    let d = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    d.as_micros() as u64 + EPOCH_DIFF_US
}

/// Writes one JSON object per line to stdout and flushes, so the reader on the
/// other end of the pipe sees each event immediately.
pub fn emit(v: &serde_json::Value) {
    let mut out = std::io::stdout().lock();
    // A closed pipe means the supervisor is gone; the process's own watchdog
    // handles that, so a failed write is deliberately not fatal here.
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

/// Nearest-rank percentile of an unsorted sample, in the sample's unit.
pub fn percentile(samples: &[f64], p: f64) -> Option<f64> {
    if samples.is_empty() {
        return None;
    }
    let mut s = samples.to_vec();
    s.sort_by(|a, b| a.total_cmp(b));
    let rank = ((p / 100.0) * s.len() as f64).ceil().max(1.0) as usize;
    Some(s[rank.min(s.len()) - 1])
}

/// Wilson score interval (95%) for `ok` successes out of `n` trials.
pub fn wilson95(ok: usize, n: usize) -> (f64, f64) {
    if n == 0 {
        return (0.0, 0.0);
    }
    let z = 1.959_963_984_540_054_f64;
    let n_f = n as f64;
    let p = ok as f64 / n_f;
    let denom = 1.0 + z * z / n_f;
    let centre = p + z * z / (2.0 * n_f);
    let margin = z * ((p * (1.0 - p) / n_f) + z * z / (4.0 * n_f * n_f)).sqrt();
    (((centre - margin) / denom).max(0.0), ((centre + margin) / denom).min(1.0))
}

/// Summary of latency samples in milliseconds.
pub fn latency_summary(samples_ms: &[f64]) -> serde_json::Value {
    serde_json::json!({
        "n": samples_ms.len(),
        "p50_ms": percentile(samples_ms, 50.0),
        "p95_ms": percentile(samples_ms, 95.0),
        "p99_ms": percentile(samples_ms, 99.0),
        "max_ms": samples_ms.iter().cloned().fold(None, |m: Option<f64>, x| Some(m.map_or(x, |m| m.max(x)))),
    })
}

/// Summary of a success count with its 95% interval.
pub fn rate_summary(ok: usize, n: usize) -> serde_json::Value {
    let (lo, hi) = wilson95(ok, n);
    serde_json::json!({
        "ok": ok,
        "n": n,
        "rate": if n == 0 { None } else { Some(ok as f64 / n as f64) },
        "wilson95_low": lo,
        "wilson95_high": hi,
    })
}

/// The occlusion test's cover windows are magenta (255, 0, 255); the click-through
/// one is blended over the target at alpha 200. A captured pixel counts as cover when red
/// and blue are high and green is far below both, which no fixture pixel is.
pub fn is_cover_rgb(r: u8, g: u8, b: u8) -> bool {
    r >= 170 && b >= 170 && (g as u16) + 80 <= (r.min(b) as u16)
}

/// Counts cover-coloured pixels in a 32-bit buffer. `bgra` selects the byte order
/// (GDI DIBs are BGRA, decoded PNGs are RGBA).
pub fn count_cover_pixels(px: &[u8], bgra: bool) -> usize {
    px.chunks_exact(4)
        .filter(|p| if bgra { is_cover_rgb(p[2], p[1], p[0]) } else { is_cover_rgb(p[0], p[1], p[2]) })
        .count()
}

/// Window and global-UI helpers shared by the native driver and the Cua adapter.
#[cfg(windows)]
pub mod winutil {
    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM, POINT};
    use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetCursorPos, GetForegroundWindow, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
    };

    pub const FIXTURE_CLASS: &str = "CuP0Fixture";
    /// Fixtures built with other toolkits (WPF, WinUI, Electron) cannot choose
    /// their window class, so they mark their top-level window with this title prefix.
    pub const FIXTURE_TITLE_PREFIX: &str = "CuP0Fixture";

    pub fn window_title(h: HWND) -> String {
        let mut buf = [0u16; 256];
        // SAFETY: buffer valid for its length.
        let n = unsafe { GetWindowTextW(h, &mut buf) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }

    /// True for a top-level window of a spike fixture, by class or by title marker.
    pub fn is_fixture_window(h: HWND) -> bool {
        class_name(h) == FIXTURE_CLASS || window_title(h).starts_with(FIXTURE_TITLE_PREFIX)
    }

    /// Global UI state sampled around every action: foreground window, cursor
    /// position and clipboard sequence number. Read-only.
    #[derive(Clone, Copy, PartialEq, Eq)]
    pub struct Probe {
        pub fg: isize,
        pub cursor: (i32, i32),
        pub clip: u32,
    }

    pub fn probe() -> Probe {
        // SAFETY: read-only queries of global UI state; nothing is changed.
        unsafe {
            let mut pt = POINT::default();
            let _ = GetCursorPos(&mut pt);
            Probe { fg: GetForegroundWindow().0 as isize, cursor: (pt.x, pt.y), clip: GetClipboardSequenceNumber() }
        }
    }

    pub fn window_pid(h: HWND) -> u32 {
        let mut pid = 0u32;
        // SAFETY: out-pointer to a local.
        unsafe { GetWindowThreadProcessId(h, Some(&mut pid)) };
        pid
    }

    pub fn class_name(h: HWND) -> String {
        let mut buf = [0u16; 128];
        // SAFETY: buffer valid for its length.
        let n = unsafe { GetClassNameW(h, &mut buf) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }

    /// The fixture's visible top-level window owned by `pid`, if any.
    pub fn top_window(pid: u32) -> Option<HWND> {
        struct Search {
            pid: u32,
            found: Option<HWND>,
        }
        unsafe extern "system" fn cb(h: HWND, lp: LPARAM) -> BOOL {
            // SAFETY: lp is the &mut Search passed below, alive for the call.
            let s = unsafe { &mut *(lp.0 as *mut Search) };
            // SAFETY: read-only window query.
            if window_pid(h) == s.pid && unsafe { IsWindowVisible(h) }.as_bool() && is_fixture_window(h) {
                s.found = Some(h);
                return BOOL(0);
            }
            BOOL(1)
        }
        let mut s = Search { pid, found: None };
        // SAFETY: the callback only touches `s`, which outlives the call. EnumWindows
        // reports an error when the callback stops early, which is the success case.
        let _ = unsafe { EnumWindows(Some(cb), LPARAM(&mut s as *mut Search as isize)) };
        s.found
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentile_nearest_rank() {
        let s: Vec<f64> = (1..=100).map(f64::from).collect();
        assert_eq!(percentile(&s, 95.0), Some(95.0));
        assert_eq!(percentile(&s, 50.0), Some(50.0));
        assert_eq!(percentile(&[7.0], 95.0), Some(7.0));
        assert_eq!(percentile(&[], 95.0), None);
    }

    #[test]
    fn cover_colour_detection() {
        // Opaque magenta, and magenta at alpha 200 (the click-through cover) over the
        // fixture's light grey (252, 52, 252) and over black (200, 0, 200).
        assert!(is_cover_rgb(255, 0, 255));
        assert!(is_cover_rgb(252, 52, 252));
        assert!(is_cover_rgb(200, 0, 200));
        // Fixture colours: window grey, white, black, button face, blue focus rectangle.
        for (r, g, b) in [(240, 240, 240), (255, 255, 255), (0, 0, 0), (225, 225, 225), (0, 120, 215)] {
            assert!(!is_cover_rgb(r, g, b), "{r},{g},{b}");
        }
        let rgba = [255u8, 0, 255, 255, 240, 240, 240, 255];
        assert_eq!(count_cover_pixels(&rgba, false), 1);
        let bgra = [255u8, 0, 255, 255, 0, 0, 0, 255];
        assert_eq!(count_cover_pixels(&bgra, true), 1);
    }

    #[test]
    fn wilson_zero_failures() {
        // 300/300 gives a lower bound just under 99%; 60/60 just under 95%.
        let (lo300, _) = wilson95(300, 300);
        assert!(lo300 > 0.985 && lo300 < 0.99, "{lo300}");
        let (lo60, _) = wilson95(60, 60);
        assert!(lo60 > 0.93 && lo60 < 0.95, "{lo60}");
        assert_eq!(wilson95(0, 0), (0.0, 0.0));
    }
}
