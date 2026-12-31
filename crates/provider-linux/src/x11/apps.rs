//! Opening an app by its desktop-entry id, the way the desktop's launcher does.

use crate::names::{application_dirs, installed_entries, DesktopEntry};
use dewee_desktop_control::{AppId, ProviderError};
use dewee_provider_shared::is_unbundled;
use std::path::PathBuf;
use std::process::{Command, Stdio};

/// The directories holding desktop entries for this session.
fn session_dirs() -> Vec<PathBuf> {
    let var = |n: &str| std::env::var(n).ok();
    application_dirs(
        var("XDG_DATA_HOME").as_deref(),
        var("HOME").as_deref(),
        var("XDG_DATA_DIRS").as_deref(),
    )
}

/// Every installed desktop entry.
pub fn installed() -> Vec<DesktopEntry> {
    installed_entries(&session_dirs())
}

/// The desktop entry installed for `app`, if any. An app id holds no `/`, so the name
/// cannot leave the directories.
fn desktop_entry(app: &AppId, dirs: &[PathBuf]) -> Option<PathBuf> {
    let name = format!("{}.desktop", app.as_str());
    dirs.iter().map(|d| d.join(&name)).find(|p| p.is_file())
}

/// Launches `app` from its desktop entry with `gio launch`, or `gtk-launch` without it.
/// [`ProviderError::TargetGone`] when it has no entry or is a generated `pid.` id.
pub fn open(app: &AppId) -> Result<(), ProviderError> {
    if is_unbundled(app) {
        return Err(ProviderError::TargetGone);
    }
    let entry = desktop_entry(app, &session_dirs()).ok_or(ProviderError::TargetGone)?;
    let mut gio = Command::new("gio");
    gio.arg("launch").arg(&entry);
    let mut gtk = Command::new("gtk-launch");
    gtk.arg(app.as_str());
    for mut cmd in [gio, gtk] {
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        match cmd.spawn() {
            Ok(mut child) => {
                // The launcher exits once the app started; reap it off this thread.
                std::thread::spawn(move || child.wait());
                return Ok(());
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err(ProviderError::FailedAfterStart),
        }
    }
    Err(ProviderError::UnsupportedEnvironment)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_app_with_no_installed_entry_is_not_found() {
        let dirs = application_dirs(None, Some("/home/a"), None);
        let none = desktop_entry(&AppId::new("org.example.Missing").unwrap(), &dirs);
        assert_eq!(none, None);
    }
}
