//! Keeping the computer awake, for each system (`keep_awake::Power`).
//!
//! - macOS: an `IOPMAssertion` that keeps the display from idle sleep, which also holds
//!   off the lock that follows it, with the person's time limit as its timeout. The lock is
//!   read from the login session's dictionary.
//! - Linux: an idle and suspend inhibitor on its own D-Bus connection (GNOME's session
//!   manager, else the desktop portal, else the screen saver), which the desktop drops with
//!   the connection, so it cannot outlive the app. The lock is read from logind's
//!   `LockedHint` and the screen savers.
//! - Windows: display and system power requests on a handle of this app's, which Windows
//!   drops with the process. They keep the display and the system from idle sleep; a screen
//!   saver or an organisation's inactivity lock can still lock, which ends the hold. The lock
//!   is read from the session's state.

use std::time::Duration;

use super::keep_awake::{Hold, Pending, Power, Refused};

/// This computer's power controls, named to the desktop as `app`.
pub fn native(app: String) -> std::sync::Arc<dyn Power> {
    #[cfg(target_os = "linux")]
    {
        std::sync::Arc::new(linux::Desktop::new(app))
    }
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        std::sync::Arc::new(macos::Mac)
    }
    #[cfg(windows)]
    {
        let _ = app;
        std::sync::Arc::new(windows::Windows)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        let _ = app;
        std::sync::Arc::new(Unsupported)
    }
}

/// A system this app cannot keep awake: nothing is held.
#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
struct Unsupported;

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
impl Power for Unsupported {
    fn hold(&self, _reason: &'static str, _limit: Duration) -> Pending<Result<Hold, Refused>> {
        Box::pin(async { Err(Refused) })
    }

    fn locked(&self) -> Pending<Option<bool>> {
        Box::pin(async { None })
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex, PoisonError};

    use zbus::blocking::{connection::Builder, Connection, Proxy};
    use zbus::proxy::CacheProperties;
    use zbus::zvariant::Value;

    use super::{Duration, Hold, Pending, Power, Refused};

    /// How long a call waits for the desktop: a hold or a lock read that takes longer
    /// counts as not available.
    const METHOD_TIMEOUT: Duration = Duration::from_secs(5);
    /// Inhibit suspend (4) and the session being marked idle (8), which is what starts the
    /// screen saver and its lock. The GNOME session manager and the portal share these.
    const SUSPEND_AND_IDLE: u32 = 4 | 8;

    /// Where the buses come from: the session and system bus, or stand-ins in tests.
    type Open = Box<dyn Fn() -> zbus::Result<Builder<'static>> + Send + Sync>;

    struct Buses {
        app: String,
        session: Open,
        system: Open,
        /// The connections the lock is read on, kept between reads.
        readers: Mutex<(Option<Connection>, Option<Connection>)>,
    }

    /// The Linux desktop.
    pub struct Desktop(Arc<Buses>);

    impl Desktop {
        pub fn new(app: String) -> Self {
            Self::with(app, Box::new(Builder::session), Box::new(Builder::system))
        }

        pub(super) fn with(app: String, session: Open, system: Open) -> Self {
            Self(Arc::new(Buses {
                app,
                session,
                system,
                readers: Mutex::default(),
            }))
        }
    }

    fn connect(open: &Open) -> Option<Connection> {
        open()
            .and_then(|builder| builder.method_timeout(METHOD_TIMEOUT).build())
            .ok()
    }

    /// Takes the inhibitor on `connection`; false when no service takes it.
    fn inhibit(connection: &Connection, app: &str, reason: &str) -> bool {
        // GNOME: the session manager, which its screen saver and power settings follow.
        let gnome = connection.call_method(
            Some("org.gnome.SessionManager"),
            "/org/gnome/SessionManager",
            Some("org.gnome.SessionManager"),
            "Inhibit",
            &(app, 0u32, reason, SUSPEND_AND_IDLE),
        );
        if gnome.is_ok() {
            return true;
        }
        let options = HashMap::from([("reason", Value::from(reason))]);
        let portal = connection.call_method(
            Some("org.freedesktop.portal.Desktop"),
            "/org/freedesktop/portal/desktop",
            Some("org.freedesktop.portal.Inhibit"),
            "Inhibit",
            &("", SUSPEND_AND_IDLE, options),
        );
        if portal.is_ok() {
            return true;
        }
        let saver = connection.call_method(
            Some("org.freedesktop.ScreenSaver"),
            "/org/freedesktop/ScreenSaver",
            Some("org.freedesktop.ScreenSaver"),
            "Inhibit",
            &(app, reason),
        );
        // Where the screen saver is all there is, suspend is the power manager's; a
        // desktop without one keeps its own suspend setting.
        let _ = connection.call_method(
            Some("org.freedesktop.PowerManagement"),
            "/org/freedesktop/PowerManagement/Inhibit",
            Some("org.freedesktop.PowerManagement.Inhibit"),
            "Inhibit",
            &(app, reason),
        );
        saver.is_ok()
    }

    /// One boolean from a method or property of `connection`; none when it is not there.
    fn screen_saver_active(connection: &Connection, name: &str, path: &str) -> Option<bool> {
        connection
            .call_method(Some(name), path, Some(name), "GetActive", &())
            .ok()?
            .body()
            .deserialize()
            .ok()
    }

    fn locked_hint(system: &Connection) -> Option<bool> {
        zbus::blocking::proxy::Builder::<Proxy<'_>>::new(system)
            .destination("org.freedesktop.login1")
            .ok()?
            .path("/org/freedesktop/login1/session/auto")
            .ok()?
            .interface("org.freedesktop.login1.Session")
            .ok()?
            .cache_properties(CacheProperties::No)
            .build()
            .ok()?
            .get_property::<bool>("LockedHint")
            .ok()
    }

    impl Buses {
        fn read_locked(&self) -> Option<bool> {
            let mut readers = self.readers.lock().unwrap_or_else(PoisonError::into_inner);
            let (session, system) = &mut *readers;
            if session.is_none() {
                *session = connect(&self.session);
            }
            if system.is_none() {
                *system = connect(&self.system);
            }
            let mut answers = vec![system.as_ref().and_then(locked_hint)];
            if let Some(session) = session.as_ref() {
                for (name, path) in [
                    (
                        "org.freedesktop.ScreenSaver",
                        "/org/freedesktop/ScreenSaver",
                    ),
                    ("org.gnome.ScreenSaver", "/org/gnome/ScreenSaver"),
                ] {
                    answers.push(screen_saver_active(session, name, path));
                }
            }
            // Locked when any says so; unknown when none says anything.
            let said: Vec<bool> = answers.into_iter().flatten().collect();
            if said.is_empty() {
                // A dropped connection is made again at the next read.
                *readers = (None, None);
                return None;
            }
            Some(said.contains(&true))
        }
    }

    impl Power for Desktop {
        fn hold(&self, reason: &'static str, _limit: Duration) -> Pending<Result<Hold, Refused>> {
            let buses = self.0.clone();
            Box::pin(async move {
                tokio::task::spawn_blocking(move || {
                    let connection = connect(&buses.session).ok_or(Refused)?;
                    if !inhibit(&connection, &buses.app, reason) {
                        return Err(Refused);
                    }
                    // Closing the connection ends every inhibitor taken on it.
                    Ok(Hold::new(move || {
                        std::thread::spawn(move || {
                            if let Err(error) = connection.close() {
                                eprintln!("Computer Use: keep awake was not released: {error}");
                            }
                        });
                    }))
                })
                .await
                .unwrap_or(Err(Refused))
            })
        }

        fn locked(&self) -> Pending<Option<bool>> {
            let buses = self.0.clone();
            Box::pin(async move {
                tokio::task::spawn_blocking(move || buses.read_locked())
                    .await
                    .unwrap_or(None)
            })
        }
    }

    #[cfg(test)]
    mod tests {
        use std::os::unix::net::UnixStream;
        use std::sync::atomic::{AtomicBool, Ordering};

        use super::*;

        #[derive(Default)]
        struct Seen {
            inhibits: Mutex<Vec<(String, String, u32)>>,
            locked: AtomicBool,
        }

        struct SessionManager(Arc<Seen>);

        #[zbus::interface(name = "org.gnome.SessionManager")]
        impl SessionManager {
            fn inhibit(&self, app: String, _xid: u32, reason: String, flags: u32) -> u32 {
                self.0.inhibits.lock().unwrap().push((app, reason, flags));
                7
            }
        }

        struct ScreenSaver(Arc<Seen>);

        #[zbus::interface(name = "org.freedesktop.ScreenSaver")]
        impl ScreenSaver {
            fn get_active(&self) -> bool {
                self.0.locked.load(Ordering::SeqCst)
            }
        }

        /// A stand-in bus: each connection made gets its own desktop on the other end of a
        /// socket pair, and `open` counts the ones still connected.
        fn bus(seen: Arc<Seen>, serve: bool, open: Arc<Mutex<Vec<Connection>>>) -> Open {
            Box::new(move || {
                let (ours, theirs) = UnixStream::pair()?;
                let (seen, open) = (seen.clone(), open.clone());
                std::thread::spawn(move || {
                    let guid = zbus::Guid::generate();
                    let mut builder = Builder::async_io_unix_stream(theirs)
                        .server(guid)
                        .unwrap()
                        .p2p();
                    if serve {
                        builder = builder
                            .serve_at("/org/gnome/SessionManager", SessionManager(seen.clone()))
                            .unwrap()
                            .serve_at("/org/freedesktop/ScreenSaver", ScreenSaver(seen))
                            .unwrap();
                    }
                    if let Ok(connection) = builder.build() {
                        open.lock().unwrap().push(connection);
                    }
                });
                Ok(Builder::async_io_unix_stream(ours).p2p())
            })
        }

        fn desktop(seen: &Arc<Seen>, serve: bool) -> Desktop {
            Desktop::with(
                "sh.dewee.desktop.test".into(),
                bus(seen.clone(), serve, Arc::default()),
                bus(seen.clone(), false, Arc::default()),
            )
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn inhibits_suspend_and_idle_and_reads_the_screen_saver() {
            let seen = Arc::new(Seen::default());
            let desktop = desktop(&seen, true);
            assert_eq!(desktop.locked().await, Some(false));
            let hold = desktop
                .hold("An agent is working", Duration::from_secs(60))
                .await
                .expect("held");
            assert_eq!(
                *seen.inhibits.lock().unwrap(),
                [(
                    "sh.dewee.desktop.test".to_owned(),
                    "An agent is working".to_owned(),
                    12
                )]
            );
            seen.locked.store(true, Ordering::SeqCst);
            assert_eq!(desktop.locked().await, Some(true));
            drop(hold);
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn a_desktop_with_no_service_holds_nothing_and_says_nothing_of_the_lock() {
            let desktop = desktop(&Arc::new(Seen::default()), false);
            assert!(desktop
                .hold("reason", Duration::from_secs(60))
                .await
                .is_err());
            assert_eq!(desktop.locked().await, None);
        }
    }
}

#[cfg(windows)]
mod windows {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Power::{
        PowerCreateRequest, PowerRequestDisplayRequired, PowerRequestSystemRequired,
        PowerSetRequest,
    };
    use windows_sys::Win32::System::RemoteDesktop::{
        WTSFreeMemory, WTSQuerySessionInformationW, WTSSessionInfoEx, WTSINFOEXW,
        WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK,
        WTS_SESSIONSTATE_UNLOCK,
    };
    use windows_sys::Win32::System::SystemServices::POWER_REQUEST_CONTEXT_VERSION;
    use windows_sys::Win32::System::Threading::{
        POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SystemParametersInfoW, SPI_GETSCREENSAVERRUNNING,
    };

    use super::{Duration, Hold, Pending, Power, Refused};

    /// A power request; closing its handle drops what it asked for.
    struct Request(HANDLE);

    // SAFETY: a handle may be used and closed from any thread.
    unsafe impl Send for Request {}

    impl Drop for Request {
        fn drop(&mut self) {
            // SAFETY: the handle this value owns, closed once.
            unsafe { CloseHandle(self.0) };
        }
    }

    impl Request {
        fn new(reason: &str) -> Option<Self> {
            let mut reason: Vec<u16> = reason.encode_utf16().chain(Some(0)).collect();
            let context = REASON_CONTEXT {
                Version: POWER_REQUEST_CONTEXT_VERSION,
                Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
                Reason: REASON_CONTEXT_0 {
                    SimpleReasonString: reason.as_mut_ptr(),
                },
            };
            // SAFETY: the context and its string are valid for the call, which copies them.
            let handle = unsafe { PowerCreateRequest(&context) };
            if handle == INVALID_HANDLE_VALUE || handle.is_null() {
                return None;
            }
            let request = Self(handle);
            for kind in [PowerRequestDisplayRequired, PowerRequestSystemRequired] {
                // SAFETY: the handle of the request made above.
                if unsafe { PowerSetRequest(request.0, kind) } == 0 {
                    return None;
                }
            }
            Some(request)
        }
    }

    /// Windows.
    pub struct Windows;

    impl Power for Windows {
        fn hold(&self, reason: &'static str, _limit: Duration) -> Pending<Result<Hold, Refused>> {
            Box::pin(async move {
                let request = Request::new(reason).ok_or(Refused)?;
                // The supervisor releases it at the time limit; Windows has none to set.
                Ok(Hold::new(move || drop(request)))
            })
        }

        fn locked(&self) -> Pending<Option<bool>> {
            Box::pin(async { session_locked() })
        }
    }

    /// Whether the screen saver runs or the session is locked; none when Windows does not
    /// say.
    fn session_locked() -> Option<bool> {
        let mut saver = 0i32;
        // SAFETY: for SPI_GETSCREENSAVERRUNNING the pointer is a writable BOOL.
        let asked = unsafe {
            SystemParametersInfoW(
                SPI_GETSCREENSAVERRUNNING,
                0,
                (&mut saver as *mut i32).cast(),
                0,
            )
        };
        if asked != 0 && saver != 0 {
            return Some(true);
        }
        let mut buffer: *mut u16 = std::ptr::null_mut();
        let mut bytes = 0u32;
        // SAFETY: both out-parameters are writable; the buffer is freed below.
        let read = unsafe {
            WTSQuerySessionInformationW(
                WTS_CURRENT_SERVER_HANDLE,
                WTS_CURRENT_SESSION,
                WTSSessionInfoEx,
                &mut buffer,
                &mut bytes,
            )
        };
        if read == 0 || buffer.is_null() {
            return None;
        }
        let mut flags = None;
        if bytes as usize >= std::mem::size_of::<WTSINFOEXW>() {
            // SAFETY: the buffer holds at least a WTSINFOEXW, aligned as the system
            // allocates it.
            let info = unsafe { &*buffer.cast::<WTSINFOEXW>() };
            if info.Level == 1 {
                // SAFETY: the union's member for level 1, the only level there is.
                flags = Some(unsafe { info.Data.WTSInfoExLevel1.SessionFlags } as u32);
            }
        }
        // SAFETY: the buffer the query allocated, freed once and not used after.
        unsafe { WTSFreeMemory(buffer.cast()) };
        match flags? {
            WTS_SESSIONSTATE_LOCK => Some(true),
            WTS_SESSIONSTATE_UNLOCK => Some(false),
            _ => None,
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// Makes and drops a real power request, on a runner or a person's computer.
        #[tokio::test]
        async fn a_power_request_is_made_and_released() {
            let hold = Windows.hold("Dewee test", Duration::from_secs(60)).await;
            assert!(hold.is_ok());
            drop(hold);
        }
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::c_void;

    use objc2_core_foundation::CFString;

    use super::{Duration, Hold, Pending, Power, Refused};

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPMAssertionCreateWithDescription(
            assertion_type: *const c_void,
            name: *const c_void,
            details: *const c_void,
            human_readable_reason: *const c_void,
            localization_bundle_path: *const c_void,
            timeout_seconds: f64,
            timeout_action: *const c_void,
            id: *mut u32,
        ) -> i32;
        fn IOPMAssertionRelease(id: u32) -> i32;
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGSessionCopyCurrentDictionary() -> *const c_void;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFBooleanTrue: *const c_void;
        fn CFDictionaryGetValue(dictionary: *const c_void, key: *const c_void) -> *const c_void;
        fn CFRelease(object: *const c_void);
    }

    /// Keeps the display, and so the system, from idle sleep.
    const PREVENT_DISPLAY_SLEEP: &str = "PreventUserIdleDisplaySleep";
    const RELEASE_ON_TIMEOUT: &str = "TimeoutActionRelease";

    fn raw(text: &CFString) -> *const c_void {
        (text as *const CFString).cast()
    }

    /// macOS.
    pub struct Mac;

    impl Power for Mac {
        fn hold(&self, reason: &'static str, limit: Duration) -> Pending<Result<Hold, Refused>> {
            Box::pin(async move {
                let kind = CFString::from_static_str(PREVENT_DISPLAY_SLEEP);
                let name = CFString::from_static_str("Dewee Computer Use");
                let reason = CFString::from_static_str(reason);
                let action = CFString::from_static_str(RELEASE_ON_TIMEOUT);
                let mut id = 0u32;
                // SAFETY: every string is a live CFString for the call, the two optional
                // arguments are null, and `id` is a valid place for the answer.
                let status = unsafe {
                    IOPMAssertionCreateWithDescription(
                        raw(&kind),
                        raw(&name),
                        std::ptr::null(),
                        raw(&reason),
                        std::ptr::null(),
                        limit.as_secs_f64().max(1.0),
                        raw(&action),
                        &mut id,
                    )
                };
                if status != 0 {
                    return Err(Refused);
                }
                Ok(Hold::new(move || {
                    // SAFETY: `id` names the assertion made above, released once. After its
                    // timeout the call only answers that there is none.
                    let _ = unsafe { IOPMAssertionRelease(id) };
                }))
            })
        }

        fn locked(&self) -> Pending<Option<bool>> {
            Box::pin(async { session_locked() })
        }
    }

    /// Whether the login session is locked or off the console; none when it cannot be
    /// read.
    fn session_locked() -> Option<bool> {
        // SAFETY: the call takes nothing and returns a dictionary this side releases, or
        // null.
        let session = unsafe { CGSessionCopyCurrentDictionary() };
        if session.is_null() {
            return None;
        }
        let flag = |key: &'static str| {
            let key = CFString::from_static_str(key);
            // SAFETY: `session` is a live dictionary keyed by CFStrings; the value is
            // borrowed from it and only compared by address. CFBooleans are singletons.
            unsafe { CFDictionaryGetValue(session, raw(&key)) == kCFBooleanTrue }
        };
        let locked = flag("CGSSessionScreenIsLocked") || !flag("kCGSSessionOnConsoleKey");
        // SAFETY: the dictionary is owned here and not used after this.
        unsafe { CFRelease(session) };
        Some(locked)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// On a macOS runner: an assertion is made and released. It says nothing about the
        /// display of a physical Mac.
        #[tokio::test]
        async fn an_assertion_is_made_and_released() {
            let hold = Mac
                .hold("An agent is working", Duration::from_secs(5))
                .await
                .expect("an assertion");
            drop(hold);
        }
    }
}
