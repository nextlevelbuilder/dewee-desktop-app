//! How the sign-in address reaches the system browser.
//!
//! The opener plugin starts a helper process with the address as an argument
//! (`/usr/bin/open` on macOS, `xdg-open` and then the browser on Linux), and other
//! accounts on the computer may be able to read process arguments.
//! - **macOS:** the address goes to the system directly instead, so no helper process
//!   carries it.
//! - **Linux:** the browser is opened at the sign-in listener's `/start`, which carries
//!   no secret. The listener redirects only this account's connections to the real
//!   address (see `auth::peer`).
//! - **Windows:** other standard accounts cannot read another account's process
//!   arguments, so the opener stays.

/// Which way an address goes to the browser.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Handoff {
    /// Straight to the system's URL handler.
    System,
    /// Through the opener plugin.
    Opener,
}

/// The way the sign-in address goes on this platform.
pub const SIGN_IN: Handoff = if cfg!(target_os = "macos") {
    Handoff::System
} else {
    Handoff::Opener
};

/// Whether the browser opens at the sign-in listener's `/start` rather than at the
/// authorization URL.
pub const START_PAGE: bool = cfg!(target_os = "linux");

/// Open `url` through `handoff`; only that path ever sees the address.
pub fn open(
    handoff: Handoff,
    url: &str,
    via_opener: impl FnOnce(&str) -> Result<(), String>,
    via_system: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), String> {
    match handoff {
        Handoff::System => via_system(url),
        Handoff::Opener => via_opener(url),
    }
}

/// Hand `url` to the system's URL handler (`NSWorkspace`), which starts no process
/// with the address on its command line.
#[cfg(target_os = "macos")]
pub fn open_with_system(url: &str) -> Result<(), String> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSString, NSURL};

    let url = NSURL::URLWithString(&NSString::from_str(url))
        .ok_or_else(|| "the sign-in address is not a valid URL".to_string())?;
    if NSWorkspace::sharedWorkspace().openURL(&url) {
        Ok(())
    } else {
        Err("the system could not open the browser".to_string())
    }
}

/// Only macOS hands addresses to the system directly.
#[cfg(not(target_os = "macos"))]
pub fn open_with_system(_url: &str) -> Result<(), String> {
    Err("no direct hand-off on this platform".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// Which path saw which address.
    fn hand_off(handoff: Handoff) -> (Vec<String>, Vec<String>) {
        let (opener, system) = (RefCell::new(Vec::new()), RefCell::new(Vec::new()));
        open(
            handoff,
            "https://issuer.example/authorize?state=s",
            |url| {
                opener.borrow_mut().push(url.to_string());
                Ok(())
            },
            |url| {
                system.borrow_mut().push(url.to_string());
                Ok(())
            },
        )
        .unwrap();
        (opener.into_inner(), system.into_inner())
    }

    #[test]
    fn the_system_handoff_never_gives_the_address_to_the_opener() {
        let (opener, system) = hand_off(Handoff::System);
        assert!(opener.is_empty());
        assert_eq!(system, ["https://issuer.example/authorize?state=s"]);
    }

    #[test]
    fn the_opener_handoff_uses_only_the_opener() {
        let (opener, system) = hand_off(Handoff::Opener);
        assert_eq!(opener, ["https://issuer.example/authorize?state=s"]);
        assert!(system.is_empty());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_hands_the_sign_in_address_to_the_system() {
        assert_eq!((SIGN_IN, START_PAGE), (Handoff::System, false));
    }

    /// The real `NSWorkspace` hand-off, off the main thread as the sign-in command calls
    /// it, with addresses that open nothing: no address at all, and a scheme no app
    /// handles. Opening a real address would start a browser, so that is not run here.
    #[cfg(target_os = "macos")]
    #[test]
    fn macos_reports_an_address_the_system_cannot_open() {
        let (empty, unhandled) = std::thread::spawn(|| {
            (
                open_with_system(""),
                open_with_system("dewee-no-handler-test:start"),
            )
        })
        .join()
        .expect("the hand-off works off the main thread");
        // Whether `NSURL` or `NSWorkspace` turns the empty address down depends on the
        // macOS version; either way it is a typed error, not a panic or a silent success.
        assert!(empty.is_err(), "{empty:?}");
        assert_eq!(
            unhandled,
            Err("the system could not open the browser".to_string())
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_opens_the_start_page_through_the_opener() {
        assert_eq!((SIGN_IN, START_PAGE), (Handoff::Opener, true));
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    #[test]
    fn other_platforms_keep_the_opener_and_the_address() {
        assert_eq!((SIGN_IN, START_PAGE), (Handoff::Opener, false));
    }
}
