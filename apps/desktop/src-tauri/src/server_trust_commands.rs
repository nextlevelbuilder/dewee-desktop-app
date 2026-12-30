//! The WebView's requests about server certificates. Each one only asks: the windows are
//! native, drawn from what the host found (`auth::server_trust`), and answered by the
//! person there. No command takes a certificate or a key.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};

use crate::auth::issuer::Issuer;
use crate::auth::loopback::PageLocale;
use crate::auth::server_trust::{remove_window, review_window, Review, TrustList, Window};
use crate::auth::session::{AuthError, AuthFailure, SessionManager};
use crate::auth_commands::Session;

/// One certificate window at a time, so a page cannot stack them.
static WINDOW_OPEN: AtomicBool = AtomicBool::new(false);

struct OpenWindow;

impl OpenWindow {
    fn claim() -> Option<Self> {
        (!WINDOW_OPEN.swap(true, Ordering::SeqCst)).then_some(Self)
    }
}

impl Drop for OpenWindow {
    fn drop(&mut self) {
        WINDOW_OPEN.store(false, Ordering::SeqCst);
    }
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Outcome {
    /// The window was closed and nothing changed.
    Closed,
    Pinned,
    Removed,
    /// Another certificate window is already open.
    AlreadyOpen,
}

fn manager(session: &Session) -> Result<std::sync::Arc<SessionManager>, AuthError> {
    session
        .manager()
        .ok_or_else(|| AuthError::from(AuthFailure::NotOffered))
}

/// The buttons of `window`, first to last; the first is the default. A guarded window puts
/// `dismiss` there, and ends with `cancel`: with two buttons, closing the window reports the
/// second one (`tauri-plugin-dialog`), which would then be the confirmation.
fn buttons(window: &Window) -> MessageDialogButtons {
    match (&window.confirm, &window.cancel) {
        (Some(confirm), Some(cancel)) => MessageDialogButtons::YesNoCancelCustom(
            window.dismiss.clone(),
            confirm.clone(),
            cancel.clone(),
        ),
        (Some(confirm), None) => {
            MessageDialogButtons::OkCancelCustom(confirm.clone(), window.dismiss.clone())
        }
        (None, _) => MessageDialogButtons::OkCustom(window.dismiss.clone()),
    }
}

/// Whether the person pressed the button labelled `confirm`.
fn confirmed(confirm: Option<&str>, result: &MessageDialogResult) -> bool {
    matches!(result, MessageDialogResult::Custom(label) if Some(label.as_str()) == confirm)
}

/// Show `window` and wait, off the main thread. True only for its confirm button: closing
/// the window or pressing Escape is never a confirmation.
async fn ask(app: &AppHandle, window: Window) -> bool {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let buttons = buttons(&window);
        let mut dialog = app
            .dialog()
            .message(window.body)
            .title(window.title)
            .kind(MessageDialogKind::Warning)
            .buttons(buttons);
        if let Some(main) = app.get_webview_window(crate::MAIN_WINDOW) {
            dialog = dialog.parent(&main);
        }
        confirmed(
            window.confirm.as_deref(),
            &dialog.blocking_show_with_result(),
        )
    })
    .await
    .unwrap_or(false)
}

#[tauri::command]
pub async fn server_trust_list(session: State<'_, Session>) -> Result<TrustList, AuthError> {
    let manager = manager(&session)?;
    let list = manager.server_trust().list();
    list.map_err(|problem| {
        eprintln!("TLS pins: {problem}");
        AuthError::from(AuthFailure::Failed)
    })
}

/// Open the window for what `origin` presents now; pin it only if the person says so there.
#[tauri::command]
pub async fn server_trust_review(
    app: AppHandle,
    session: State<'_, Session>,
    origin: String,
    locale: Option<String>,
) -> Result<Outcome, AuthError> {
    let manager = manager(&session)?;
    let issuer = manager.trust_issuer(&origin)?;
    let Some(_open) = OpenWindow::claim() else {
        return Ok(Outcome::AlreadyOpen);
    };
    let locale = PageLocale::parse(locale.as_deref());
    let review = manager.server_trust().review(&issuer).await;
    let confirmed = ask(&app, review_window(&review, issuer.as_str(), locale)).await;
    let Review::Offer { ca } = review else {
        return Ok(Outcome::Closed);
    };
    if !confirmed {
        return Ok(Outcome::Closed);
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64);
    manager
        .server_trust()
        .pin(&issuer, &ca, now)
        .map_err(|problem| {
            eprintln!("TLS pins: {problem}");
            AuthError::from(AuthFailure::Failed)
        })?;
    Ok(Outcome::Pinned)
}

/// Remove the person's pin for `origin`, after they confirm it in a native window.
#[tauri::command]
pub async fn server_trust_remove(
    app: AppHandle,
    session: State<'_, Session>,
    origin: String,
    locale: Option<String>,
) -> Result<Outcome, AuthError> {
    let manager = manager(&session)?;
    // Removing only returns to the system's trust, so a server the policy no longer allows
    // can still have its pin removed.
    let issuer = Issuer::parse(&origin).map_err(|_| AuthError::from(AuthFailure::Failed))?;
    let Some(_open) = OpenWindow::claim() else {
        return Ok(Outcome::AlreadyOpen);
    };
    let locale = PageLocale::parse(locale.as_deref());
    if !ask(&app, remove_window(issuer.as_str(), locale)).await {
        return Ok(Outcome::Closed);
    }
    manager.server_trust().remove(&issuer).map_err(|problem| {
        eprintln!("TLS pins: {problem}");
        AuthError::from(AuthFailure::Failed)
    })?;
    Ok(Outcome::Removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::managed::CertificatePin;
    use crate::auth::server_trust::CertificateFacts;

    #[test]
    fn only_one_certificate_window_opens_at_a_time() {
        let first = OpenWindow::claim().expect("free");
        assert!(OpenWindow::claim().is_none());
        drop(first);
        assert!(OpenWindow::claim().is_some());
    }

    #[test]
    fn pinning_is_never_the_default_button_nor_what_closing_the_window_does() {
        let ca = CertificateFacts {
            subject: "CN=a".into(),
            issuer: "CN=a".into(),
            pin: CertificatePin([1; 32]),
            not_before: "a".into(),
            not_after: "b".into(),
        };
        let window = review_window(&Review::Offer { ca }, "https://a.example", PageLocale::En);
        let MessageDialogButtons::YesNoCancelCustom(first, second, third) = buttons(&window) else {
            panic!("expected three buttons");
        };
        assert_eq!(
            (first.as_str(), second.as_str(), third.as_str()),
            ("Don't pin", "Trust only this", "Cancel")
        );
        let pressed = |label: &str| MessageDialogResult::Custom(label.to_string());
        let confirm = window.confirm.as_deref();
        assert!(confirmed(confirm, &pressed("Trust only this")));
        assert!(!confirmed(confirm, &pressed("Don't pin")));
        assert!(!confirmed(confirm, &pressed("Cancel")));
        assert!(!confirmed(confirm, &MessageDialogResult::Cancel));
    }

    #[test]
    fn removing_is_never_the_default_button_nor_what_closing_the_window_does() {
        let window = remove_window("https://a.example", PageLocale::En);
        let MessageDialogButtons::YesNoCancelCustom(first, second, third) = buttons(&window) else {
            panic!("expected three buttons");
        };
        assert_eq!(
            (first.as_str(), second.as_str(), third.as_str()),
            ("Keep", "Remove", "Cancel")
        );
        let pressed = |label: &str| MessageDialogResult::Custom(label.to_string());
        let confirm = window.confirm.as_deref();
        assert!(confirmed(confirm, &pressed("Remove")));
        // Return presses the first button; closing and Escape report the third, or `Cancel`.
        assert!(!confirmed(confirm, &pressed("Keep")));
        assert!(!confirmed(confirm, &pressed("Cancel")));
        assert!(!confirmed(confirm, &MessageDialogResult::Cancel));
        assert!(!confirmed(None, &pressed("Remove")));
    }
}
