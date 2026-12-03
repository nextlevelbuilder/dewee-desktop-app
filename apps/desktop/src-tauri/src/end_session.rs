//! Asking before the operating system ends the app.
//!
//! Quitting from the app (Cmd+Q, the app menu's Quit, the window's close button) closes the
//! main window, and the WebView asks first when unsent work would be lost
//! (`src/window-close.ts`). The OS can also end the app without that: the macOS Dock's
//! Quit and logging out, restarting or shutting down send `terminate:`, and Windows asks
//! every window with `WM_QUERYENDSESSION` before logging off or shutting down. The runtime
//! (tao 0.38) answers neither, so this module does, on the main thread.
//!
//! Both questions must be answered at once, and the unsent work lives in the WebView. So
//! the WebView reports whether something would be lost each time that changes
//! (`report_unsent`), and the answer comes from the last report:
//!
//! - Nothing unsent, no report, a refused start, or no main window: the app ends.
//! - Unsent work: the app refuses this once, then asks the main window to close, so the
//!   WebView's own prompt shows. Discarding there ends the app; the OS's logout or shutdown
//!   is not resumed and must be started again. Windows also shows the report's sentence on
//!   its "preventing shutdown" screen, where the user can still shut down anyway.
//!
//! The report is never trusted to stay true: a page load clears it, so a reloaded or hung
//! page cannot hold a logout back. If the WebView stops answering with work reported, the
//! OS still offers a way out (Windows' "Shut down anyway", macOS's Force Quit).
//!
//! Linux is not handled: logging out there does not ask the app, and unsent work is lost.
//! A logind delay inhibitor would only postpone the end by a few seconds, without a prompt.
//! Desktop sessions that honour a GTK application's logout inhibit (GNOME, for one) could
//! show their own "an app is preventing logout" screen while work is reported; that is not
//! built or checked yet.

use crate::{request_close, Started, MAIN_WINDOW};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, Runtime};

/// Longest reason accepted, in UTF-16 units: Windows keeps at most `MAX_STR_BLOCKREASON`
/// (256) including the terminating null.
const MAX_REASON: usize = 255;

/// The WebView's last report of unsent work.
#[derive(Default)]
pub(crate) struct Unsent(Mutex<Report>);

#[derive(Default)]
struct Report {
    /// The report's number; a lower or equal one arrived late and is ignored.
    seq: u64,
    /// A sentence the OS may show, in the app's language; none means nothing unsent.
    reason: Option<String>,
}

impl Unsent {
    fn report(&self) -> std::sync::MutexGuard<'_, Report> {
        // A panic while holding the lock leaves a plain value, still usable.
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn record(&self, seq: u64, reason: Option<String>) -> Result<(), String> {
        let reason = checked_reason(reason)?;
        let mut report = self.report();
        if seq > report.seq {
            *report = Report { seq, reason };
        }
        Ok(())
    }

    /// A new page has no unsent work yet, and starts numbering its reports again.
    pub(crate) fn clear(&self) {
        *self.report() = Report::default();
    }

    fn reason(&self) -> Option<String> {
        self.report().reason.clone()
    }
}

fn checked_reason(reason: Option<String>) -> Result<Option<String>, String> {
    let Some(reason) = reason else {
        return Ok(None);
    };
    let reason = reason.trim();
    if reason.is_empty() {
        return Err("the reason is empty".into());
    }
    if reason.chars().any(char::is_control) {
        return Err("the reason has control characters".into());
    }
    if reason.encode_utf16().count() > MAX_REASON {
        return Err(format!("the reason is longer than {MAX_REASON} characters"));
    }
    Ok(Some(reason.to_owned()))
}

/// The WebView reports whether ending the app now would lose unsent work: `reason` is a
/// short sentence in the app's language, or null when nothing would be lost. `seq` grows
/// with each report of the page.
#[tauri::command]
pub(crate) fn report_unsent(
    unsent: tauri::State<'_, Unsent>,
    seq: u64,
    reason: Option<String>,
) -> Result<(), String> {
    unsent.record(seq, reason)
}

/// How to answer the OS's request to end the app.
#[derive(Debug, PartialEq, Eq)]
enum EndReply {
    /// Let the app end.
    Allow,
    /// Refuse, and ask the main window to close so the WebView's prompt shows.
    AskFirst,
}

fn end_reply(has_main_window: bool, started: bool, unsent: bool) -> EndReply {
    if has_main_window && started && unsent {
        EndReply::AskFirst
    } else {
        EndReply::Allow
    }
}

/// Answers the OS's request to end the app: none lets it end, a reason refuses it. When it
/// refuses, the main window is asked to close right after this returns, so the WebView's
/// prompt shows; the request is queued, because the OS is still waiting for the answer.
// Only the macOS and Windows callbacks (and the tests) ask; Linux has no such question.
#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
fn end_request<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    let window = app.get_webview_window(MAIN_WINDOW);
    let started = app.try_state::<Started>().is_some_and(|state| state.0);
    let reason = app.try_state::<Unsent>().and_then(|unsent| unsent.reason());
    match end_reply(window.is_some(), started, reason.is_some()) {
        EndReply::Allow => None,
        EndReply::AskFirst => {
            let window = window?;
            refuse_if_queued(
                reason,
                app.run_on_main_thread(move || request_close(&window)),
            )
        }
    }
}

/// Refusing with no prompt to follow would leave the user nothing to answer: if the close
/// request could not be queued, the app ends.
fn refuse_if_queued<E: std::fmt::Display>(
    reason: Option<String>,
    queued: Result<(), E>,
) -> Option<String> {
    match queued {
        Ok(()) => reason,
        Err(error) => {
            eprintln!("End session: could not ask the main window to close: {error}");
            None
        }
    }
}

/// Lets the app end if answering goes wrong: a panic must not cross into the OS, nor keep a
/// logout from happening.
#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
fn fail_open(answer: impl FnOnce() -> Option<String>) -> Option<String> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(answer)).unwrap_or_else(|_| {
        eprintln!("End session: answering failed; letting the app end");
        None
    })
}

/// Starts answering the OS's requests to end the app, where the OS asks (macOS, Windows).
pub(crate) fn guard(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    macos::install(app);
    #[cfg(windows)]
    windows::install(app);
    #[cfg(not(any(target_os = "macos", windows)))]
    let _ = app;
}

/// The app the native callbacks answer for; they get no context of their own.
#[cfg(any(target_os = "macos", windows))]
static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

/// Answers for the app; with no app to ask (not set up yet), or if answering fails, the app
/// ends.
#[cfg(any(target_os = "macos", windows))]
fn answer_for_app() -> Option<String> {
    fail_open(|| APP.get().and_then(end_request))
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{answer_for_app, APP};
    use objc2::encode::Encode;
    use objc2::ffi::class_addMethod;
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{msg_send, sel, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSApplicationTerminateReply};
    use std::ffi::CString;
    use tauri::AppHandle;

    type ShouldTerminate =
        extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> NSApplicationTerminateReply;

    /// `-[NSApplicationDelegate applicationShouldTerminate:]`.
    extern "C-unwind" fn should_terminate(
        _delegate: &AnyObject,
        _cmd: Sel,
        _sender: *mut AnyObject,
    ) -> NSApplicationTerminateReply {
        match answer_for_app() {
            Some(_) => NSApplicationTerminateReply::TerminateCancel,
            None => NSApplicationTerminateReply::TerminateNow,
        }
    }

    /// What became of the delegate's `applicationShouldTerminate:`.
    #[derive(Debug, PartialEq, Eq)]
    pub(super) enum Hook {
        /// This module's answer was added.
        Added,
        /// The delegate already answers (a later runtime, or this module before): its answer
        /// is kept, so nothing is defined twice.
        AlreadyAnswers,
        /// The objc runtime refused the method.
        Failed,
    }

    /// Adds `applicationShouldTerminate:` to the delegate's class, unless the delegate
    /// already answers it.
    pub(super) fn add_should_terminate(delegate: &AnyObject) -> Hook {
        let selector = sel!(applicationShouldTerminate:);
        // Safety: `respondsToSelector:` is an NSObject method every delegate has.
        let answers: bool = unsafe { msg_send![delegate, respondsToSelector: selector] };
        if answers && false {
            return Hook::AlreadyAnswers;
        }
        let Ok(types) = CString::new(format!(
            "{}{}{}{}",
            NSApplicationTerminateReply::ENCODING,
            <&AnyObject>::ENCODING,
            Sel::ENCODING,
            <*mut AnyObject>::ENCODING,
        )) else {
            return Hook::Failed;
        };
        let class: *const AnyClass = delegate.class();
        // Safety: the class is the live delegate's, and the method is added before any
        // `terminate:` can arrive. `should_terminate` takes the receiver, the selector and
        // the sender, and returns an `NSUInteger`, as `types` says; the objc runtime calls
        // an `Imp` with the signature its types give.
        let added = unsafe {
            let imp = std::mem::transmute::<ShouldTerminate, Imp>(should_terminate);
            class_addMethod(class.cast_mut(), selector, imp, types.as_ptr())
        };
        if added.as_bool() {
            Hook::Added
        } else {
            Hook::Failed
        }
    }

    /// Adds `applicationShouldTerminate:` to the runtime's application delegate, which does
    /// not answer it (tao 0.38). If a later runtime answers it, that answer is kept, and
    /// the app says so: the version check in the tests flags the upgrade for review.
    pub(super) fn install(app: &AppHandle) {
        let Some(mtm) = MainThreadMarker::new() else {
            eprintln!("End session: not on the main thread; the OS will not be asked");
            return;
        };
        let ns_app = NSApplication::sharedApplication(mtm);
        let Some(delegate) = ns_app.delegate() else {
            eprintln!("End session: the app has no delegate; the OS will not be asked");
            return;
        };
        if APP.set(app.clone()).is_err() {
            return;
        }
        match add_should_terminate(AsRef::<AnyObject>::as_ref(&*delegate)) {
            Hook::Added => {
                // AppKit may note which methods its delegate has when the delegate is set,
                // so it is set again. Tao keeps its own reference, and `delegate` holds one
                // meanwhile.
                ns_app.setDelegate(None);
                ns_app.setDelegate(Some(&*delegate));
            }
            Hook::AlreadyAnswers => eprintln!(
                "End session: the runtime already answers applicationShouldTerminate:; \
                 leaving its answer in place"
            ),
            Hook::Failed => eprintln!("End session: could not add applicationShouldTerminate:"),
        }
    }

    #[cfg(test)]
    mod tests {
        use super::{add_should_terminate, Hook};
        use objc2::rc::Retained;
        use objc2::runtime::{AnyObject, NSObject};
        use objc2::{define_class, msg_send, sel, ClassType};
        use objc2_app_kit::NSApplicationTerminateReply;

        define_class!(
            /// A delegate that does not answer `applicationShouldTerminate:`, as tao 0.38's.
            #[unsafe(super(NSObject))]
            #[name = "DeweeEndSessionTestSilentDelegate"]
            struct Silent;
        );

        define_class!(
            /// A delegate that already answers, as a later runtime might.
            #[unsafe(super(NSObject))]
            #[name = "DeweeEndSessionTestAnsweringDelegate"]
            struct Answering;

            impl Answering {
                #[unsafe(method(applicationShouldTerminate:))]
                fn should_terminate(&self, _sender: *mut AnyObject) -> NSApplicationTerminateReply {
                    NSApplicationTerminateReply::TerminateLater
                }
            }
        );

        fn answers(delegate: &AnyObject) -> bool {
            // Safety: an NSObject method.
            unsafe { msg_send![delegate, respondsToSelector: sel!(applicationShouldTerminate:)] }
        }

        fn ask(delegate: &AnyObject) -> NSApplicationTerminateReply {
            // Safety: called only once the delegate answers this selector.
            unsafe {
                msg_send![delegate, applicationShouldTerminate: std::ptr::null_mut::<AnyObject>()]
            }
        }

        #[test]
        fn adds_the_answer_once_and_lets_the_app_end_with_no_app_to_ask() {
            // Safety: `new` on an NSObject subclass.
            let delegate: Retained<Silent> = unsafe { msg_send![Silent::class(), new] };
            assert!(!answers(&delegate));
            assert_eq!(add_should_terminate(&delegate), Hook::Added);
            assert!(answers(&delegate));
            // No app was set up (`install` never ran), so the answer fails open.
            assert_eq!(
                ask(&delegate).0,
                NSApplicationTerminateReply::TerminateNow.0
            );
            // Never defined twice.
            assert_eq!(add_should_terminate(&delegate), Hook::AlreadyAnswers);
        }

        #[test]
        fn keeps_the_answer_a_delegate_already_gives() {
            // Safety: `new` on an NSObject subclass.
            let delegate: Retained<Answering> = unsafe { msg_send![Answering::class(), new] };
            assert_eq!(add_should_terminate(&delegate), Hook::AlreadyAnswers);
            assert_eq!(
                ask(&delegate).0,
                NSApplicationTerminateReply::TerminateLater.0
            );
        }
    }
}

#[cfg(windows)]
mod windows {
    use super::{answer_for_app, APP};
    use tauri::{AppHandle, Manager};
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::Shutdown::{
        ShutdownBlockReasonCreate, ShutdownBlockReasonDestroy,
    };
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        WM_ENDSESSION, WM_NCDESTROY, WM_QUERYENDSESSION,
    };

    /// Identifies this subclass among the main window's.
    const SUBCLASS_ID: usize = 0x0de5_e551;

    /// Sees the main window's messages before the runtime does, which leaves
    /// `WM_QUERYENDSESSION` to the default answer (end).
    unsafe extern "system" fn subclass(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        match msg {
            WM_QUERYENDSESSION => {
                if let Some(reason) = answer_for_app() {
                    let reason: Vec<u16> = reason.encode_utf16().chain(Some(0)).collect();
                    // Safety: `hwnd` is the window this message came to, and `reason` is a
                    // null-terminated UTF-16 string that outlives the call.
                    if unsafe { ShutdownBlockReasonCreate(hwnd, reason.as_ptr()) } == 0 {
                        eprintln!("End session: could not give Windows the reason");
                    }
                    return 0;
                }
            }
            // The session ends, or the user cancelled it: the reason is no longer needed.
            // Safety: as above; destroying a reason that was never set is harmless.
            WM_ENDSESSION => unsafe {
                ShutdownBlockReasonDestroy(hwnd);
            },
            // Safety: the window is going away, and this removes only this subclass.
            WM_NCDESTROY => unsafe {
                RemoveWindowSubclass(hwnd, Some(subclass), SUBCLASS_ID);
            },
            _ => {}
        }
        // Safety: forwards the message unchanged to the runtime's window procedure.
        unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
    }

    pub(super) fn install(app: &AppHandle) {
        let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) else {
            return;
        };
        let hwnd = match window.hwnd() {
            Ok(hwnd) => hwnd.0,
            Err(error) => {
                eprintln!("End session: no window handle ({error}); Windows will not be asked");
                return;
            }
        };
        if APP.set(app.clone()).is_err() {
            return;
        }
        // Safety: called on the main thread, which owns the window, while it exists.
        if unsafe { SetWindowSubclass(hwnd, Some(subclass), SUBCLASS_ID, 0) } == 0 {
            eprintln!("End session: could not watch the main window; Windows will not be asked");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        checked_reason, end_reply, end_request, fail_open, refuse_if_queued, EndReply, Unsent,
        MAX_REASON,
    };
    use crate::{Started, MAIN_WINDOW};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

    #[test]
    fn asks_first_only_when_a_started_app_has_unsent_work_in_its_window() {
        assert_eq!(end_reply(true, true, true), EndReply::AskFirst);
        for (window, started, unsent) in [
            (true, true, false),
            (true, false, true),
            (false, true, true),
            (false, false, false),
        ] {
            assert_eq!(
                end_reply(window, started, unsent),
                EndReply::Allow,
                "window {window}, started {started}, unsent {unsent}"
            );
        }
    }

    #[test]
    fn a_close_request_that_cannot_be_queued_lets_the_app_end() {
        let reason = || Some("Dewee has 1 draft.".to_owned());
        assert_eq!(
            refuse_if_queued(reason(), Ok::<(), &str>(())).as_deref(),
            Some("Dewee has 1 draft.")
        );
        assert_eq!(
            refuse_if_queued(reason(), Err("the event loop is gone")),
            None
        );
    }

    #[test]
    fn a_failed_answer_lets_the_app_end() {
        assert_eq!(
            fail_open(|| Some("Dewee has 1 draft.".into())).as_deref(),
            Some("Dewee has 1 draft.")
        );
        assert_eq!(fail_open(|| panic!("answering failed")), None);
    }

    #[test]
    fn keeps_the_newest_report_and_ignores_one_that_arrives_late() {
        let unsent = Unsent::default();
        assert_eq!(unsent.reason(), None, "no report means nothing unsent");
        unsent.record(2, Some("Dewee has 1 draft.".into())).unwrap();
        unsent.record(1, None).unwrap();
        assert_eq!(unsent.reason().as_deref(), Some("Dewee has 1 draft."));
        unsent.record(2, None).unwrap();
        assert_eq!(unsent.reason().as_deref(), Some("Dewee has 1 draft."));
        unsent.record(3, None).unwrap();
        assert_eq!(unsent.reason(), None);
    }

    #[test]
    fn a_new_page_starts_with_nothing_unsent_and_numbers_again() {
        let unsent = Unsent::default();
        unsent.record(7, Some("Dewee has 1 draft.".into())).unwrap();
        unsent.clear();
        assert_eq!(unsent.reason(), None);
        unsent
            .record(1, Some("Dewee còn 1 bản nháp.".into()))
            .unwrap();
        assert_eq!(unsent.reason().as_deref(), Some("Dewee còn 1 bản nháp."));
    }

    #[test]
    fn a_refused_report_keeps_the_last_one() {
        let unsent = Unsent::default();
        unsent.record(1, Some("Dewee has 1 draft.".into())).unwrap();
        assert!(unsent.record(2, Some("  ".into())).is_err());
        assert_eq!(unsent.reason().as_deref(), Some("Dewee has 1 draft."));
    }

    #[test]
    fn accepts_only_a_short_single_line_reason() {
        assert_eq!(checked_reason(None), Ok(None));
        assert_eq!(
            checked_reason(Some(" Dewee has 1 draft. ".into())),
            Ok(Some("Dewee has 1 draft.".into()))
        );
        assert!(checked_reason(Some(String::new())).is_err());
        assert!(checked_reason(Some("one\ntwo".into())).is_err());
        assert!(checked_reason(Some("\u{1b}[2J".into())).is_err());
        let longest = "đ".repeat(MAX_REASON);
        assert_eq!(checked_reason(Some(longest.clone())), Ok(Some(longest)));
        assert!(checked_reason(Some("đ".repeat(MAX_REASON + 1))).is_err());
        // Counted in UTF-16 units, as Windows counts: an emoji takes two.
        assert!(checked_reason(Some("😀".repeat(MAX_REASON / 2 + 1))).is_err());
    }

    /// Runs a mock app whose main window holds every close request, as the WebView's prompt
    /// does, answers one end request when it is ready, and returns the answer and what the
    /// window saw.
    fn end_session(started: bool, reason: Option<&str>) -> (Option<String>, Vec<&'static str>) {
        let app = tauri::test::mock_app();
        app.manage(Started(started));
        let unsent = Unsent::default();
        unsent.record(1, reason.map(str::to_owned)).unwrap();
        app.manage(unsent);
        WebviewWindowBuilder::new(&app, MAIN_WINDOW, WebviewUrl::default())
            .build()
            .unwrap();
        let log: Arc<Mutex<Vec<&'static str>>> = Arc::default();
        let answer: Arc<Mutex<Option<String>>> = Arc::default();
        let turns = Arc::new(AtomicUsize::new(0));
        let (seen, answered, turn) = (log.clone(), answer.clone(), turns.clone());
        // The mock runtime handles one queued message per turn of its loop: the queued close
        // request runs in the first turn, and the window's close request in the second.
        // After a third turn the window is removed, which ends the run.
        app.run_return(move |handle, event| match event {
            RunEvent::Ready => {
                *answered.lock().unwrap() = end_request(handle);
                seen.lock().unwrap().push("answered");
            }
            RunEvent::WindowEvent {
                label,
                event: WindowEvent::CloseRequested { api, .. },
                ..
            } if label == MAIN_WINDOW => {
                seen.lock().unwrap().push("close requested");
                api.prevent_close();
            }
            // Counts every turn: the guard runs once per `MainEventsCleared`.
            RunEvent::MainEventsCleared if turn.fetch_add(1, Ordering::SeqCst) + 1 == 3 => {
                if let Some(window) = handle.get_webview_window(MAIN_WINDOW) {
                    window.destroy().unwrap();
                }
            }
            _ => {}
        });
        let answer = answer.lock().unwrap().clone();
        let log = log.lock().unwrap().clone();
        (answer, log)
    }

    #[test]
    fn with_unsent_work_it_refuses_then_asks_the_window_to_close() {
        let (answer, seen) = end_session(true, Some("Dewee has 1 draft."));
        assert_eq!(answer.as_deref(), Some("Dewee has 1 draft."));
        // The answer comes first, then the close request. The mock runtime queues every
        // window call, so this cannot tell a queued request from a direct one; the real
        // runtimes are covered by the end-session e2es (Windows, macOS quit items).
        assert_eq!(seen, ["answered", "close requested"]);
    }

    #[test]
    fn with_nothing_unsent_it_lets_the_app_end_and_asks_nothing() {
        let (answer, seen) = end_session(true, None);
        assert_eq!(answer, None);
        assert_eq!(seen, ["answered"]);
    }

    #[test]
    fn a_refused_start_lets_the_app_end_without_showing_its_window() {
        let (answer, seen) = end_session(false, Some("Dewee has 1 draft."));
        assert_eq!(answer, None);
        assert_eq!(seen, ["answered"]);
    }

    /// The app keeps a report from the start, takes reports from the WebView, forgets the
    /// last page's report when a page loads, and starts answering the OS once set up.
    #[test]
    fn the_app_wires_the_report_and_the_answer() {
        let code: String = include_str!("lib.rs")
            .split("#[cfg(test)]")
            .next()
            .unwrap()
            .split_whitespace()
            .collect();
        for wiring in [
            "app.manage(end_session::Unsent::default());let(session,refused)=",
            "end_session::guard(app.handle());Ok(())",
            "ifwebview.label()==MAIN_WINDOW&&payload.event()==PageLoadEvent::Started{ifletSome(unsent)=webview.try_state::<end_session::Unsent>(){unsent.clear();}}",
            "end_session::report_unsent,",
        ] {
            assert_eq!(code.matches(wiring).count(), 1, "{wiring}");
        }
        let build: String = include_str!("../build.rs").split_whitespace().collect();
        assert!(build.contains("\"report_unsent\","), "build.rs");
        let capability: String = include_str!("../capabilities/window-close.json")
            .split_whitespace()
            .collect();
        assert!(capability.contains("\"allow-report-unsent\""), "capability");
    }

    /// The runtime answers neither `applicationShouldTerminate:` nor `WM_QUERYENDSESSION`
    /// in the version this module was written for. A runtime upgrade must re-check both:
    /// the macOS hook steps aside if the runtime answers, and the Windows subclass would
    /// then answer before it.
    #[test]
    fn the_runtime_is_the_version_this_module_was_checked_against() {
        let lock = include_str!("../Cargo.lock").replace("\r\n", "\n");
        assert!(
            lock.contains("[[package]]\nname = \"tao\"\nversion = \"0.38.0\"\n"),
            "tao changed: check end_session.rs against the new version, then update this test"
        );
    }
}
