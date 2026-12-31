//! Takeover detection: `WH_KEYBOARD_LL` and `WH_MOUSE_LL` hooks on a thread of their own,
//! which record when the person's keyboard or mouse is used, skipping the events this
//! backend tagged. Input injected by other programs counts as the person's.
//!
//! Windows removes a low-level hook that answers too slowly without telling it, and input
//! into elevated windows or a secure desktop does not reach it. So the watch compares what
//! it saw with `GetLastInputInfo`: newer input it did not see means it can no longer be
//! trusted, and it ends. The keeper then starts a new one, and the gap counts as the
//! person's input.

use crate::state::{hook_behind, Activity};
use dewee_provider_shared::{InputLog, InputWatch};
use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HINSTANCE, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::System::Threading::{
    GetCurrentThread, GetCurrentThreadId, SetThreadPriority, THREAD_PRIORITY_HIGHEST,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetForegroundWindow, GetMessageW, GetWindowThreadProcessId,
    PeekMessageW, PostThreadMessageW, SetWindowsHookExW, UnhookWindowsHookEx, HC_ACTION,
    KBDLLHOOKSTRUCT, MSG, MSLLHOOKSTRUCT, PM_NOREMOVE, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_QUIT,
    WM_USER,
};

/// How long a hook gets to see the newest input before it counts as gone.
const DELIVERY: Duration = Duration::from_millis(50);

struct State {
    log: InputLog,
    own_tag: usize,
    marks: Arc<AtomicU64>,
    activity: Arc<Mutex<Activity>>,
    /// The tick count when a hook last ran.
    last_seen: AtomicU32,
    lost: AtomicBool,
}

impl State {
    fn saw(&self, extra: usize, mouse: bool) {
        // SAFETY: a query with no arguments and no precondition.
        let now = unsafe { GetTickCount() };
        self.last_seen.store(now, Ordering::Release);
        self.log.input(extra as i64);
        if extra != self.own_tag {
            self.marks.fetch_add(1, Ordering::SeqCst);
            // The window in front when they did it: the application they are at.
            // SAFETY: queries that accept any handle value.
            let front = unsafe {
                let mut pid = 0u32;
                GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut pid));
                i32::try_from(pid).unwrap_or(0)
            };
            self.activity
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .note(front, mouse, Instant::now());
        }
    }
}

thread_local! {
    /// The state of the watch whose hooks this thread installed: low-level hooks run on the
    /// installing thread and carry no user data.
    static STATE: RefCell<Option<Arc<State>>> = const { RefCell::new(None) };
}

fn saw(extra: usize, mouse: bool) {
    STATE.with(|state| {
        if let Ok(state) = state.try_borrow() {
            if let Some(state) = state.as_ref() {
                state.saw(extra, mouse);
            }
        }
    });
}

unsafe extern "system" fn on_key(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 && lparam.0 != 0 {
        // SAFETY: for HC_ACTION, lparam points to a KBDLLHOOKSTRUCT alive for this call.
        let event = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
        saw(event.dwExtraInfo, false);
    }
    // SAFETY: passes on exactly what this hook received.
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

unsafe extern "system" fn on_mouse(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 && lparam.0 != 0 {
        // SAFETY: for HC_ACTION, lparam points to a MSLLHOOKSTRUCT alive for this call.
        let event = unsafe { &*(lparam.0 as *const MSLLHOOKSTRUCT) };
        saw(event.dwExtraInfo, true);
    }
    // SAFETY: passes on exactly what this hook received.
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

/// Installs both hooks, pumps the messages that run them until `WM_QUIT`, and removes them.
fn run(state: Arc<State>, ready: &mpsc::Sender<Option<u32>>) {
    STATE.with(|s| *s.borrow_mut() = Some(Arc::clone(&state)));
    let mut msg = MSG::default();
    // SAFETY: `msg` is writable; peeking creates the thread's message queue, so a WM_QUIT
    // posted as soon as `ready` is sent is not lost.
    let _ = unsafe { PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE) };
    // A hook that answers late is removed by Windows, so this thread runs early.
    // SAFETY: the pseudo-handle names the calling thread.
    let _ = unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST) };
    // SAFETY: a null name asks for this executable's own module handle.
    let module = unsafe { GetModuleHandleW(None) }
        .ok()
        .map(|m| HINSTANCE(m.0));
    // SAFETY: the procedures match HOOKPROC and live as long as the program; thread id 0
    // installs a low-level hook for the desktop.
    let keyboard = unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(on_key), module, 0) };
    // SAFETY: as above.
    let mouse = unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(on_mouse), module, 0) };
    if let (Ok(_), Ok(_)) = (&keyboard, &mouse) {
        // SAFETY: a query with no arguments and no precondition.
        state
            .last_seen
            .store(unsafe { GetTickCount() }, Ordering::Release);
        state.log.started();
        state.marks.fetch_add(1, Ordering::SeqCst);
        // SAFETY: a query with no arguments and no precondition.
        let _ = ready.send(Some(unsafe { GetCurrentThreadId() }));
        // SAFETY: `msg` is writable; GetMessageW runs the hooks while it waits and returns
        // 0 for WM_QUIT and -1 on failure.
        while unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 > 0 {
            // SAFETY: `msg` was just filled by GetMessageW.
            unsafe { DispatchMessageW(&msg) };
        }
    } else {
        let _ = ready.send(None);
    }
    state.log.ended();
    for hook in [keyboard, mouse].into_iter().flatten() {
        // SAFETY: a hook this thread installed and has not removed.
        let _ = unsafe { UnhookWindowsHookEx(hook) };
    }
    STATE.with(|s| *s.borrow_mut() = None);
}

/// The tick count of Windows' last input in this session.
fn last_input() -> Option<u32> {
    let mut info = LASTINPUTINFO {
        cbSize: u32::try_from(std::mem::size_of::<LASTINPUTINFO>()).ok()?,
        dwTime: 0,
    };
    // SAFETY: `info` is writable and its cbSize is its size.
    unsafe { GetLastInputInfo(&mut info) }
        .as_bool()
        .then_some(info.dwTime)
}

/// The running hooks.
pub(super) struct Watch {
    state: Arc<State>,
    thread_id: u32,
    thread: Option<JoinHandle<()>>,
}

impl Watch {
    /// Installs the hooks, or `None` when Windows refuses them.
    pub(super) fn start(
        own_tag: usize,
        marks: Arc<AtomicU64>,
        activity: Arc<Mutex<Activity>>,
    ) -> Option<Self> {
        let state = Arc::new(State {
            log: InputLog::new(own_tag as i64),
            own_tag,
            marks,
            activity,
            last_seen: AtomicU32::new(0),
            lost: AtomicBool::new(false),
        });
        let (tx, rx) = mpsc::channel();
        let shared = Arc::clone(&state);
        let thread = std::thread::Builder::new()
            .name("dewee-takeover".into())
            .spawn(move || run(shared, &tx))
            .ok()?;
        match rx.recv() {
            Ok(Some(thread_id)) => Some(Self {
                state,
                thread_id,
                thread: Some(thread),
            }),
            _ => {
                let _ = thread.join();
                None
            }
        }
    }

    /// True when input passed the hooks by; the watch is then over for good.
    fn behind(&self) -> bool {
        let missed = |input| hook_behind(input, self.state.last_seen.load(Ordering::Acquire));
        // Input that cannot be asked about cannot be shown to have been seen.
        let behind = last_input().map_or(true, |input| {
            missed(input) && {
                // The newest event may still be on its way to the hook.
                std::thread::sleep(DELIVERY);
                missed(input)
            }
        });
        if behind && !self.state.lost.swap(true, Ordering::SeqCst) {
            self.state.marks.fetch_add(1, Ordering::SeqCst);
        }
        behind
    }
}

impl InputWatch for Watch {
    fn running(&self) -> bool {
        !self.state.lost.load(Ordering::SeqCst)
            && self.state.log.is_watching()
            && self.thread.as_ref().is_some_and(|t| !t.is_finished())
            && !self.behind()
    }

    fn seconds_since_human_input(&self) -> Option<f64> {
        if !self.running() {
            return None;
        }
        self.state.log.seconds_since_human_input()
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        // SAFETY: posting WM_QUIT to a thread id has no memory precondition; a thread that
        // already ended makes it fail, and the join below returns at once.
        let posted =
            unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0)) }.is_ok();
        if let Some(thread) = self.thread.take() {
            if posted || thread.is_finished() {
                let _ = thread.join();
            }
        }
    }
}
