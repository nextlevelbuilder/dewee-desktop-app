//! The consent prompt on Windows: a task dialog on a thread of its own, with no owner
//! window, so it is not modal to Dewee's window and Stop keeps working. Its default button
//! is the deny. The host closes it through a flag the dialog's own timer reads, so a close
//! never races the dialog's creation or end.
//!
//! The dialog is this process's window: the broker refuses an agent's clicks on it and keys
//! into it.

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::Duration;

use tauri::AppHandle;
use windows_sys::core::HRESULT;
use windows_sys::Win32::Foundation::{
    FreeLibrary, HANDLE, HWND, INVALID_HANDLE_VALUE, LPARAM, WPARAM,
};
use windows_sys::Win32::System::ApplicationInstallationAndServicing::{
    ActivateActCtx, CreateActCtxW, DeactivateActCtx, ReleaseActCtx, ACTCTXW,
};
use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
use windows_sys::Win32::UI::Controls::{
    TASKDIALOGCONFIG, TASKDIALOG_BUTTON, TDF_ALLOW_DIALOG_CANCELLATION, TDF_CALLBACK_TIMER,
    TDF_SIZE_TO_CONTENT, TDM_CLICK_BUTTON, TDN_CREATED, TDN_TIMER, TD_WARNING_ICON,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    SendMessageW, SetForegroundWindow, SetWindowPos, HWND_TOPMOST, SWP_NOMOVE, SWP_NOSIZE,
};

use super::super::consent::{Dismiss, Done, Prompt};

/// The buttons' ids, clear of the system's own (`IDOK`, `IDCANCEL` and the rest).
const DENY: i32 = 100;
const ALLOW: i32 = 101;
/// The manifest inside `shell32.dll` that names the version 6 common controls.
const SHELL_MANIFEST: usize = 124;
/// `ACTCTX_FLAG_RESOURCE_NAME_VALID`, which windows-sys does not name.
const RESOURCE_NAME_VALID: u32 = 0x8;

type TaskDialogFn =
    unsafe extern "system" fn(*const TASKDIALOGCONFIG, *mut i32, *mut i32, *mut i32) -> i32;

/// The one prompt on screen: how to close it, and its thread.
struct Open {
    close: Arc<AtomicBool>,
    thread: JoinHandle<()>,
}

pub struct Inner {
    backstop: Duration,
    open: Mutex<Option<Open>>,
}

impl Inner {
    pub fn new(_app: AppHandle, backstop: Duration) -> Self {
        Self {
            backstop,
            open: Mutex::new(None),
        }
    }

    pub fn show(&self, _token: u64, prompt: Prompt, done: Done) -> Dismiss {
        let close = Arc::new(AtomicBool::new(false));
        let mut open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        // Never two on screen: the new one waits for the old one to close.
        let before = open.take();
        if let Some(before) = &before {
            before.close.store(true, Ordering::SeqCst);
        }
        let (flag, backstop) = (close.clone(), self.backstop);
        let spawned = std::thread::Builder::new()
            .name("dewee-consent".into())
            .spawn(move || {
                if let Some(before) = before {
                    let _ = before.thread.join();
                }
                present(&prompt, &flag, backstop, done);
            });
        match spawned {
            Ok(thread) => {
                *open = Some(Open {
                    close: close.clone(),
                    thread,
                });
                Dismiss::new(move || close.store(true, Ordering::SeqCst))
            }
            Err(_) => {
                // `done` is dropped unanswered and the request times out as a deny.
                eprintln!("Computer Use: the consent prompt could not be shown");
                Dismiss::none()
            }
        }
    }
}

/// The task dialog of the version 6 common controls, loaded for this thread alone, whatever
/// the executable's own manifest says. The context stays active while this lives.
struct CommonControls {
    context: HANDLE,
    cookie: usize,
    library: *mut c_void,
    task_dialog: TaskDialogFn,
}

impl CommonControls {
    fn load() -> Option<Self> {
        let mut source = [0u16; 280];
        // SAFETY: the call writes at most the length passed and returns the length written.
        let length = unsafe { GetSystemDirectoryW(source.as_mut_ptr(), 260) } as usize;
        if length == 0 || length >= 260 {
            return None;
        }
        for (at, unit) in "\\shell32.dll".encode_utf16().enumerate() {
            source[length + at] = unit;
        }
        // SAFETY: an all-zero ACTCTXW is a valid value.
        let mut request: ACTCTXW = unsafe { std::mem::zeroed() };
        request.cbSize = std::mem::size_of::<ACTCTXW>() as u32;
        request.dwFlags = RESOURCE_NAME_VALID;
        request.lpSource = source.as_ptr();
        request.lpResourceName = SHELL_MANIFEST as *const u16;
        // SAFETY: the source is NUL-terminated and alive for the call; the resource is
        // named by its number.
        let context = unsafe { CreateActCtxW(&request) };
        if context == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut cookie = 0;
        // SAFETY: a context just made, activated on this thread and deactivated in drop.
        if unsafe { ActivateActCtx(context, &mut cookie) } == 0 {
            // SAFETY: the context made above, not activated.
            unsafe { ReleaseActCtx(context) };
            return None;
        }
        let name: Vec<u16> = "comctl32.dll".encode_utf16().chain(Some(0)).collect();
        // SAFETY: the name is NUL-terminated; under the context it resolves to version 6.
        let library = unsafe { LoadLibraryW(name.as_ptr()) };
        let found = (!library.is_null())
            // SAFETY: a loaded library and a NUL-terminated symbol name.
            .then(|| unsafe { GetProcAddress(library, c"TaskDialogIndirect".as_ptr().cast()) })
            .flatten();
        let Some(found) = found else {
            // SAFETY: undoes what was done above, in order.
            unsafe {
                if !library.is_null() {
                    FreeLibrary(library);
                }
                DeactivateActCtx(0, cookie);
                ReleaseActCtx(context);
            }
            return None;
        };
        // SAFETY: the export of that name has this signature.
        let task_dialog = unsafe {
            std::mem::transmute::<unsafe extern "system" fn() -> isize, TaskDialogFn>(found)
        };
        Some(Self {
            context,
            cookie,
            library,
            task_dialog,
        })
    }
}

impl Drop for CommonControls {
    fn drop(&mut self) {
        // SAFETY: what `load` acquired, released on the same thread after the dialog ended.
        unsafe {
            FreeLibrary(self.library);
            DeactivateActCtx(0, self.cookie);
            ReleaseActCtx(self.context);
        }
    }
}

/// What the dialog's callback reads and writes.
struct State<'a> {
    close: &'a AtomicBool,
    backstop: Duration,
    /// The host closed it, so there is no answer to give.
    dismissed: bool,
}

unsafe extern "system" fn callback(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    _lparam: LPARAM,
    data: isize,
) -> HRESULT {
    // SAFETY: `data` is the State `present` passes, alive and not otherwise used while the
    // dialog runs on this thread.
    let state = unsafe { &mut *(data as *mut State<'_>) };
    if message == TDN_CREATED as u32 {
        // SAFETY: the dialog's own window, raised above other windows.
        unsafe {
            SetWindowPos(window, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
            SetForegroundWindow(window);
        }
    } else if message == TDN_TIMER as u32 {
        // For this notification `wparam` is the milliseconds since the dialog appeared.
        let dismiss = state.close.load(Ordering::SeqCst);
        if dismiss || Duration::from_millis(wparam as u64) >= state.backstop {
            state.dismissed |= dismiss;
            // SAFETY: the dialog's own window; it ends the dialog as a press of Deny.
            unsafe { SendMessageW(window, TDM_CLICK_BUTTON as u32, DENY as WPARAM, 0) };
        }
    }
    0
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

/// Shows the dialog and waits for it to end.
fn present(prompt: &Prompt, close: &AtomicBool, backstop: Duration, done: Done) {
    if close.load(Ordering::SeqCst) {
        return;
    }
    let Some(controls) = CommonControls::load() else {
        eprintln!("Computer Use: the consent prompt could not be shown");
        done(false);
        return;
    };
    let (title, message) = (wide(&prompt.title), wide(&prompt.message));
    let (deny, allow) = (wide(&prompt.deny), wide(&prompt.allow));
    let buttons = [
        TASKDIALOG_BUTTON {
            nButtonID: DENY,
            pszButtonText: deny.as_ptr(),
        },
        TASKDIALOG_BUTTON {
            nButtonID: ALLOW,
            pszButtonText: allow.as_ptr(),
        },
    ];
    let mut state = State {
        close,
        backstop,
        dismissed: false,
    };
    // SAFETY: an all-zero TASKDIALOGCONFIG is a valid value.
    let mut config: TASKDIALOGCONFIG = unsafe { std::mem::zeroed() };
    config.cbSize = std::mem::size_of::<TASKDIALOGCONFIG>() as u32;
    config.dwFlags = TDF_ALLOW_DIALOG_CANCELLATION | TDF_CALLBACK_TIMER | TDF_SIZE_TO_CONTENT;
    config.pszWindowTitle = title.as_ptr();
    config.Anonymous1.pszMainIcon = TD_WARNING_ICON;
    config.pszMainInstruction = title.as_ptr();
    config.pszContent = message.as_ptr();
    config.cButtons = buttons.len() as u32;
    config.pButtons = buttons.as_ptr();
    config.nDefaultButton = DENY;
    config.pfCallback = Some(callback);
    config.lpCallbackData = std::ptr::addr_of_mut!(state) as isize;
    let mut pressed = 0;
    // SAFETY: every string, the buttons and the state live until the call returns, and the
    // unused answers are null.
    let result = unsafe {
        (controls.task_dialog)(
            &config,
            &mut pressed,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if result < 0 {
        eprintln!("Computer Use: the consent prompt could not be shown");
    }
    if !state.dismissed {
        // Only the Allow button allows; the deny, Esc, Close or an error is a deny.
        done(result >= 0 && pressed == ALLOW);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;
    use std::time::Instant;

    use windows_sys::Win32::UI::WindowsAndMessaging::{FindWindowW, PostMessageW, WM_CLOSE};

    use super::*;

    const WAIT: Duration = Duration::from_secs(10);

    fn prompt(title: &str) -> Prompt {
        Prompt {
            title: title.into(),
            message: "“Writer” wants to use this computer.\n\nStop it with Ctrl+Alt+Shift+.".into(),
            allow: "Allow".into(),
            deny: "Don't allow".into(),
        }
    }

    fn find(title: &str) -> HWND {
        let (class, title) = (wide("#32770"), wide(title));
        // SAFETY: both strings are NUL-terminated.
        unsafe { FindWindowW(class.as_ptr(), title.as_ptr()) }
    }

    fn window(title: &str) -> HWND {
        let started = Instant::now();
        loop {
            let found = find(title);
            if !found.is_null() {
                // Its buttons take presses once it is set up.
                std::thread::sleep(Duration::from_millis(500));
                return found;
            }
            assert!(started.elapsed() < WAIT, "no dialog {title:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn gone(title: &str) {
        let started = Instant::now();
        while !find(title).is_null() {
            assert!(started.elapsed() < WAIT, "{title:?} stayed");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn inner(backstop: Duration) -> Inner {
        Inner {
            backstop,
            open: Mutex::new(None),
        }
    }

    fn ask(inner: &Inner, title: &str) -> (Dismiss, mpsc::Receiver<bool>) {
        let (tx, rx) = mpsc::channel();
        let dismiss = inner.show(
            1,
            prompt(title),
            Box::new(move |allowed| {
                let _ = tx.send(allowed);
            }),
        );
        (dismiss, rx)
    }

    /// Shows real dialogs, so it needs a desktop:
    /// `cargo test --lib -- --ignored --exact computer_use::native_prompt::imp::tests::on_a_real_windows_desktop`.
    #[test]
    #[ignore]
    fn on_a_real_windows_desktop() {
        let asking = inner(Duration::from_secs(60));
        for (title, button, allowed) in [("Allow it", ALLOW, true), ("Deny it", DENY, false)] {
            let (_dismiss, answer) = ask(&asking, title);
            let dialog = window(title);
            // SAFETY: the dialog's window.
            unsafe { SendMessageW(dialog, TDM_CLICK_BUTTON as u32, button as WPARAM, 0) };
            assert_eq!(answer.recv_timeout(WAIT), Ok(allowed), "{title}");
            gone(title);
        }

        // Closing it is a deny.
        let (_dismiss, answer) = ask(&asking, "Close it");
        // SAFETY: the dialog's window.
        unsafe { PostMessageW(window("Close it"), WM_CLOSE, 0, 0) };
        assert_eq!(answer.recv_timeout(WAIT), Ok(false));

        // The host closes it: gone, with no answer.
        let (dismiss, answer) = ask(&asking, "Dismiss it");
        window("Dismiss it");
        drop(dismiss);
        gone("Dismiss it");
        assert_eq!(
            answer.recv_timeout(WAIT),
            Err(mpsc::RecvTimeoutError::Disconnected)
        );

        // A second prompt takes the first one's place.
        let (_first, first) = ask(&asking, "First");
        window("First");
        let (second_dismiss, _second) = ask(&asking, "Second");
        window("Second");
        assert!(find("First").is_null(), "two prompts on screen");
        assert_eq!(
            first.recv_timeout(WAIT),
            Err(mpsc::RecvTimeoutError::Disconnected)
        );
        drop(second_dismiss);
        gone("Second");

        // One the host never closed goes after the backstop, as a deny.
        let brief = inner(Duration::from_secs(2));
        let (_dismiss, answer) = ask(&brief, "Time out");
        assert_eq!(answer.recv_timeout(WAIT), Ok(false));
        gone("Time out");
    }
}
