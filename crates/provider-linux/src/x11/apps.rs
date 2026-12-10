//! Opening an app by its desktop-entry id, the way the desktop's launcher does.

use dewee_desktop_control::{AppId, ProviderError};
use dewee_provider_shared::is_unbundled;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// The directories holding desktop entries, most specific first: `$XDG_DATA_HOME` (or
/// `~/.local/share`), then each of `$XDG_DATA_DIRS` (or `/usr/local/share:/usr/share`).
fn application_dirs(
    data_home: Option<&str>,
    home: Option<&str>,
    data_dirs: Option<&str>,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    match (data_home.filter(|d| !d.is_empty()), home) {
        (Some(d), _) => dirs.push(PathBuf::from(d)),
        (None, Some(h)) => dirs.push(Path::new(h).join(".local/share")),
        (None, None) => {}
    }
    let system = data_dirs
        .filter(|d| !d.is_empty())
        .unwrap_or("/usr/local/share:/usr/share");
    dirs.extend(
        system
            .split(':')
            .filter(|d| !d.is_empty())
            .map(PathBuf::from),
    );
    dirs.into_iter().map(|d| d.join("applications")).collect()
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
    let var = |n: &str| std::env::var(n).ok();
    let dirs = application_dirs(
        var("XDG_DATA_HOME").as_deref(),
        var("HOME").as_deref(),
        var("XDG_DATA_DIRS").as_deref(),
    );
    let entry = desktop_entry(app, &dirs).ok_or(ProviderError::TargetGone)?;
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
    fn desktop_entries_are_looked_up_in_the_xdg_data_directories() {
        let dirs = application_dirs(None, Some("/home/a"), None);
        assert_eq!(
            dirs,
            [
                PathBuf::from("/home/a/.local/share/applications"),
                PathBuf::from("/usr/local/share/applications"),
                PathBuf::from("/usr/share/applications"),
            ]
        );
        let dirs = application_dirs(Some("/d"), Some("/home/a"), Some("/x::/y"));
        assert_eq!(
            dirs,
            [
                PathBuf::from("/d/applications"),
                PathBuf::from("/x/applications"),
                PathBuf::from("/y/applications"),
            ]
        );
        let none = desktop_entry(&AppId::new("org.example.Missing").unwrap(), &dirs);
        assert_eq!(none, None);
    }
}
