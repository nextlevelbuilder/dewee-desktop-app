//! The global stop hotkey, through `RegisterHotKey` on a thread of its own, so it arrives
//! while the provider's thread types or waits. The Windows key is not used: its shortcuts
//! are reserved for the system.

use super::Releaser;
use std::fmt;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::JoinHandle;
use windows::Win32::Foundation::{LPARAM, WPARAM};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT, VK_OEM_PERIOD,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetMessageW, PeekMessageW, PostThreadMessageW, MSG, PM_NOREMOVE, WM_HOTKEY, WM_QUIT, WM_USER,
};

/// The hotkey, as people press it.
pub const STOP_HOTKEY: &str = "Ctrl+Alt+Shift+.";

/// The id of the hotkey on its thread.
const ID: i32 = 1;

/// Windows did not register the hotkey, for example because another program holds it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HotkeyError(pub String);

impl fmt::Display for HotkeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "the stop hotkey could not be registered: {}", self.0)
    }
}

impl std::error::Error for HotkeyError {}

/// The global stop hotkey, registered while this lives.
pub struct StopHotkey {
    thread_id: u32,
    thread: Option<JoinHandle<()>>,
    registered: Arc<AtomicUsize>,
}

impl fmt::Debug for StopHotkey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("StopHotkey")
    }
}

fn run(on_press: &dyn Fn(), releaser: &Releaser, ready: &mpsc::Sender<Result<u32, HotkeyError>>) {
    let mut msg = MSG::default();
    // SAFETY: `msg` is writable; peeking creates the thread's message queue.
    let _ = unsafe { PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE) };
    let modifiers = MOD_CONTROL | MOD_ALT | MOD_SHIFT | MOD_NOREPEAT;
    // SAFETY: no window, so the hotkey is posted to this thread's queue.
    let registered = unsafe { RegisterHotKey(None, ID, modifiers, u32::from(VK_OEM_PERIOD.0)) };
    if let Err(e) = registered {
        let _ = ready.send(Err(HotkeyError(e.message())));
        return;
    }
    // SAFETY: a query with no arguments and no precondition.
    let _ = ready.send(Ok(unsafe { GetCurrentThreadId() }));
    // SAFETY: `msg` is writable; 0 means WM_QUIT and -1 a failure.
    while unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 > 0 {
        if msg.message == WM_HOTKEY && msg.wParam.0 == ID as usize {
            // A panic in the host's callback must not end the thread, and must not keep
            // anything held.
            let _ = catch_unwind(AssertUnwindSafe(on_press));
            releaser.release();
        }
    }
    // SAFETY: registered above by this thread with no window.
    let _ = unsafe { UnregisterHotKey(None, ID) };
}

impl StopHotkey {
    pub(super) fn register(
        on_press: impl Fn() + Send + 'static,
        releaser: Releaser,
        registered: Arc<AtomicUsize>,
    ) -> Result<Self, HotkeyError> {
        let (tx, rx) = mpsc::channel();
        let thread = std::thread::Builder::new()
            .name("dewee-stop-hotkey".into())
            .spawn(move || run(&on_press, &releaser, &tx))
            .map_err(|e| HotkeyError(e.to_string()))?;
        match rx.recv() {
            Ok(Ok(thread_id)) => {
                registered.fetch_add(1, Ordering::SeqCst);
                Ok(Self {
                    thread_id,
                    thread: Some(thread),
                    registered,
                })
            }
            Ok(Err(e)) => {
                let _ = thread.join();
                Err(e)
            }
            Err(_) => Err(HotkeyError("the hotkey thread ended".into())),
        }
    }
}

impl Drop for StopHotkey {
    fn drop(&mut self) {
        self.registered.fetch_sub(1, Ordering::SeqCst);
        // SAFETY: posting WM_QUIT to a thread id has no memory precondition.
        let posted =
            unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0)) }.is_ok();
        if let Some(thread) = self.thread.take() {
            if posted || thread.is_finished() {
                let _ = thread.join();
            }
        }
    }
}
