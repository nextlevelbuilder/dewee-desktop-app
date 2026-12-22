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
//! page cannot hold a logout back. Each page asks the host for an id first (`open_page`);
//! ids only grow, and the host takes reports only from the page that holds the newest one,
//! so a late report from an earlier page never counts. A report the host
//! refuses still counts as unsent work, with a fixed sentence: a bad sentence must not let
//! work be lost. If the WebView stops answering with work reported, the OS still offers a
//! way out (Windows' "Shut down anyway", macOS's Force Quit).
//!
//! Linux asks the app nothing before a logout. There, while the same report holds unsent
//! work, the app asks the desktop to inhibit logouts with the report's sentence
//! (`mod linux`), and releases the inhibit when the report clears. The desktop shows its
//! own screen, not the WebView's prompt: GNOME lists the app and the sentence and counts
//! down 60 seconds, then logs out anyway unless the user cancels. KDE's portal ignores the
//! logout part of the request in Plasma 6.5 and earlier; there, from Plasma 6.0, a Wayland
//! logout asks each window to close, so the WebView's prompt shows (docs/SECURITY.md).

use crate::{request_close, Started, MAIN_WINDOW};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager, Runtime};

/// Longest reason accepted, in UTF-16 units: Windows keeps at most `MAX_STR_BLOCKREASON`
/// (256) including the terminating null.
const MAX_REASON: usize = 255;

/// The reason kept when the WebView's own sentence is refused: work was reported, so it
/// still counts.
const FALLBACK_REASON: &str = "Dewee has unsent work that would be lost.";

/// The refusal of a restart the person asked for while unsent work would be lost
/// (`UNSENT_WORK` in `apps/desktop/src/window-close.ts`).
pub(crate) const UNSENT_WORK: &str = "unsent-work";

/// The WebView's last report of unsent work.
#[derive(Default)]
pub(crate) struct Unsent {
    report: Mutex<Report>,
    /// Called after each change, where the host keeps the OS told of it (Linux).
    changed: OnceLock<Box<dyn Fn() + Send + Sync>>,
}

#[derive(Default)]
struct Report {
    /// The page whose reports are taken (`open_page`); 0 while none is open, from the
    /// moment a page starts loading until the new page opens.
    page: u64,
    /// The last page id given out; ids only grow, so a page that went away never gets its
    /// id back.
    last_page: u64,
    /// The newest report's number within the open page; a lower or equal one arrived late
    /// and is ignored.
    seq: u64,
    /// A sentence the OS may show, in the app's language; none means nothing unsent.
    reason: Option<String>,
}

impl Unsent {
    fn report(&self) -> std::sync::MutexGuard<'_, Report> {
        // A panic while holding the lock leaves a plain value, still usable.
        self.report
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Gives the page that just started its id, newer than any before it, and takes its
    /// reports from now on; it has nothing unsent yet.
    fn open_page(&self) -> u64 {
        let mut report = self.report();
        report.last_page += 1;
        let page = report.last_page;
        report.page = page;
        report.seq = 0;
        report.reason = None;
        drop(report);
        self.notify();
        page
    }

    /// Keeps the report if it comes from the open page and is newer than its last one: a
    /// report from a page that has gone, or that arrived late, is ignored. A refused reason
    /// is kept as the fixed one, and the refusal is returned.
    fn record(&self, page: u64, seq: u64, reason: Option<String>) -> Result<(), String> {
        let (reason, refused) = match checked_reason(reason) {
            Ok(reason) => (reason, None),
            Err(error) => (Some(FALLBACK_REASON.to_owned()), Some(error)),
        };
        let mut report = self.report();
        if page != 0 && page == report.page && seq > report.seq {
            report.seq = seq;
            report.reason = reason;
        }
        drop(report);
        self.notify();
        refused.map_or(Ok(()), Err)
    }

    /// Refuses a restart from inside the app while the open page reports unsent work: it
    /// ends the app without the close prompt. The WebView then asks the person to send or
    /// discard the work first.
    pub(crate) fn allow_restart(&self) -> Result<(), String> {
        if self.report().reason.is_some() {
            return Err(UNSENT_WORK.into());
        }
        Ok(())
    }

    /// A page starts loading: the last page's unsent work is gone with it, and its reports
    /// are no longer taken, even late ones, until the new page opens.
    pub(crate) fn clear(&self) {
        let mut report = self.report();
        report.page = 0;
        report.reason = None;
        drop(report);
        self.notify();
    }

    fn notify(&self) {
        if let Some(changed) = self.changed.get() {
            changed();
        }
    }

    /// Calls `changed` after each change from now on; only the first caller is kept.
    #[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
    fn on_change(&self, changed: impl Fn() + Send + Sync + 'static) {
        if self.changed.set(Box::new(changed)).is_err() {
            eprintln!("End session: something already follows the unsent work");
        }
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

/// A page in the main window starts reporting: it gets an id that only grows across page
/// loads, and sends it with each report (`apps/desktop/src/window-close.ts`).
#[tauri::command]
pub(crate) fn open_page(unsent: tauri::State<'_, Unsent>) -> u64 {
    unsent.open_page()
}

/// The WebView reports whether ending the app now would lose unsent work: `reason` is a
/// short sentence in the app's language, or null when nothing would be lost. `page` is the
/// id `open_page` gave it, and `seq` grows with each of its reports.
#[tauri::command]
pub(crate) fn report_unsent(
    unsent: tauri::State<'_, Unsent>,
    page: u64,
    seq: u64,
    reason: Option<String>,
) -> Result<(), String> {
    unsent.record(page, seq, reason)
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

/// Answers the OS's request to end the app: none lets it end, a reason refuses it. Before
/// it refuses, the main window is brought forward and asked to close, so the WebView's
/// prompt shows. The runtime posts that close request to its event loop, so the prompt
/// opens once the OS has its answer.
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
            refuse_if_asked(reason, request_close(&window))
        }
    }
}

/// Refusing with no prompt to follow would leave the user nothing to answer: if the main
/// window could not be asked to close, the app ends.
fn refuse_if_asked<E: std::fmt::Display>(
    reason: Option<String>,
    asked: Result<(), E>,
) -> Option<String> {
    match asked {
        Ok(()) => reason,
        Err(error) => {
            eprintln!("End session: the main window was not asked to close ({error}); letting the app end");
            None
        }
    }
}

/// A page starts loading in `webview`: in the main window, the last page's unsent work is
/// gone with it.
pub(crate) fn page_started<R: Runtime>(webview: &tauri::Webview<R>) {
    if webview.label() != MAIN_WINDOW {
        return;
    }
    if let Some(unsent) = webview.try_state::<Unsent>() {
        unsent.clear();
    }
}

/// Lets the app end if answering goes wrong: a panic must not cross into the OS, nor keep a
/// logout from happening.
#[cfg_attr(
    not(any(target_os = "macos", windows, target_os = "linux")),
    allow(dead_code)
)]
fn fail_open(answer: impl FnOnce() -> Option<String>) -> Option<String> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(answer)).unwrap_or_else(|_| {
        eprintln!("End session: answering failed; letting the app end");
        None
    })
}

/// Starts answering the OS's requests to end the app where the OS asks (macOS, Windows),
/// and holding a logout back while work is unsent where it does not (Linux).
pub(crate) fn guard(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    macos::install(app);
    #[cfg(windows)]
    windows::install(app);
    #[cfg(target_os = "linux")]
    linux::install(app);
    #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
    let _ = app;
}

/// The sentence to hold a logout back with: the unsent work's, in a started app with its
/// main window, as when the OS asks (`end_reply`); none lets a logout go ahead.
#[cfg(any(target_os = "linux", test))]
fn held_reason<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    let has_main_window = app.get_webview_window(MAIN_WINDOW).is_some();
    let started = app.try_state::<Started>().is_some_and(|state| state.0);
    let reason = app.try_state::<Unsent>().and_then(|unsent| unsent.reason());
    match end_reply(has_main_window, started, reason.is_some()) {
        EndReply::Allow => None,
        EndReply::AskFirst => reason,
    }
}

/// Why a hold could not be taken or released.
#[cfg(any(target_os = "linux", test))]
#[derive(Debug)]
enum HoldError {
    /// Asked and refused; the connection, and every hold on it, is still there.
    Refused(String),
    /// The connection to the desktop is gone, and every hold on it with it.
    Lost(String),
}

#[cfg(any(target_os = "linux", test))]
impl std::fmt::Display for HoldError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(error) => write!(f, "refused: {error}"),
            Self::Lost(error) => write!(f, "connection lost: {error}"),
        }
    }
}

/// Something on the desktop that can hold a logout back for the app (Linux).
#[cfg(any(target_os = "linux", test))]
trait LogoutHold {
    /// What releases a hold.
    type Cookie: Clone;
    /// Holds logouts back, showing `reason`.
    fn inhibit(&mut self, reason: &str) -> Result<Self::Cookie, HoldError>;
    fn uninhibit(&mut self, cookie: Self::Cookie) -> Result<(), HoldError>;
    /// Drops the connection to the desktop, which ends every hold on it; the next call
    /// connects again.
    fn reset(&mut self);
}

/// A logout hold that was granted.
#[cfg(any(target_os = "linux", test))]
#[derive(Debug, PartialEq, Eq)]
struct Held<C> {
    cookie: C,
    reason: String,
}

/// Brings the logout hold in line with `wanted`. A new sentence is held before the old
/// hold is released, so a logout never slips through between them; if the new one is
/// refused, the old one stays, since work is still unsent. A hold that cannot be released
/// is never left behind: the release is tried again, and if it still fails the connection
/// is dropped, which ends every hold on it, and the wanted one is taken again.
#[cfg(any(target_os = "linux", test))]
fn reconcile<H: LogoutHold>(
    held: &mut Option<Held<H::Cookie>>,
    wanted: Option<&str>,
    holder: &mut H,
) {
    if held.as_ref().map(|held| held.reason.as_str()) == wanted {
        return;
    }
    let taken = match wanted {
        None => None,
        Some(reason) => match holder.inhibit(reason) {
            Ok(cookie) => Some(Held {
                cookie,
                reason: reason.to_owned(),
            }),
            Err(HoldError::Refused(error)) => {
                eprintln!("End session: could not hold a logout back: {error}");
                return;
            }
            Err(HoldError::Lost(error)) => {
                // The old hold went with the connection; take the wanted one on a new one.
                eprintln!(
                    "End session: the desktop connection was lost ({error}); connecting again"
                );
                *held = take(holder, reason);
                return;
            }
        },
    };
    let Some(old) = std::mem::replace(held, taken) else {
        return;
    };
    let released = match holder.uninhibit(old.cookie.clone()) {
        // The connection went, and every hold on it, the one just taken too: a release on
        // a new connection would only free a cookie that is already gone. Take the wanted
        // hold again instead.
        Err(HoldError::Lost(error)) => {
            eprintln!("End session: the desktop connection was lost ({error}); connecting again");
            holder.reset();
            *held = wanted.and_then(|reason| take(holder, reason));
            return;
        }
        first => first.or_else(|_| holder.uninhibit(old.cookie)),
    };
    if let Err(error) = released {
        eprintln!(
            "End session: could not release the logout hold ({error}); dropping the connection"
        );
        holder.reset();
        *held = wanted.and_then(|reason| take(holder, reason));
    }
}

/// Takes a hold, or logs why not; the next change tries again.
#[cfg(any(target_os = "linux", test))]
fn take<H: LogoutHold>(holder: &mut H, reason: &str) -> Option<Held<H::Cookie>> {
    match holder.inhibit(reason) {
        Ok(cookie) => Some(Held {
            cookie,
            reason: reason.to_owned(),
        }),
        Err(error) => {
            eprintln!("End session: could not hold a logout back: {error}");
            None
        }
    }
}

/// The desktop file id the app is installed under. GNOME finds the app, and lists it on its
/// log-out screen, by this id: it looks up exactly `{id}.desktop` in the XDG `applications`
/// folders (GNOME Shell's `lookup_heuristic_basename` adds only a few vendor prefixes).
///
/// The .deb and .rpm install `usr/share/applications/{productName}.desktop` (tauri-bundler
/// 2.13, `bundle/linux/freedesktop`). The AppImage keeps that file inside itself; the tools
/// that integrate an AppImage (AppImageLauncher, appimaged, Gear Lever) copy it under a
/// name of their own, such as `appimagekit_<hash>-Dewee.desktop`, with `Exec` running the
/// AppImage. So for an AppImage (`appimage`, the path its runtime puts in `APPIMAGE`), the
/// id is that copy's, found by its `Exec`; with none, GNOME counts down without listing the
/// app, whatever id is sent.
#[cfg(any(target_os = "linux", test))]
fn desktop_id(
    package: &tauri::PackageInfo,
    appimage: Option<&std::path::Path>,
    exe: Option<&std::path::Path>,
    data_dirs: &[std::path::PathBuf],
) -> String {
    appimage
        .filter(|_| exe.is_some_and(runs_from_an_appimage))
        .and_then(|appimage| integrated_id(appimage, data_dirs))
        .unwrap_or_else(|| package.name.clone())
}

/// Whether this program runs from an AppImage: the runtime mounts it under a folder named
/// `.mount_<name>` (or extracts it under `appimage_extracted_<hash>` when FUSE is missing).
/// `APPIMAGE` is inherited by whatever such an app starts, so a .deb or .rpm install started
/// from an AppImage would otherwise take the AppImage's desktop file.
#[cfg(any(target_os = "linux", test))]
fn runs_from_an_appimage(exe: &std::path::Path) -> bool {
    exe.ancestors().skip(1).any(|folder| {
        folder
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| {
                name.starts_with(".mount_") || name.starts_with("appimage_extracted_")
            })
    })
}

/// Entries read from one `applications` folder; a folder with more is skipped.
#[cfg(any(target_os = "linux", test))]
const MAX_DESKTOP_ENTRIES: usize = 4096;

/// Bytes read from one desktop file; a larger file is skipped.
#[cfg(any(target_os = "linux", test))]
const MAX_DESKTOP_FILE: u64 = 64 * 1024;

/// The id of the first desktop file, in XDG order and then by name, directly in an
/// `applications` folder, whose entry runs `appimage`: its `Exec` program, unquoted, is
/// exactly that path. These folders are the user's to write, so on any doubt there is no
/// id: a folder too large to read whole is skipped, a file too large is skipped, and a
/// match whose name is not a plain desktop file id (`valid_desktop_id`) ends the search.
#[cfg(any(target_os = "linux", test))]
fn integrated_id(appimage: &std::path::Path, data_dirs: &[std::path::PathBuf]) -> Option<String> {
    use std::io::Read;
    let found = data_dirs.iter().find_map(|dir| {
        let mut files: Vec<_> = std::fs::read_dir(dir.join("applications"))
            .ok()?
            .take(MAX_DESKTOP_ENTRIES + 1)
            .filter_map(|entry| Some(entry.ok()?.path()))
            .collect();
        if files.len() > MAX_DESKTOP_ENTRIES {
            return None;
        }
        files.retain(|path| path.extension().is_some_and(|ext| ext == "desktop"));
        files.sort();
        files.into_iter().find(|path| {
            // Regular files only, links followed: opening a FIFO would wait for a writer.
            if !std::fs::metadata(path).is_ok_and(|meta| meta.is_file()) {
                return false;
            }
            let Ok(file) = std::fs::File::open(path) else {
                return false;
            };
            let mut text = String::new();
            let read = file.take(MAX_DESKTOP_FILE + 1).read_to_string(&mut text);
            read.is_ok_and(|bytes| bytes as u64 <= MAX_DESKTOP_FILE)
                && exec_program(&text)
                    .is_some_and(|program| std::path::Path::new(&program) == appimage)
        })
    })?;
    let name = found.file_name()?.to_str()?;
    let id = name.strip_suffix(".desktop")?;
    valid_desktop_id(name).then(|| id.to_owned())
}

/// A file name GNOME can look up as a desktop file id, and safe to send on: ASCII letters,
/// digits, `-`, `_`, `.` and spaces, not starting with `.`, `-` or a space, ending in
/// `.desktop`, at most 255 bytes (a file name's limit).
#[cfg(any(target_os = "linux", test))]
fn valid_desktop_id(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".desktop") else {
        return false;
    };
    name.len() <= 255
        && !stem.is_empty()
        && !stem.starts_with(['.', '-', ' '])
        && stem
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ' '))
}

/// The program a desktop file's `[Desktop Entry]` runs: the first argument of its `Exec`,
/// unescaped as the Desktop Entry Specification says (string escapes, then quoting).
#[cfg(any(target_os = "linux", test))]
fn exec_program(text: &str) -> Option<String> {
    let mut in_entry = false;
    let value = text.lines().find_map(|line| {
        let line = line.trim();
        if line.starts_with('[') {
            in_entry = line == "[Desktop Entry]";
            return None;
        }
        let value = line.strip_prefix("Exec")?.trim_start().strip_prefix('=')?;
        in_entry.then_some(value)
    })?;
    // String escapes: `\s`, `\n`, `\t`, `\r` and `\\`.
    let mut unescaped = String::new();
    let mut chars = value.trim().chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            unescaped.push(c);
            continue;
        }
        match chars.next() {
            Some('s') => unescaped.push(' '),
            Some('n') => unescaped.push('\n'),
            Some('t') => unescaped.push('\t'),
            Some('r') => unescaped.push('\r'),
            Some('\\') => unescaped.push('\\'),
            Some(other) => {
                unescaped.push('\\');
                unescaped.push(other);
            }
            None => unescaped.push('\\'),
        }
    }
    // The first argument: quoted, with `\"`, `\``, `\$` and `\\` escaped inside, or up to a
    // space.
    let mut chars = unescaped.chars();
    let mut program = String::new();
    match chars.next()? {
        '"' => loop {
            match chars.next()? {
                '"' => break,
                '\\' => program.push(chars.next()?),
                c => program.push(c),
            }
        },
        first => {
            program.push(first);
            program.extend(chars.take_while(|c| *c != ' '));
        }
    }
    Some(program)
}

/// The folders the XDG Base Directory Specification searches for data, most important
/// first: `$XDG_DATA_HOME` (else `~/.local/share`), then `$XDG_DATA_DIRS` (else
/// `/usr/local/share:/usr/share`). Empty values count as unset, and relative paths are
/// ignored, as the specification says.
#[cfg(any(target_os = "linux", test))]
fn xdg_data_dirs(
    home: Option<&std::ffi::OsStr>,
    data_home: Option<&std::ffi::OsStr>,
    data_dirs: Option<&std::ffi::OsStr>,
) -> Vec<std::path::PathBuf> {
    use std::path::{Path, PathBuf};
    fn set(value: Option<&std::ffi::OsStr>) -> Option<&std::ffi::OsStr> {
        value.filter(|value| !value.is_empty())
    }
    let absolute = |path: PathBuf| path.is_absolute().then_some(path);
    let mut dirs = Vec::new();
    let home_data = match set(data_home) {
        Some(data_home) => absolute(PathBuf::from(data_home)),
        None => set(home).and_then(|home| absolute(Path::new(home).join(".local/share"))),
    };
    dirs.extend(home_data);
    match set(data_dirs) {
        Some(data_dirs) => dirs.extend(std::env::split_paths(data_dirs).filter_map(absolute)),
        None => dirs.extend(["/usr/local/share", "/usr/share"].map(PathBuf::from)),
    }
    dirs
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
        if answers {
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
                // Nothing to keep: a reason left from an earlier refusal must not stay with
                // Windows.
                // Safety: as above; destroying a reason that was never set is harmless.
                unsafe {
                    ShutdownBlockReasonDestroy(hwnd);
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

/// Linux asks the app nothing before a logout, so the app tells the desktop instead, over
/// D-Bus. Like a GTK application's logout inhibit (`gtk_application_inhibit`), it asks
/// GNOME's session manager, else Xfce's; then the desktop portal's Inhibit. A portal may
/// grant that and still ignore the logout part, as KDE's does up to Plasma 6.5. GNOME finds the app by its installed desktop file
/// (`desktop_id`) and lists it with its sentence on its "Log Out" screen, which logs out
/// anyway when its 60-second countdown runs out or the user goes ahead. A hold ends with
/// the app's bus
/// connection, so a crash cannot keep it. The calls are made from a thread of their own,
/// never the main thread.
#[cfg(target_os = "linux")]
mod linux {
    use super::{
        desktop_id, fail_open, held_reason, reconcile, xdg_data_dirs, HoldError, LogoutHold, Unsent,
    };
    use std::collections::HashMap;
    use std::sync::mpsc;
    use std::time::Duration;
    use tauri::{AppHandle, Manager};
    use zbus::blocking::{connection::Builder, Connection};
    use zbus::zvariant::{OwnedObjectPath, Value};

    /// The session managers GTK asks, in its order: (bus name, object path, interface).
    const MANAGERS: [(&str, &str, &str); 2] = [
        (
            "org.gnome.SessionManager",
            "/org/gnome/SessionManager",
            "org.gnome.SessionManager",
        ),
        (
            "org.xfce.SessionManager",
            "/org/xfce/SessionManager",
            "org.xfce.Session.Manager",
        ),
    ];

    const PORTAL: &str = "org.freedesktop.portal.Desktop";

    /// How long a call waits for the desktop to answer: GDBus's default, which GTK's own
    /// inhibit gets. zbus waits forever by default, so a desktop that stops answering would
    /// stall the worker, and every later change with it. A call that times out counts as a
    /// lost connection: it is dropped and made again.
    const METHOD_TIMEOUT: Duration = Duration::from_secs(25);

    /// Where a new connection comes from: the session bus, or a stand-in in tests.
    type Open = Box<dyn FnMut() -> zbus::Result<Builder<'static>> + Send>;

    /// `GTK_APPLICATION_INHIBIT_LOGOUT`, which the portal shares.
    const INHIBIT_LOGOUT: u32 = 1;

    /// A granted hold: a session manager's cookie, or the portal's request object.
    #[derive(Clone)]
    pub(super) enum Cookie {
        Manager { index: usize, cookie: u32 },
        Portal(OwnedObjectPath),
    }

    struct Bus {
        app_id: String,
        connection: Option<Connection>,
        open: Open,
        timeout: Duration,
    }

    impl Bus {
        /// The app's connection to the session bus, made on the first call.
        fn new(app_id: String) -> Self {
            Self {
                app_id,
                connection: None,
                open: Box::new(Builder::session),
                timeout: METHOD_TIMEOUT,
            }
        }

        fn connection(&mut self) -> Result<Connection, HoldError> {
            if let Some(connection) = &self.connection {
                return Ok(connection.clone());
            }
            let timeout = self.timeout;
            let connection = (self.open)()
                .and_then(|builder| builder.method_timeout(timeout).build())
                .map_err(|error| HoldError::Lost(format!("no session bus: {error}")))?;
            self.connection = Some(connection.clone());
            Ok(connection)
        }

        /// A call's error: the far side answered with an error (refused), or the connection
        /// failed, in which case it is dropped and the next call connects again.
        fn failed(&mut self, name: &str, error: zbus::Error) -> HoldError {
            match error {
                zbus::Error::MethodError(..) | zbus::Error::FDO(_) => {
                    HoldError::Refused(format!("{name}: {error}"))
                }
                _ => {
                    self.reset();
                    HoldError::Lost(format!("{name}: {error}"))
                }
            }
        }
    }

    impl LogoutHold for Bus {
        type Cookie = Cookie;

        fn inhibit(&mut self, reason: &str) -> Result<Cookie, HoldError> {
            let connection = self.connection()?;
            let mut refused = Vec::new();
            for (index, (name, path, interface)) in MANAGERS.into_iter().enumerate() {
                // No window id: GTK sends 0 on Wayland too.
                let body = (self.app_id.as_str(), 0u32, reason, INHIBIT_LOGOUT);
                match connection.call_method(Some(name), path, Some(interface), "Inhibit", &body) {
                    Ok(reply) => {
                        let cookie: u32 = reply.body().deserialize().map_err(|error| {
                            HoldError::Refused(format!("{name} answered oddly: {error}"))
                        })?;
                        if cookie == 0 {
                            return Err(HoldError::Refused(format!("{name} refused the hold")));
                        }
                        return Ok(Cookie::Manager { index, cookie });
                    }
                    Err(error) => match self.failed(name, error) {
                        HoldError::Refused(error) => refused.push(error),
                        lost => return Err(lost),
                    },
                }
            }
            let options = HashMap::from([("reason", Value::from(reason))]);
            match connection.call_method(
                Some(PORTAL),
                "/org/freedesktop/portal/desktop",
                Some("org.freedesktop.portal.Inhibit"),
                "Inhibit",
                &("", INHIBIT_LOGOUT, options),
            ) {
                Ok(reply) => {
                    let request: OwnedObjectPath = reply.body().deserialize().map_err(|error| {
                        HoldError::Refused(format!("the portal answered oddly: {error}"))
                    })?;
                    Ok(Cookie::Portal(request))
                }
                Err(error) => match self.failed(PORTAL, error) {
                    HoldError::Refused(error) => {
                        refused.push(error);
                        Err(HoldError::Refused(refused.join("; ")))
                    }
                    lost => Err(lost),
                },
            }
        }

        fn uninhibit(&mut self, cookie: Cookie) -> Result<(), HoldError> {
            let connection = self.connection()?;
            let (name, sent) = match cookie {
                Cookie::Manager { index, cookie } => {
                    let (name, path, interface) = MANAGERS[index];
                    (
                        name,
                        connection.call_method(
                            Some(name),
                            path,
                            Some(interface),
                            "Uninhibit",
                            &(cookie,),
                        ),
                    )
                }
                Cookie::Portal(request) => (
                    PORTAL,
                    connection.call_method(
                        Some(PORTAL),
                        request.as_str(),
                        Some("org.freedesktop.portal.Request"),
                        "Close",
                        &(),
                    ),
                ),
            };
            sent.map(drop).map_err(|error| self.failed(name, error))
        }

        fn reset(&mut self) {
            if let Some(connection) = self.connection.take() {
                if let Err(error) = connection.close() {
                    eprintln!("End session: closing the desktop connection failed: {error}");
                }
            }
        }
    }

    /// The app id the inhibit names, from this process's environment (`desktop_id`).
    // The app's one run-time environment read: clippy.toml refuses these reads everywhere
    // else, and tests/build_target.rs checks that only these four variables are read.
    #[allow(clippy::disallowed_methods)]
    fn app_id(package: &tauri::PackageInfo) -> String {
        use std::env::var_os;
        // Read here only, to pick this id: the AppImage runtime's path to the AppImage, and
        // the XDG data folders. The build's identity and its Dewee Cloud target never come
        // from the environment (tests/build_target.rs).
        let appimage = var_os("APPIMAGE")
            .map(std::path::PathBuf::from)
            .filter(|path| path.is_absolute());
        let dirs = xdg_data_dirs(
            var_os("HOME").as_deref(),
            var_os("XDG_DATA_HOME").as_deref(),
            var_os("XDG_DATA_DIRS").as_deref(),
        );
        // The running program's own path (`/proc/self/exe`), not the environment.
        let exe = std::env::current_exe().ok();
        let id = desktop_id(package, appimage.as_deref(), exe.as_deref(), &dirs);
        // No paths: they name the user's home folder.
        if appimage.is_some() {
            if id == package.name {
                eprintln!(
                    "End session: no desktop file runs this AppImage, so GNOME's log-out \
                     screen will not name the app"
                );
            } else {
                eprintln!("End session: this AppImage is named by its desktop file {id}");
            }
        }
        id
    }

    pub(super) fn install(app: &AppHandle) {
        let Some(unsent) = app.try_state::<Unsent>() else {
            return;
        };
        let (wake, woken) = mpsc::channel::<()>();
        let watched = app.clone();
        let package = app.package_info().clone();
        let spawned = std::thread::Builder::new()
            .name("logout-hold".into())
            .spawn(move || {
                // Reads the user's folders, so not on the thread that installs it.
                let mut bus = Bus::new(app_id(&package));
                let mut held = None;
                while woken.recv().is_ok() {
                    // Only the latest state matters.
                    while woken.try_recv().is_ok() {}
                    let wanted = fail_open(|| held_reason(&watched));
                    reconcile(&mut held, wanted.as_deref(), &mut bus);
                }
            });
        match spawned {
            Ok(_) => unsent.on_change(move || {
                let _ = wake.send(());
            }),
            Err(error) => eprintln!("End session: a logout cannot be held back: {error}"),
        }
    }

    #[cfg(test)]
    mod tests {
        use super::{Builder, Bus, HoldError, LogoutHold, METHOD_TIMEOUT};
        use std::os::unix::net::UnixStream;
        use std::time::Duration;

        #[test]
        fn a_desktop_that_never_answers_times_out_and_the_connection_is_dropped() {
            assert_eq!(METHOD_TIMEOUT, Duration::from_secs(25), "GDBus's default");
            // A peer that completes the handshake and then answers nothing: it serves no
            // objects, so zbus never replies to a call on its side.
            let (ours, theirs) = UnixStream::pair().expect("a socket pair");
            // `unix_stream` is deprecated only for builds with zbus's `tokio` feature, which
            // this tree does not enable.
            #[allow(deprecated)]
            let desktop = std::thread::spawn(move || {
                Builder::unix_stream(theirs)
                    .server(zbus::Guid::generate())
                    .and_then(|builder| builder.p2p().build())
            });
            // The app's own bus, with the timeout it is made with, connecting to the peer
            // instead of the session bus. The timeout is shortened only after it is checked.
            let mut bus = Bus::new("Dewee".into());
            assert_eq!(
                bus.timeout, METHOD_TIMEOUT,
                "the app's bus waits GDBus's default"
            );
            assert!(bus.connection.is_none(), "connected on the first call");
            bus.timeout = Duration::from_millis(300);
            let mut ours = Some(ours);
            let opened = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let used = opened.clone();
            bus.open = Box::new(move || {
                used.store(true, std::sync::atomic::Ordering::SeqCst);
                let ours = ours.take().ok_or(zbus::Error::Unsupported)?;
                #[allow(deprecated)]
                let builder = Builder::unix_stream(ours).p2p();
                Ok(builder)
            });
            // The call runs on its own thread, so a call that never times out fails the test
            // instead of stalling it.
            let (done, outcome) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let error = bus.inhibit("Dewee has 1 draft.").err();
                let _ = done.send((error, bus.connection.is_none()));
            });
            let (error, dropped) = outcome
                .recv_timeout(Duration::from_secs(10))
                .expect("the call timed out instead of waiting for an answer forever");
            let error = error.expect("no answer, no hold");
            // The call went to the stand-in, not to a session bus (none on CI, which would
            // fail at once as a lost connection), and it ended by timing out.
            assert!(
                opened.load(std::sync::atomic::Ordering::SeqCst),
                "the bus connected through its own `open`"
            );
            assert!(
                matches!(&error, HoldError::Lost(message) if message.ends_with("I/O error: timed out")),
                "a timeout, not another lost connection: {error}"
            );
            assert!(dropped, "the connection is dropped");
            let desktop = desktop.join().expect("the peer thread").expect("the peer");
            drop(desktop);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        checked_reason, desktop_id, end_reply, end_request, exec_program, fail_open, held_reason,
        open_page, page_started, reconcile, refuse_if_asked, report_unsent, runs_from_an_appimage,
        valid_desktop_id, xdg_data_dirs, EndReply, Held, HoldError, LogoutHold, Unsent,
        FALLBACK_REASON, MAX_DESKTOP_ENTRIES, MAX_DESKTOP_FILE, MAX_REASON,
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
    fn a_close_request_that_could_not_be_sent_lets_the_app_end() {
        let reason = || Some("Dewee has 1 draft.".to_owned());
        assert_eq!(
            refuse_if_asked(reason(), Ok::<(), &str>(())).as_deref(),
            Some("Dewee has 1 draft.")
        );
        assert_eq!(
            refuse_if_asked(reason(), Err("the event loop is gone")),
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
        let page = unsent.open_page();
        assert_eq!(unsent.reason(), None, "no report means nothing unsent");
        unsent
            .record(page, 2, Some("Dewee has 1 draft.".into()))
            .unwrap();
        unsent.record(page, 1, None).unwrap();
        assert_eq!(unsent.reason().as_deref(), Some("Dewee has 1 draft."));
        unsent.record(page, 2, None).unwrap();
        assert_eq!(unsent.reason().as_deref(), Some("Dewee has 1 draft."));
        unsent.record(page, 3, None).unwrap();
        assert_eq!(unsent.reason(), None);
    }

    #[test]
    fn a_new_page_starts_with_nothing_unsent_and_a_late_report_from_the_last_one_is_ignored() {
        let unsent = Unsent::default();
        let old = unsent.open_page();
        unsent
            .record(old, 1, Some("Dewee has 1 draft that would be lost.".into()))
            .unwrap();
        // The next page starts loading.
        unsent.clear();
        assert_eq!(unsent.reason(), None);
        // A report the old page sent before it went away arrives now, before the new page
        // has opened, numbered higher than any the old page sent before.
        unsent
            .record(
                old,
                7,
                Some("Dewee has 2 drafts that would be lost.".into()),
            )
            .unwrap();
        assert_eq!(unsent.reason(), None);
        let new = unsent.open_page();
        assert!(new > old, "page ids only grow");
        unsent
            .record(new, 1, Some("Dewee còn 1 bản nháp.".into()))
            .unwrap();
        // Another late one from the old page, after the new page reported.
        unsent.record(old, 8, None).unwrap();
        assert_eq!(unsent.reason().as_deref(), Some("Dewee còn 1 bản nháp."));
        // A page that never opened is not taken either.
        unsent.record(0, 9, None).unwrap();
        assert_eq!(unsent.reason().as_deref(), Some("Dewee còn 1 bản nháp."));
    }

    #[test]
    fn a_refused_report_still_counts_as_unsent_work() {
        let unsent = Unsent::default();
        let page = unsent.open_page();
        unsent.record(page, 1, None).unwrap();
        assert!(unsent.record(page, 2, Some("  ".into())).is_err());
        assert_eq!(unsent.reason().as_deref(), Some(FALLBACK_REASON));
        assert!(unsent
            .record(page, 3, Some("x".repeat(MAX_REASON + 1)))
            .is_err());
        assert_eq!(unsent.reason().as_deref(), Some(FALLBACK_REASON));
        // Late and refused: still ignored.
        unsent.record(page, 5, None).unwrap();
        assert!(unsent.record(page, 4, Some("\n".into())).is_err());
        assert_eq!(unsent.reason(), None);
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
        let page = unsent.open_page();
        unsent.record(page, 1, reason.map(str::to_owned)).unwrap();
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

    /// The WebView's commands, called as the WebView calls them (`apps/desktop/src/window-close.ts`).
    #[test]
    fn the_commands_take_the_webviews_reports() {
        let app = tauri::test::mock_builder()
            .invoke_handler(tauri::generate_handler![open_page, report_unsent])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        app.manage(Unsent::default());
        let webview = WebviewWindowBuilder::new(&app, MAIN_WINDOW, WebviewUrl::default())
            .build()
            .unwrap();
        let call = |cmd: &str, body: serde_json::Value| {
            tauri::test::get_ipc_response(
                &webview,
                tauri::webview::InvokeRequest {
                    cmd: cmd.into(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    // The app's own origin, which differs by platform.
                    url: webview.url().unwrap(),
                    body: tauri::ipc::InvokeBody::Json(body),
                    headers: Default::default(),
                    invoke_key: tauri::test::INVOKE_KEY.to_string(),
                },
            )
        };
        let open = || {
            call("open_page", serde_json::json!({}))
                .unwrap()
                .deserialize::<u64>()
                .unwrap()
        };
        let reason = || app.state::<Unsent>().reason();
        let page = open();
        let sent = call(
            "report_unsent",
            serde_json::json!({ "page": page, "seq": 1, "reason": "Dewee has 1 draft." }),
        );
        assert!(sent.is_ok(), "{sent:?}");
        assert_eq!(reason().as_deref(), Some("Dewee has 1 draft."));
        let sent = call(
            "report_unsent",
            serde_json::json!({ "page": page, "seq": 2, "reason": null }),
        );
        assert!(sent.is_ok(), "{sent:?}");
        assert_eq!(reason(), None);
        assert!(call(
            "report_unsent",
            serde_json::json!({ "page": page, "seq": 3, "reason": "" })
        )
        .is_err());
        assert_eq!(reason().as_deref(), Some(FALLBACK_REASON));
        // The next page gets a newer id, and the last page's reports stop counting.
        let next = open();
        assert!(next > page);
        assert_eq!(reason(), None);
        let sent = call(
            "report_unsent",
            serde_json::json!({ "page": page, "seq": 4, "reason": "Dewee has 1 draft." }),
        );
        assert!(sent.is_ok(), "{sent:?}");
        assert_eq!(reason(), None);
    }

    /// A desktop that keeps the holds of its one connection, and can refuse, fail a release
    /// or lose the connection.
    #[derive(Default)]
    struct Desktop {
        calls: Vec<String>,
        next: u32,
        /// The holds on the current connection: (cookie, sentence).
        holds: Vec<(u32, String)>,
        refuse_next: bool,
        lose_next: bool,
        failing_releases: usize,
        lose_on_release: bool,
    }

    impl Desktop {
        fn sentences(&self) -> Vec<&str> {
            self.holds
                .iter()
                .map(|(_, reason)| reason.as_str())
                .collect()
        }
    }

    impl LogoutHold for Desktop {
        type Cookie = u32;

        fn inhibit(&mut self, reason: &str) -> Result<u32, HoldError> {
            self.calls.push(format!("inhibit {reason}"));
            if std::mem::take(&mut self.refuse_next) {
                return Err(HoldError::Refused("no session manager".into()));
            }
            if std::mem::take(&mut self.lose_next) {
                self.reset();
                return Err(HoldError::Lost("the bus went away".into()));
            }
            self.next += 1;
            self.holds.push((self.next, reason.to_owned()));
            Ok(self.next)
        }

        fn uninhibit(&mut self, cookie: u32) -> Result<(), HoldError> {
            self.calls.push(format!("uninhibit {cookie}"));
            if std::mem::take(&mut self.lose_on_release) {
                self.reset();
                return Err(HoldError::Lost("the bus went away".into()));
            }
            if self.failing_releases > 0 {
                self.failing_releases -= 1;
                return Err(HoldError::Refused("no such hold".into()));
            }
            self.holds.retain(|(held, _)| *held != cookie);
            Ok(())
        }

        fn reset(&mut self) {
            self.calls.push("reset".into());
            self.holds.clear();
        }
    }

    #[test]
    fn holds_a_logout_while_work_is_unsent_and_releases_it_after() {
        let (mut desktop, mut held) = (Desktop::default(), None);
        reconcile(&mut held, None, &mut desktop);
        assert!(desktop.calls.is_empty(), "nothing unsent, nothing held");
        reconcile(&mut held, Some("Dewee has 1 draft."), &mut desktop);
        reconcile(&mut held, Some("Dewee has 1 draft."), &mut desktop);
        assert_eq!(
            held,
            Some(Held {
                cookie: 1,
                reason: "Dewee has 1 draft.".into()
            })
        );
        // A new sentence is held before the old hold goes.
        reconcile(&mut held, Some("Dewee has 2 drafts."), &mut desktop);
        assert_eq!(desktop.sentences(), ["Dewee has 2 drafts."]);
        reconcile(&mut held, None, &mut desktop);
        assert_eq!(held, None);
        assert!(desktop.holds.is_empty());
        assert_eq!(
            desktop.calls,
            [
                "inhibit Dewee has 1 draft.",
                "inhibit Dewee has 2 drafts.",
                "uninhibit 1",
                "uninhibit 2"
            ]
        );
    }

    #[test]
    fn a_refused_hold_keeps_the_last_one_and_is_tried_again() {
        let mut desktop = Desktop::default();
        let mut held = None;
        desktop.refuse_next = true;
        reconcile(&mut held, Some("Dewee has 1 draft."), &mut desktop);
        assert_eq!(held, None, "a refused hold is not counted as held");
        reconcile(&mut held, Some("Dewee has 1 draft."), &mut desktop);
        assert_eq!(
            held.as_ref().map(|held| held.cookie),
            Some(1),
            "tried again"
        );
        desktop.refuse_next = true;
        reconcile(&mut held, Some("Dewee has 2 drafts."), &mut desktop);
        assert_eq!(
            held.as_ref().map(|held| held.cookie),
            Some(1),
            "a refused new sentence keeps the last hold"
        );
        assert_eq!(desktop.sentences(), ["Dewee has 1 draft."]);
    }

    #[test]
    fn a_release_that_fails_is_tried_again_then_the_connection_is_dropped() {
        // It fails once, then succeeds: no stray hold, and the connection is kept.
        let (mut desktop, mut held) = (Desktop::default(), None);
        reconcile(&mut held, Some("Dewee has 1 draft."), &mut desktop);
        desktop.failing_releases = 1;
        reconcile(&mut held, None, &mut desktop);
        assert_eq!(held, None);
        assert!(desktop.holds.is_empty(), "{:?}", desktop.holds);
        assert!(!desktop.calls.contains(&"reset".to_owned()));

        // It keeps failing with nothing unsent: the connection goes, and every hold with it.
        let (mut desktop, mut held) = (Desktop::default(), None);
        reconcile(&mut held, Some("Dewee has 1 draft."), &mut desktop);
        desktop.failing_releases = 2;
        reconcile(&mut held, None, &mut desktop);
        assert_eq!(held, None);
        assert!(
            desktop.holds.is_empty(),
            "no stray hold: {:?}",
            desktop.holds
        );

        // It keeps failing on a new sentence: after the reset, the new sentence is held again.
        let (mut desktop, mut held) = (Desktop::default(), None);
        reconcile(&mut held, Some("Dewee has 1 draft."), &mut desktop);
        desktop.failing_releases = 2;
        reconcile(&mut held, Some("Dewee has 2 drafts."), &mut desktop);
        assert_eq!(desktop.sentences(), ["Dewee has 2 drafts."]);
        assert_eq!(
            held.as_ref().map(|held| held.reason.as_str()),
            Some("Dewee has 2 drafts.")
        );
    }

    #[test]
    fn a_lost_connection_is_made_again_on_the_next_change() {
        let (mut desktop, mut held) = (Desktop::default(), None);
        reconcile(&mut held, Some("Dewee has 1 draft."), &mut desktop);
        // The bus goes away while the sentence changes; the hold is taken on a new connection.
        desktop.lose_next = true;
        reconcile(&mut held, Some("Dewee has 2 drafts."), &mut desktop);
        assert_eq!(desktop.sentences(), ["Dewee has 2 drafts."]);
        assert_eq!(
            held.as_ref().map(|held| held.reason.as_str()),
            Some("Dewee has 2 drafts.")
        );
        // Lost before the first hold: it is taken on a new connection too.
        let (mut desktop, mut held) = (Desktop::default(), None);
        desktop.lose_next = true;
        reconcile(&mut held, Some("Dewee has 1 draft."), &mut desktop);
        assert_eq!(
            held.as_ref().map(|held| held.reason.as_str()),
            Some("Dewee has 1 draft.")
        );
        assert_eq!(desktop.sentences(), ["Dewee has 1 draft."]);
    }

    #[test]
    fn a_release_on_a_lost_connection_takes_the_hold_again_rather_than_retrying() {
        let (mut desktop, mut held) = (Desktop::default(), None);
        reconcile(&mut held, Some("Dewee has 1 draft."), &mut desktop);
        // The new sentence is taken, then the connection goes while the old one is released:
        // both holds went with it, so the new sentence is taken again on a new connection.
        desktop.lose_on_release = true;
        reconcile(&mut held, Some("Dewee has 2 drafts."), &mut desktop);
        assert_eq!(desktop.sentences(), ["Dewee has 2 drafts."]);
        let cookie = held.as_ref().map(|held| held.cookie);
        assert!(
            desktop.holds.iter().any(|(held, _)| Some(*held) == cookie),
            "the kept cookie {cookie:?} is a live hold: {:?}",
            desktop.holds
        );
        assert_eq!(
            desktop
                .calls
                .iter()
                .filter(|call| call.starts_with("uninhibit"))
                .count(),
            1,
            "no release on the new connection: {:?}",
            desktop.calls
        );
        // The same sentence again holds without a new call.
        let calls = desktop.calls.len();
        reconcile(&mut held, Some("Dewee has 2 drafts."), &mut desktop);
        assert_eq!(desktop.calls.len(), calls);

        // Lost while releasing with nothing unsent: nothing is held, and nothing is taken.
        let (mut desktop, mut held) = (Desktop::default(), None);
        reconcile(&mut held, Some("Dewee has 1 draft."), &mut desktop);
        desktop.lose_on_release = true;
        reconcile(&mut held, None, &mut desktop);
        assert_eq!(held, None);
        assert!(desktop.holds.is_empty(), "{:?}", desktop.holds);
    }

    #[test]
    fn a_page_reload_releases_the_hold_its_page_took() {
        let app = tauri::test::mock_app();
        app.manage(Started(true));
        app.manage(Unsent::default());
        let main = WebviewWindowBuilder::new(&app, MAIN_WINDOW, WebviewUrl::default())
            .build()
            .unwrap();
        let unsent = app.state::<Unsent>();
        let (mut desktop, mut held) = (Desktop::default(), None);
        let page = unsent.open_page();
        unsent
            .record(page, 1, Some("Dewee has 1 draft.".into()))
            .unwrap();
        reconcile(
            &mut held,
            held_reason(app.handle()).as_deref(),
            &mut desktop,
        );
        assert_eq!(desktop.sentences(), ["Dewee has 1 draft."]);
        // The page reloads: as the host's worker does on the change it is told of.
        page_started(main.as_ref());
        reconcile(
            &mut held,
            held_reason(app.handle()).as_deref(),
            &mut desktop,
        );
        assert!(desktop.holds.is_empty(), "{:?}", desktop.holds);
        // A late report from the reloaded page does not take it back.
        unsent
            .record(page, 2, Some("Dewee has 1 draft.".into()))
            .unwrap();
        reconcile(
            &mut held,
            held_reason(app.handle()).as_deref(),
            &mut desktop,
        );
        assert!(desktop.holds.is_empty(), "{:?}", desktop.holds);
    }

    /// GNOME lists the app on its log-out screen only if the hold's app id names its
    /// installed desktop file, which the bundle names after the product name.
    #[test]
    fn the_hold_names_the_installed_desktop_file() {
        let product = |config: &str| {
            let text = std::fs::read_to_string(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(config),
            )
            .unwrap();
            let json: serde_json::Value = serde_json::from_str(&text).unwrap();
            json["productName"].as_str().unwrap().to_owned()
        };
        let package = |name: String| tauri::PackageInfo {
            name,
            version: "0.0.0".parse().unwrap(),
            authors: "",
            description: "",
            crate_name: "dewee-desktop",
        };
        assert_eq!(
            desktop_id(&package(product("tauri.conf.json")), None, None, &[]),
            "Dewee"
        );
        assert_eq!(
            desktop_id(&package(product("tauri.beta.conf.json")), None, None, &[]),
            "Dewee Beta"
        );
        // The bundler that names the desktop file this way; a CLI upgrade forces a review.
        let lock = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../pnpm-lock.yaml"),
        )
        .unwrap();
        assert!(
            lock.contains("'@tauri-apps/cli@2.13.0':"),
            "@tauri-apps/cli changed: check how its bundler names the Linux desktop file"
        );
    }

    /// The app's own path when it runs from a mounted AppImage.
    fn mounted() -> Option<&'static std::path::Path> {
        Some(std::path::Path::new(
            "/tmp/.mount_Dewee1a2b3c/usr/bin/dewee-desktop",
        ))
    }

    /// A fresh folder of its own under the system's temporary folder, removed on drop.
    struct Scratch(std::path::PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir()
                .join(format!("dewee-end-session-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn desktop_file(&self, dir: &str, name: &str, text: &str) {
            let folder = self.0.join(dir).join("applications");
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(folder.join(name), text).unwrap();
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn an_integrated_appimage_is_named_by_the_desktop_file_that_runs_it() {
        let package = tauri::PackageInfo {
            name: "Dewee".into(),
            version: "0.0.0".parse().unwrap(),
            authors: "",
            description: "",
            crate_name: "dewee-desktop",
        };
        let scratch = Scratch::new("appimage");
        let (home, system) = (scratch.0.join("home"), scratch.0.join("system"));
        let dirs = [home.clone(), system.clone()];
        let appimage = std::path::Path::new("/opt/apps/Dewee Beta.AppImage");
        scratch.desktop_file(
            "home",
            "appimagekit_0f3a-Other.desktop",
            "[Desktop Entry]\nName=Other\nExec=\"/opt/apps/Other.AppImage\" %U\n",
        );
        // Another group's Exec does not count.
        scratch.desktop_file(
            "home",
            "appimagekit_1b2c-Actions.desktop",
            "[Desktop Entry]\nName=Actions\nExec=/usr/bin/true\n\n\
             [Desktop Action new]\nExec=\"/opt/apps/Dewee Beta.AppImage\" --new\n",
        );
        assert_eq!(
            desktop_id(&package, Some(appimage), mounted(), &dirs),
            "Dewee"
        );

        scratch.desktop_file(
            "system",
            "dewee-system.desktop",
            "[Desktop Entry]\nExec=\"/opt/apps/Dewee\\sBeta.AppImage\"\n",
        );
        assert_eq!(
            desktop_id(&package, Some(appimage), mounted(), &dirs),
            "dewee-system",
            "a string-escaped space, quoted"
        );
        scratch.desktop_file(
            "home",
            "appimagekit_9e8d-Dewee Beta.desktop",
            "# AppImageLauncher\n[Desktop Entry]\nName=Dewee Beta\n\
             Exec = \"/opt/apps/Dewee Beta.AppImage\" %U\nIcon=appimagekit_9e8d_dewee\n",
        );
        assert_eq!(
            desktop_id(&package, Some(appimage), mounted(), &dirs),
            "appimagekit_9e8d-Dewee Beta",
            "the user's own folder comes first"
        );
        // Exactly the AppImage's path: not another spelling of it.
        let scratch2 = Scratch::new("appimage-exact");
        scratch2.desktop_file(
            "home",
            "appimagekit_5a5a-Dewee.desktop",
            "[Desktop Entry]\nExec=/opt/apps/../apps/Dewee.AppImage\n",
        );
        assert_eq!(
            desktop_id(
                &package,
                Some(std::path::Path::new("/opt/apps/Dewee.AppImage")),
                mounted(),
                &[scratch2.0.join("home")]
            ),
            "Dewee"
        );
        // Not an AppImage: the bundle's id, whatever is integrated.
        assert_eq!(desktop_id(&package, None, mounted(), &dirs), "Dewee");
        // `APPIMAGE` inherited by a program that does not run from an AppImage (a .deb
        // install started from one): the bundle's id.
        for exe in [
            "/usr/bin/dewee-desktop",
            "/opt/.mount_elsewhere",
            "/home/u/.mount_notes/dewee-desktop",
        ] {
            let exe = std::path::Path::new(exe);
            let expected = if exe.starts_with("/home") {
                "appimagekit_9e8d-Dewee Beta"
            } else {
                "Dewee"
            };
            assert_eq!(
                desktop_id(&package, Some(appimage), Some(exe), &dirs),
                expected,
                "{exe:?}"
            );
        }
        assert_eq!(desktop_id(&package, Some(appimage), None, &dirs), "Dewee");
        assert!(runs_from_an_appimage(std::path::Path::new(
            "/tmp/appimage_extracted_0f1e/usr/bin/dewee-desktop"
        )));
        // Missing folders are skipped.
        assert_eq!(
            desktop_id(
                &package,
                Some(appimage),
                mounted(),
                &[scratch.0.join("none")]
            ),
            "Dewee"
        );
    }

    #[test]
    fn an_integrated_appimage_falls_back_to_the_bundle_id_on_any_doubt() {
        let package = tauri::PackageInfo {
            name: "Dewee".into(),
            version: "0.0.0".parse().unwrap(),
            authors: "",
            description: "",
            crate_name: "dewee-desktop",
        };
        let appimage = std::path::Path::new("/opt/Dewee.AppImage");
        let entry = "[Desktop Entry]\nExec=/opt/Dewee.AppImage %U\n";
        let id = |scratch: &Scratch| {
            desktop_id(
                &package,
                Some(appimage),
                mounted(),
                &[scratch.0.join("home")],
            )
        };

        // A matching file whose name is not a plain desktop file id.
        let scratch = Scratch::new("doubt-name");
        scratch.desktop_file("home", "appimagekit_1-Dewee;rm.desktop", entry);
        assert_eq!(id(&scratch), "Dewee");
        // A larger file than is read.
        let scratch = Scratch::new("doubt-size");
        let padding = "#".repeat(MAX_DESKTOP_FILE as usize);
        scratch.desktop_file(
            "home",
            "appimagekit_2-Dewee.desktop",
            &format!("{entry}{padding}\n"),
        );
        assert_eq!(id(&scratch), "Dewee");
        // A folder with more entries than are read.
        let scratch = Scratch::new("doubt-count");
        for n in 0..MAX_DESKTOP_ENTRIES {
            scratch.desktop_file("home", &format!("other-{n}.desktop"), "");
        }
        scratch.desktop_file("home", "appimagekit_3-Dewee.desktop", entry);
        assert_eq!(id(&scratch), "Dewee");
        // At the limits, it is found.
        let scratch = Scratch::new("doubt-limits");
        for n in 0..MAX_DESKTOP_ENTRIES - 1 {
            scratch.desktop_file("home", &format!("other-{n}.desktop"), "");
        }
        let at_limit = format!(
            "{entry}{}",
            "#".repeat(MAX_DESKTOP_FILE as usize - entry.len())
        );
        scratch.desktop_file("home", "appimagekit_4-Dewee.desktop", &at_limit);
        assert_eq!(id(&scratch), "appimagekit_4-Dewee");
    }

    #[test]
    fn a_desktop_file_id_drops_one_desktop_suffix() {
        let package = tauri::PackageInfo {
            name: "Dewee".into(),
            version: "0.0.0".parse().unwrap(),
            authors: "",
            description: "",
            crate_name: "dewee-desktop",
        };
        let scratch = Scratch::new("double-suffix");
        scratch.desktop_file(
            "home",
            "sh.dewee.desktop.desktop",
            "[Desktop Entry]\nExec=/opt/Dewee.AppImage\n",
        );
        assert_eq!(
            desktop_id(
                &package,
                Some(std::path::Path::new("/opt/Dewee.AppImage")),
                mounted(),
                &[scratch.0.join("home")]
            ),
            "sh.dewee.desktop"
        );
    }

    /// A FIFO named like a desktop file is skipped, not opened (which would wait for a
    /// writer).
    #[cfg(target_os = "linux")]
    #[test]
    fn a_desktop_file_that_is_not_a_regular_file_is_skipped() {
        let package = tauri::PackageInfo {
            name: "Dewee".into(),
            version: "0.0.0".parse().unwrap(),
            authors: "",
            description: "",
            crate_name: "dewee-desktop",
        };
        let scratch = Scratch::new("fifo");
        scratch.desktop_file(
            "home",
            "zz-Dewee.desktop",
            "[Desktop Entry]\nExec=/opt/Dewee.AppImage\n",
        );
        let fifo = scratch.0.join("home/applications/aa-fifo.desktop");
        let name = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
        // SAFETY: `name` is a valid NUL-terminated path for the duration of the call.
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        let home = scratch.0.join("home");
        let (done, outcome) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let id = desktop_id(
                &package,
                Some(std::path::Path::new("/opt/Dewee.AppImage")),
                mounted(),
                &[home],
            );
            let _ = done.send(id);
        });
        assert_eq!(
            outcome
                .recv_timeout(std::time::Duration::from_secs(10))
                .expect("the lookup did not wait on the FIFO"),
            "zz-Dewee"
        );
    }

    #[test]
    fn a_desktop_file_id_is_plain() {
        for valid in [
            "Dewee.desktop",
            "Dewee Beta.desktop",
            "appimagekit_9e8d-Dewee Beta.desktop",
            "sh.dewee.desktop.desktop",
        ] {
            assert!(valid_desktop_id(valid), "{valid}");
        }
        let long = format!("{}.desktop", "a".repeat(255 - ".desktop".len() + 1));
        for invalid in [
            "Dewee",
            ".desktop",
            ".hidden.desktop",
            "-flag.desktop",
            " space.desktop",
            "semi;colon.desktop",
            "new\nline.desktop",
            "quote\".desktop",
            "dewée.desktop",
            long.as_str(),
        ] {
            assert!(!valid_desktop_id(invalid), "{invalid:?}");
        }
        assert!(valid_desktop_id(&format!(
            "{}.desktop",
            "a".repeat(255 - ".desktop".len())
        )));
    }

    #[test]
    fn reads_the_program_a_desktop_entry_runs() {
        let program = |exec: &str| exec_program(&format!("[Desktop Entry]\nExec={exec}\n"));
        assert_eq!(
            program("/opt/Dewee.AppImage %U").as_deref(),
            Some("/opt/Dewee.AppImage")
        );
        assert_eq!(
            program("\"/opt/my apps/Dewee.AppImage\" %U").as_deref(),
            Some("/opt/my apps/Dewee.AppImage")
        );
        // In the file, `\\$` is a string escape for `\$`, which quoting reads as `$`.
        assert_eq!(
            program("\"/opt/a\\\\$b.AppImage\"").as_deref(),
            Some("/opt/a$b.AppImage")
        );
        assert_eq!(program("\"/opt/unterminated"), None);
        assert_eq!(program(""), None);
        assert_eq!(exec_program("[Desktop Entry]\nName=No Exec\n"), None);
        assert_eq!(exec_program("Exec=/before/any/group\n"), None);
        assert_eq!(exec_program("[Desktop Entry]\nExecArgs=/not/exec\n"), None);
    }

    #[test]
    fn finds_the_xdg_data_folders() {
        use std::path::PathBuf;
        // Absolute on every platform, so the test runs everywhere.
        let root = std::env::temp_dir();
        let at = |name: &str| root.join(name);
        let list = |paths: &[PathBuf]| std::env::join_paths(paths).unwrap();
        let defaults = [
            PathBuf::from("/usr/local/share"),
            PathBuf::from("/usr/share"),
        ];
        let home = at("home");
        let home_data = home.join(".local/share");

        let mut expected = vec![home_data.clone()];
        expected.extend(defaults.clone());
        assert_eq!(xdg_data_dirs(Some(home.as_os_str()), None, None), expected);
        assert_eq!(
            xdg_data_dirs(Some(home.as_os_str()), Some("".as_ref()), Some("".as_ref())),
            expected,
            "empty is unset"
        );
        let data_dirs = list(&[at("a"), PathBuf::from("relative"), at("b")]);
        assert_eq!(
            xdg_data_dirs(
                Some(home.as_os_str()),
                Some(at("data").as_os_str()),
                Some(&data_dirs)
            ),
            [at("data"), at("a"), at("b")],
            "the user's folder first; relative entries are ignored"
        );
        assert_eq!(
            xdg_data_dirs(None, Some("relative".as_ref()), None),
            defaults
        );
    }

    #[test]
    fn holds_a_logout_only_for_a_started_app_with_its_window() {
        let held = |started: bool, window: bool, reason: Option<&str>| {
            let app = tauri::test::mock_app();
            app.manage(Started(started));
            let unsent = Unsent::default();
            let page = unsent.open_page();
            unsent.record(page, 1, reason.map(str::to_owned)).unwrap();
            app.manage(unsent);
            if window {
                WebviewWindowBuilder::new(&app, MAIN_WINDOW, WebviewUrl::default())
                    .build()
                    .unwrap();
            }
            held_reason(app.handle())
        };
        assert_eq!(
            held(true, true, Some("Dewee has 1 draft.")).as_deref(),
            Some("Dewee has 1 draft.")
        );
        assert_eq!(held(true, true, None), None);
        assert_eq!(held(false, true, Some("Dewee has 1 draft.")), None);
        assert_eq!(held(true, false, Some("Dewee has 1 draft.")), None);
    }

    #[test]
    fn each_report_and_page_load_is_passed_on() {
        let unsent = Unsent::default();
        let told = Arc::new(AtomicUsize::new(0));
        let count = told.clone();
        unsent.on_change(move || {
            count.fetch_add(1, Ordering::SeqCst);
        });
        let page = unsent.open_page();
        unsent
            .record(page, 1, Some("Dewee has 1 draft.".into()))
            .unwrap();
        assert!(unsent.record(page, 2, Some("".into())).is_err());
        unsent.clear();
        unsent.open_page();
        assert_eq!(told.load(Ordering::SeqCst), 5);
    }

    #[test]
    fn a_page_load_in_the_main_window_forgets_its_unsent_work() {
        let app = tauri::test::mock_app();
        let unsent = Unsent::default();
        let page = unsent.open_page();
        unsent
            .record(page, 1, Some("Dewee has 1 draft.".into()))
            .unwrap();
        app.manage(unsent);
        let other = WebviewWindowBuilder::new(&app, "other", WebviewUrl::default())
            .build()
            .unwrap();
        page_started(other.as_ref());
        assert_eq!(
            app.state::<Unsent>().reason().as_deref(),
            Some("Dewee has 1 draft."),
            "another window's page"
        );
        let main = WebviewWindowBuilder::new(&app, MAIN_WINDOW, WebviewUrl::default())
            .build()
            .unwrap();
        page_started(main.as_ref());
        assert_eq!(app.state::<Unsent>().reason(), None);
    }

    /// The app registers what the tests above check: the report state from the start, the
    /// command, the page-load hook and the OS hooks. The end-session e2es exercise them
    /// together in the built app.
    #[test]
    fn the_app_registers_the_report_and_the_answer() {
        let code: String = include_str!("lib.rs")
            .split("#[cfg(test)]")
            .next()
            .unwrap()
            .split_whitespace()
            .collect();
        for wiring in [
            "app.manage(end_session::Unsent::default());let(session,refused)=",
            "end_session::guard(app.handle());Ok(())",
            "ifpayload.event()==PageLoadEvent::Started{end_session::page_started(webview);}",
            "end_session::open_page,end_session::report_unsent,",
        ] {
            assert_eq!(code.matches(wiring).count(), 1, "{wiring}");
        }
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
