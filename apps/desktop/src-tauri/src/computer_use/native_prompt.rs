//! The consent prompt on screen: a system alert on macOS, a GTK dialog on Linux and a task
//! dialog on Windows. Each can be closed by the host, so a prompt that timed out, or whose
//! request a stop ended, never stays on screen, and two are never shown at once. None is
//! modal to Dewee's window, so Stop in Dewee keeps working while a prompt is up.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tauri::AppHandle;

use super::consent::{Dismiss, Done, FolderPicker, Picked, Prompt, Prompter};
use tauri_plugin_dialog::DialogExt;

/// The native prompt.
pub struct NativePrompter {
    inner: imp::Inner,
    next: AtomicU64,
}

impl NativePrompter {
    /// `backstop` is how long a prompt may stay on screen at most, should the host never
    /// close it (it is longer than the consent timeout, after which the host closes it).
    pub fn new(app: AppHandle, backstop: Duration) -> Self {
        Self {
            inner: imp::Inner::new(app, backstop),
            next: AtomicU64::new(0),
        }
    }
}

impl Prompter for NativePrompter {
    fn ask(&self, prompt: Prompt, done: Done) -> Dismiss {
        let token = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        self.inner.show(token, prompt, done)
    }
}

/// The system's folder picker, through the dialog plugin from Rust: the WebView has no
/// dialog capability and cannot open it. It runs on its own, off the supervisor's thread.
pub struct NativeFolderPicker {
    app: AppHandle,
}

impl NativeFolderPicker {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl FolderPicker for NativeFolderPicker {
    fn pick(&self, title: String, done: Picked) {
        self.app
            .dialog()
            .file()
            .set_title(title)
            .pick_folder(move |picked| {
                // A folder whose path is not Unicode cannot be named to the broker; it
                // counts as none picked.
                let path = picked
                    .and_then(|p| p.into_path().ok())
                    .and_then(|p| p.to_str().map(str::to_owned));
                done(path);
            });
    }
}

#[cfg(target_os = "macos")]
mod imp {
    //! A system alert (`CFUserNotification`): shown by the system over every app, with no
    //! window or main thread of Dewee's, and closed with `cancel`. One thread owns it, as
    //! CoreFoundation does not lock it.

    use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
    use std::time::Duration;

    use objc2_core_foundation::{
        kCFUserNotificationAlertHeaderKey, kCFUserNotificationAlertMessageKey,
        kCFUserNotificationAlternateButtonTitleKey, kCFUserNotificationAlternateResponse,
        kCFUserNotificationCautionAlertLevel, kCFUserNotificationDefaultButtonTitleKey,
        CFDictionary, CFOptionFlags, CFRetained, CFString, CFUserNotification,
    };
    use tauri::AppHandle;

    use super::super::consent::{Dismiss, Done, Prompt};

    /// `receive_response` found no answer yet (`MACH_RCV_TIMED_OUT`).
    const NO_ANSWER_YET: i32 = 0x1000_4003;
    /// How long one wait for an answer lasts before the thread looks at its messages.
    const WAIT_SECS: f64 = 0.25;

    enum Msg {
        Show {
            token: u64,
            prompt: Prompt,
            done: Done,
        },
        Close(u64),
    }

    struct Shown {
        token: u64,
        alert: CFRetained<CFUserNotification>,
        done: Done,
    }

    pub struct Inner {
        tx: Sender<Msg>,
    }

    impl Inner {
        pub fn new(_app: AppHandle, backstop: Duration) -> Self {
            let (tx, rx) = mpsc::channel();
            let backstop_secs = backstop.as_secs_f64();
            let spawned = std::thread::Builder::new()
                .name("dewee-consent".into())
                .spawn(move || run(&rx, backstop_secs));
            if spawned.is_err() {
                eprintln!("Computer Use: the consent prompt could not be prepared");
            }
            Self { tx }
        }

        pub fn show(&self, token: u64, prompt: Prompt, done: Done) -> Dismiss {
            if let Err(mpsc::SendError(Msg::Show { done, .. })) = self.tx.send(Msg::Show {
                token,
                prompt,
                done,
            }) {
                done(false);
                return Dismiss::none();
            }
            let tx = self.tx.clone();
            Dismiss::new(move || {
                let _ = tx.send(Msg::Close(token));
            })
        }
    }

    fn create(prompt: &Prompt, backstop_secs: f64) -> Option<CFRetained<CFUserNotification>> {
        // SAFETY: these are constant strings CoreFoundation exports; reading them has no
        // other effect.
        let (header, body, default, alternate) = unsafe {
            (
                kCFUserNotificationAlertHeaderKey?,
                kCFUserNotificationAlertMessageKey?,
                kCFUserNotificationDefaultButtonTitleKey?,
                kCFUserNotificationAlternateButtonTitleKey?,
            )
        };
        let title = CFString::from_str(&prompt.title);
        let message = CFString::from_str(&prompt.message);
        let allow = CFString::from_str(&prompt.allow);
        let deny = CFString::from_str(&prompt.deny);
        // Return presses the default button, so the default is the deny.
        let dict = CFDictionary::<CFString, CFString>::from_slices(
            &[header, body, default, alternate],
            &[&*title, &*message, &*deny, &*allow],
        );
        let mut error: i32 = 0;
        // SAFETY: `error` is a valid place for the result code, and the dictionary holds
        // string keys and values as the call expects.
        let alert = unsafe {
            CFUserNotification::new(
                None,
                backstop_secs,
                kCFUserNotificationCautionAlertLevel,
                &mut error,
                Some(dict.as_ref()),
            )
        };
        alert.filter(|_| error == 0)
    }

    /// Owns every alert, one at a time, until the app ends.
    fn run(rx: &Receiver<Msg>, backstop_secs: f64) {
        let mut shown: Option<Shown> = None;
        loop {
            let msg = if shown.is_some() {
                match rx.try_recv() {
                    Ok(msg) => Some(msg),
                    Err(TryRecvError::Empty) => None,
                    Err(TryRecvError::Disconnected) => break,
                }
            } else {
                match rx.recv() {
                    Ok(msg) => Some(msg),
                    Err(_) => break,
                }
            };
            match msg {
                Some(Msg::Show {
                    token,
                    prompt,
                    done,
                }) => {
                    // Never two on screen.
                    if let Some(old) = shown.take() {
                        old.alert.cancel();
                    }
                    match create(&prompt, backstop_secs) {
                        Some(alert) => shown = Some(Shown { token, alert, done }),
                        None => {
                            eprintln!("Computer Use: the consent prompt could not be shown");
                            done(false);
                        }
                    }
                }
                Some(Msg::Close(token)) => {
                    if let Some(old) = shown.take_if(|s| s.token == token) {
                        old.alert.cancel();
                    }
                }
                None => {}
            }
            let Some(current) = shown.as_ref() else {
                continue;
            };
            let mut flags: CFOptionFlags = 0;
            // SAFETY: `flags` is a valid place for the answer's flags.
            let result = unsafe { current.alert.receive_response(WAIT_SECS, &mut flags) };
            if result == NO_ANSWER_YET {
                continue;
            }
            if let Some(answered) = shown.take() {
                if result != 0 {
                    answered.alert.cancel();
                }
                // Only the Allow button allows; the deny, a cancel or an error is a deny.
                (answered.done)(result == 0 && flags & 0x3 == kCFUserNotificationAlternateResponse);
            }
        }
        if let Some(old) = shown.take() {
            old.alert.cancel();
        }
    }
}

#[cfg(target_os = "linux")]
mod imp {
    //! A GTK dialog on the main thread, never modal, closed by destroying it.

    use std::cell::{Cell, RefCell};
    use std::time::Duration;

    use gtk::prelude::*;
    use tauri::AppHandle;

    use super::super::consent::{Dismiss, Done, Prompt};

    thread_local! {
        /// The dialog on screen, on the main thread.
        static SHOWN: RefCell<Option<(u64, gtk::MessageDialog)>> = const { RefCell::new(None) };
    }

    pub struct Inner {
        app: AppHandle,
    }

    impl Inner {
        pub fn new(app: AppHandle, _backstop: Duration) -> Self {
            Self { app }
        }

        pub fn show(&self, token: u64, prompt: Prompt, done: Done) -> Dismiss {
            // If the main thread cannot take it, `done` is dropped unanswered and the
            // request times out as a deny.
            if self
                .app
                .run_on_main_thread(move || present(token, prompt, done))
                .is_err()
            {
                eprintln!("Computer Use: the consent prompt could not be shown");
                return Dismiss::none();
            }
            let app = self.app.clone();
            Dismiss::new(move || {
                let _ = app.run_on_main_thread(move || close(Some(token)));
            })
        }
    }

    /// Closes the dialog on screen, if it is `token`'s (or any, for `None`).
    fn close(token: Option<u64>) {
        let taken = SHOWN.with(|shown| {
            let mut shown = shown.borrow_mut();
            if shown
                .as_ref()
                .is_some_and(|(t, _)| token.is_none() || token == Some(*t))
            {
                shown.take()
            } else {
                None
            }
        });
        if let Some((_, dialog)) = taken {
            // SAFETY: the dialog is a top-level window this module made and no longer
            // keeps; nothing else holds it to use after it is destroyed.
            unsafe { dialog.destroy() };
        }
    }

    fn present(token: u64, prompt: Prompt, done: Done) {
        // Never two on screen.
        close(None);
        let dialog = gtk::MessageDialog::new(
            None::<&gtk::Window>,
            gtk::DialogFlags::empty(),
            gtk::MessageType::Warning,
            gtk::ButtonsType::None,
            &prompt.title,
        );
        dialog.set_title(&prompt.title);
        dialog.set_secondary_text(Some(&prompt.message));
        dialog.add_button(&prompt.deny, gtk::ResponseType::Reject);
        dialog.add_button(&prompt.allow, gtk::ResponseType::Accept);
        dialog.set_default_response(gtk::ResponseType::Reject);
        dialog.set_modal(false);
        dialog.set_keep_above(true);
        let done = Cell::new(Some(done));
        // Only Allow allows; Don't allow and closing the dialog are a deny.
        dialog.connect_response(move |_, response| {
            if let Some(done) = done.take() {
                done(response == gtk::ResponseType::Accept);
            }
            close(Some(token));
        });
        dialog.present();
        SHOWN.with(|shown| *shown.borrow_mut() = Some((token, dialog)));
    }
}

#[cfg(windows)]
#[path = "native_prompt_windows.rs"]
mod imp;

/// No broker runs here, so nothing asks; a request would be denied.
#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
mod imp {
    use std::time::Duration;

    use tauri::AppHandle;

    use super::super::consent::{Dismiss, Done, Prompt};

    pub struct Inner;

    impl Inner {
        pub fn new(_app: AppHandle, _backstop: Duration) -> Self {
            Self
        }

        pub fn show(&self, _token: u64, _prompt: Prompt, done: Done) -> Dismiss {
            done(false);
            Dismiss::none()
        }
    }
}
