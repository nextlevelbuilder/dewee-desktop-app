//! Takeover detection: XInput2 raw key, button and motion events from every device but the
//! XTEST devices, through which this backend's own input arrives.

use dewee_provider_shared::InputWatch;
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use x11rb::connection::{Connection, RequestConnection};
use x11rb::protocol::xinput::{self, ConnectionExt as _};
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;

const POLL: Duration = Duration::from_millis(25);

/// The running watch.
pub struct Watch {
    last_human: Arc<Mutex<Instant>>,
    quit: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl std::fmt::Debug for Watch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Watch")
            .field("running", &self.running())
            .finish_non_exhaustive()
    }
}

/// The ids of the XTEST devices: the slaves named "... XTEST pointer" and "... XTEST
/// keyboard" that the server creates for each master.
fn xtest_devices(conn: &RustConnection) -> Option<BTreeSet<u16>> {
    let reply = conn
        .xinput_xi_query_device(xinput::Device::ALL)
        .ok()?
        .reply()
        .ok()?;
    Some(
        reply
            .infos
            .iter()
            .filter(|d| String::from_utf8_lossy(&d.name).contains("XTEST"))
            .map(|d| d.deviceid)
            .collect(),
    )
}

impl Watch {
    /// Starts watching, or `None` when the server has no XInput 2.
    pub fn start() -> Option<Self> {
        let (conn, screen) = x11rb::connect(None).ok()?;
        let root = conn.setup().roots[screen].root;
        conn.extension_information(xinput::X11_EXTENSION_NAME)
            .ok()??;
        let version = conn.xinput_xi_query_version(2, 0).ok()?.reply().ok()?;
        if version.major_version < 2 {
            return None;
        }
        let mut xtest = xtest_devices(&conn)?;
        let mask = xinput::XIEventMask::RAW_KEY_PRESS
            | xinput::XIEventMask::RAW_BUTTON_PRESS
            | xinput::XIEventMask::RAW_MOTION
            | xinput::XIEventMask::HIERARCHY;
        conn.xinput_xi_select_events(
            root,
            &[xinput::EventMask {
                deviceid: xinput::Device::ALL.into(),
                mask: vec![mask],
            }],
        )
        .ok()?
        .check()
        .ok()?;
        let last_human = Arc::new(Mutex::new(Instant::now()));
        let quit = Arc::new(AtomicBool::new(false));
        let (thread_last, thread_quit) = (Arc::clone(&last_human), Arc::clone(&quit));
        let thread = std::thread::Builder::new()
            .name("dewee-takeover".into())
            .spawn(move || {
                let human = |source: u16, device: u16, xtest: &BTreeSet<u16>| {
                    !xtest.contains(&source) && !xtest.contains(&device)
                };
                while !thread_quit.load(Ordering::SeqCst) {
                    let event = match conn.poll_for_event() {
                        Ok(Some(e)) => e,
                        Ok(None) => {
                            std::thread::sleep(POLL);
                            continue;
                        }
                        Err(_) => return,
                    };
                    let touched = match event {
                        Event::XinputRawKeyPress(e) => human(e.sourceid, e.deviceid, &xtest),
                        Event::XinputRawButtonPress(e) => human(e.sourceid, e.deviceid, &xtest),
                        Event::XinputRawMotion(e) => human(e.sourceid, e.deviceid, &xtest),
                        Event::XinputHierarchy(_) => {
                            match xtest_devices(&conn) {
                                Some(ids) => xtest = ids,
                                // Without the list, nothing can be told apart: stop.
                                None => return,
                            }
                            false
                        }
                        _ => false,
                    };
                    if touched {
                        if let Ok(mut last) = thread_last.lock() {
                            *last = Instant::now();
                        }
                    }
                }
            })
            .ok()?;
        Some(Self {
            last_human,
            quit,
            thread: Some(thread),
        })
    }
}

impl InputWatch for Watch {
    /// True while events are watched.
    fn running(&self) -> bool {
        self.thread.as_ref().is_some_and(|t| !t.is_finished())
    }

    /// Seconds since the person last used a mouse or keyboard, counted from the start of
    /// the watch at most; `None` once the watch ended.
    fn seconds_since_human_input(&self) -> Option<f64> {
        if !self.running() {
            return None;
        }
        let last = self.last_human.lock().ok()?;
        Some(last.elapsed().as_secs_f64())
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        self.quit.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dewee_desktop_control::TakeoverSupport;
    use dewee_provider_shared::Keeper;

    #[test]
    #[ignore = "needs an X server: run under xvfb-run"]
    fn a_watch_that_ended_is_started_again() {
        let keeper = Keeper::new(|| {
            let mut watch = Watch::start()?;
            // The first one ends at once, as when the server's devices cannot be read.
            static FIRST: AtomicBool = AtomicBool::new(true);
            if FIRST.swap(false, Ordering::SeqCst) {
                watch.quit.store(true, Ordering::SeqCst);
                watch.thread.take()?.join().ok()?;
            }
            Some(watch)
        });
        assert_eq!(keeper.support(), TakeoverSupport::Reliable);
        assert!(keeper.seconds_since_human_input().is_some());
    }
}
