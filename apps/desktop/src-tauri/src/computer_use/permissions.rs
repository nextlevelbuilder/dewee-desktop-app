//! The macOS permissions Computer Use needs (Accessibility, Screen Recording), shown as one
//! step each in Settings so nobody has to find them in System Settings alone.
//!
//! macOS keeps a grant for the process that checks it, so the host never checks or asks
//! itself: it starts the broker binary with `--permissions …`, the same way it starts the
//! broker, and reads the one JSON line it prints. Reading never prompts; asking shows macOS's
//! own prompt, and only when the person pressed the step's button. A second press opens the
//! exact System Settings pane instead, since macOS shows its prompt only once.
//!
//! macOS reports only on or off: there is no "denied" to read, so a permission that was asked
//! for and is still off shows as "asked", with System Settings as its next action.

use std::collections::HashSet;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// A permission Computer Use needs on macOS.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Permission {
    Accessibility,
    ScreenRecording,
}

impl Permission {
    pub const ALL: [Permission; 2] = [Permission::Accessibility, Permission::ScreenRecording];

    /// The exact System Settings pane. Fixed here: the WebView never names a URL.
    pub fn settings_url(self) -> &'static str {
        match self {
            Self::Accessibility => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
            }
            Self::ScreenRecording => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
            }
        }
    }

    fn request_arg(self) -> &'static str {
        match self {
            Self::Accessibility => "request-accessibility",
            Self::ScreenRecording => "request-screen-recording",
        }
    }
}

/// Where one permission stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Step {
    /// On.
    Granted,
    /// Off, and not asked for since Dewee started: the button shows macOS's prompt.
    Needed,
    /// Asked for and still off: the button opens its System Settings pane. For Screen
    /// Recording, macOS applies a new grant once Dewee restarts.
    Asked,
}

/// What the broker binary reported.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Granted {
    pub accessibility: bool,
    pub screen_recording: bool,
}

impl Granted {
    fn of(self, p: Permission) -> bool {
        match p {
            Permission::Accessibility => self.accessibility,
            Permission::ScreenRecording => self.screen_recording,
        }
    }
}

/// What the WebView is shown: display state only.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionsView {
    pub accessibility: Step,
    pub screen_recording: Step,
}

/// What pressing a step's button does.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    /// Nothing: it is on.
    None,
    /// Show macOS's prompt.
    Prompt,
    /// Open the permission's System Settings pane.
    OpenSettings,
}

/// The steps, from what macOS reports and what was asked for since Dewee started.
#[derive(Debug, Default)]
pub struct Steps {
    asked: HashSet<Permission>,
}

impl Steps {
    pub fn step(&self, granted: Granted, p: Permission) -> Step {
        if granted.of(p) {
            Step::Granted
        } else if self.asked.contains(&p) {
            Step::Asked
        } else {
            Step::Needed
        }
    }

    pub fn view(&self, granted: Granted) -> PermissionsView {
        PermissionsView {
            accessibility: self.step(granted, Permission::Accessibility),
            screen_recording: self.step(granted, Permission::ScreenRecording),
        }
    }

    /// The person pressed the step's button: what to do, remembering that it was asked for.
    pub fn press(&mut self, granted: Granted, p: Permission) -> Action {
        match self.step(granted, p) {
            Step::Granted => Action::None,
            Step::Needed => {
                self.asked.insert(p);
                Action::Prompt
            }
            Step::Asked => Action::OpenSettings,
        }
    }
}

/// Reads one `--permissions` answer.
pub fn parse(output: &[u8]) -> Option<Granted> {
    let line = output.split(|b| *b == b'\n').find(|l| !l.is_empty())?;
    serde_json::from_slice(line).ok()
}

/// The host's permission steps: the broker binary to ask and what was asked for.
pub struct MacPermissions {
    program: Option<PathBuf>,
    steps: Mutex<Steps>,
}

/// The longest wait for the broker binary's answer.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(10);

impl MacPermissions {
    /// `program` is none where there is nothing to ask: not macOS, or no broker in this build.
    pub fn new(program: Option<PathBuf>) -> Self {
        Self {
            program: program.filter(|p| cfg!(target_os = "macos") && p.is_file()),
            steps: Mutex::new(Steps::default()),
        }
    }

    async fn run(&self, arg: &str) -> Option<Granted> {
        let program = self.program.as_ref()?;
        let child = tokio::process::Command::new(program)
            .args(["--permissions", arg])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .output();
        match tokio::time::timeout(ANSWER_TIMEOUT, child).await {
            Ok(Ok(out)) if out.status.success() => parse(&out.stdout),
            _ => {
                eprintln!("Computer Use: the permissions could not be read");
                None
            }
        }
    }

    /// Where each permission stands; none where there is nothing to show.
    pub async fn view(&self) -> Option<PermissionsView> {
        let granted = self.run("status").await?;
        Some(self.steps.lock().ok()?.view(granted))
    }

    /// The person pressed a step's button. Returns the URL to open, if any.
    pub async fn press(&self, p: Permission) -> Option<&'static str> {
        let granted = self.run("status").await?;
        let action = self.steps.lock().ok()?.press(granted, p);
        match action {
            Action::None => None,
            Action::Prompt => {
                self.run(p.request_arg()).await;
                None
            }
            Action::OpenSettings => Some(p.settings_url()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Permission::*;

    const NONE: Granted = Granted {
        accessibility: false,
        screen_recording: false,
    };

    #[test]
    fn a_missing_permission_prompts_first_then_opens_its_settings_pane() {
        let mut steps = Steps::default();
        assert_eq!(steps.step(NONE, Accessibility), Step::Needed);
        assert_eq!(steps.press(NONE, Accessibility), Action::Prompt);
        assert_eq!(steps.step(NONE, Accessibility), Step::Asked);
        assert_eq!(steps.press(NONE, Accessibility), Action::OpenSettings);
        assert_eq!(steps.press(NONE, Accessibility), Action::OpenSettings);
        // Asking for one does not mark the other.
        assert_eq!(steps.step(NONE, ScreenRecording), Step::Needed);
    }

    #[test]
    fn a_granted_permission_is_done_whatever_was_asked() {
        let mut steps = Steps::default();
        steps.press(NONE, ScreenRecording);
        let on = Granted {
            accessibility: true,
            screen_recording: true,
        };
        assert_eq!(
            steps.view(on),
            PermissionsView {
                accessibility: Step::Granted,
                screen_recording: Step::Granted
            }
        );
        assert_eq!(steps.press(on, ScreenRecording), Action::None);
        // Turned off again in System Settings: back to its settings pane, not a new prompt.
        assert_eq!(steps.press(NONE, ScreenRecording), Action::OpenSettings);
    }

    #[test]
    fn opens_only_the_exact_fixed_panes() {
        assert_eq!(
            Accessibility.settings_url(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        );
        assert_eq!(
            ScreenRecording.settings_url(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        );
    }

    #[test]
    fn reads_only_a_well_formed_answer() {
        assert_eq!(
            parse(b"{\"accessibility\":true,\"screenRecording\":false}\n"),
            Some(Granted {
                accessibility: true,
                screen_recording: false
            })
        );
        for bad in [
            &b""[..],
            b"\n",
            b"{}",
            b"{\"accessibility\":true}",
            b"{\"accessibility\":1,\"screenRecording\":false}",
            b"{\"accessibility\":true,\"screenRecording\":false,\"x\":1}",
            b"true",
        ] {
            assert_eq!(parse(bad), None, "{}", String::from_utf8_lossy(bad));
        }
    }

    #[test]
    fn shows_nothing_without_a_broker_to_ask() {
        let none = MacPermissions::new(None);
        let missing = MacPermissions::new(Some(PathBuf::from("/nonexistent/dewee-device-broker")));
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        assert_eq!(rt.block_on(none.view()), None);
        assert_eq!(rt.block_on(missing.press(Accessibility)), None);
    }

    #[test]
    fn the_webview_sees_steps_only() {
        let view = Steps::default().view(Granted {
            accessibility: true,
            screen_recording: false,
        });
        assert_eq!(
            serde_json::to_value(view).unwrap(),
            serde_json::json!({ "accessibility": "granted", "screenRecording": "needed" })
        );
    }
}
