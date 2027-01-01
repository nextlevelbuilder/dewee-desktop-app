//! Background element actions: the classic Win32 controls of one application, read through
//! UI Automation and acted on without the foreground, the pointer, the keyboard or the
//! clipboard.
//!
//! An element is a window of its own (a control with a window handle, or a top-level
//! window), so its handle names one object: items inside a list, a tree, a tab strip or a
//! menu are only positions there, and are not offered. Only classic Win32 controls are
//! elements. Windows Forms, WPF, WinUI, UWP, browser, Electron and WebView2 content is not,
//! and an application with none of them answers `unsupported_environment`: some of those
//! toolkits take the foreground when acted on, or accept an action on a control that is
//! gone.

use super::{Backend, WinProvider};
use crate::backend::{Control, ControlDetails, Desktop, Press, Toggled};
use crate::state::{parse_window_id, window_id};
use dewee_desktop_control::{
    AppId, BackgroundReason, BackgroundSupport, ElementHandle, ElementNode, ElementQuery,
    ElementRole, FoundElements, ImageFormat, Picture, ProviderError, SessionType, WindowBinding,
    WindowId, WindowInfo,
};
use dewee_device_protocol::ELEMENT_CAPTURE_ACTION;
use std::time::{Duration, Instant};

/// How long one `elements.find` may walk, so a slow application cannot hold the broker.
const FIND_BUDGET: Duration = Duration::from_secs(3);
/// How long ago the person's input still counts as using an application.
const PERSON_MS: u64 = 3_000;
/// How long after a press or a new value the foreground is watched.
const ACTIVATION_WATCH_MS: u64 = 200;
/// Pause between two looks at the foreground.
const ACTIVATION_POLL_MS: u64 = 20;
/// The most UTF-16 units of a field read: more than the broker shows of a value.
const MAX_TEXT_UNITS: usize = 4_100;
/// The most password fields remembered as such.
const MAX_REMEMBERED_SECURE: usize = 512;

const ES_MULTILINE: u32 = 0x0004;
const ES_PASSWORD: u32 = 0x0020;
const ES_READONLY: u32 = 0x0800;

/// A control that brought its application to the front when acted on: it is not acted on
/// again while this broker runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Activates {
    app: AppId,
    class: String,
    id: i32,
    name: String,
}

/// What a window class is, when it is a classic Win32 control this provider offers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Class {
    Button,
    Edit,
    RichEdit,
    Static,
    Combo,
    List,
    Tabs,
    Slider,
    Link,
    Dialog,
}

fn class_of(name: &str) -> Option<Class> {
    Some(match name.to_ascii_lowercase().as_str() {
        "button" => Class::Button,
        "edit" => Class::Edit,
        "richedit20a" | "richedit20w" | "richedit50w" => Class::RichEdit,
        "static" => Class::Static,
        "combobox" => Class::Combo,
        "listbox" | "syslistview32" | "systreeview32" => Class::List,
        "systabcontrol32" => Class::Tabs,
        "msctls_trackbar32" => Class::Slider,
        "syslink" => Class::Link,
        "#32770" => Class::Dialog,
        _ => return None,
    })
}

/// What a button does when pressed, from its `BS_*` type. A group box takes no press, and a
/// split button may open a menu, which takes the keyboard.
fn button(style: u32) -> (ElementRole, Option<Press>) {
    match style & 0x0F {
        // Push, default push, user button, owner drawn, command link and its default.
        0x0 | 0x1 | 0x8 | 0xA | 0xB | 0xE | 0xF => (ElementRole::Button, Some(Press::Invoke)),
        // Check box, automatic, three states, automatic three states.
        0x2 | 0x3 | 0x5 | 0x6 => (ElementRole::Checkbox, Some(Press::Toggle)),
        // Radio button and automatic radio button.
        0x4 | 0x9 => (ElementRole::Radio, Some(Press::Select)),
        0x7 => (ElementRole::Group, None),
        // Split buttons.
        _ => (ElementRole::Button, None),
    }
}

fn role(class: Class, style: u32) -> ElementRole {
    match class {
        Class::Button => button(style).0,
        Class::Edit | Class::RichEdit if style & ES_MULTILINE != 0 => ElementRole::TextArea,
        Class::Edit | Class::RichEdit => ElementRole::TextField,
        Class::Static => ElementRole::Label,
        Class::Combo => ElementRole::Combobox,
        Class::List => ElementRole::List,
        Class::Tabs | Class::Dialog => ElementRole::Group,
        Class::Slider => ElementRole::Slider,
        Class::Link => ElementRole::Link,
    }
}

/// The handle the broker keeps: every part of what makes the window that object.
fn handle_of(c: &Control) -> ElementHandle {
    ElementHandle(format!(
        "{}.{}.{}.{}.{}.{}",
        c.window, c.handle, c.pid, c.thread, c.id, c.class
    ))
}

/// The window id and window handle a [`handle_of`] names.
fn parse_handle(handle: &ElementHandle) -> Option<(WindowId, u32)> {
    let mut parts = handle.0.splitn(3, '.');
    let window = WindowId::new(parts.next()?).ok()?;
    let number = parts.next()?.parse().ok()?;
    Some((window, number))
}

/// A control as the agent is told of it, and what it takes to act on it.
struct Seen {
    node: ElementNode,
    press: Option<Press>,
}

impl<B: Backend> WinProvider<B> {
    pub(super) fn background(&self) -> BackgroundSupport {
        if !self.backend.automation_available() {
            return BackgroundSupport::unsupported(BackgroundReason::UnsupportedOs);
        }
        let mut actions = vec!["elements.find", "elements.read"];
        // As with input: an elevated broker could act on elevated windows, and without the
        // stop hotkey the person cannot stop it from the application they are in.
        if self.may_change() {
            actions.extend(["elements.press", "elements.set_value"]);
        }
        // A picture changes nothing, so it needs no stop hotkey. An elevated broker could
        // picture elevated windows, so it takes none.
        if !self.backend.broker_elevated() {
            actions.push(ELEMENT_CAPTURE_ACTION);
        }
        let (os_version, os_build) = self.backend.os_version();
        BackgroundSupport {
            actions,
            reason: None,
            os_version,
            os_build,
            session: SessionType::Windows,
            compositor: Some("dwm".into()),
        }
    }

    fn may_change(&self) -> bool {
        !self.backend.broker_elevated() && self.backend.stop_hotkey_armed()
    }

    /// The listed windows of `app` that may be read: none of Dewee's, none elevated.
    fn app_windows(&self, app: &AppId) -> Result<Vec<WindowInfo>, ProviderError> {
        self.surface()?;
        if self.backend.broker_elevated() {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        let mut windows = Vec::new();
        for window in self.backend.windows() {
            if window.app != *app {
                continue;
            }
            match self.backend.window_target(&window.id) {
                Some(t) if self.own.contains(t.pid) || self.own.contains(t.owner_pid) => {
                    return Err(ProviderError::OwnWindow)
                }
                Some(t) if !t.elevated => windows.push(window),
                _ => {}
            }
        }
        if windows.is_empty() {
            return Err(ProviderError::TargetGone);
        }
        Ok(windows)
    }

    /// The binding of `window`, one of `app`'s, when a picture of it can be taken now.
    /// Refuses what an element action refuses of an application, and a window that is not
    /// `app`'s or is minimised. It needs no control an element action could use.
    pub(super) fn bind_picture(
        &self,
        app: &AppId,
        window: &WindowId,
    ) -> Result<WindowBinding, ProviderError> {
        if !self.backend.automation_available() {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        let shown = self
            .app_windows(app)?
            .into_iter()
            .find(|w| w.id == *window)
            .ok_or(ProviderError::TargetGone)?;
        if shown.minimized {
            return Err(ProviderError::TargetGone);
        }
        let (handle, pid, started) = parse_window_id(window).ok_or(ProviderError::TargetGone)?;
        Ok(WindowBinding {
            pid: u32::try_from(pid).map_err(|_| ProviderError::TargetGone)?,
            started,
            handle: u64::from(handle),
        })
    }

    /// The picture of the window `binding` names, while it is still that window of `app`.
    pub(super) fn take_picture(
        &mut self,
        app: &AppId,
        binding: &WindowBinding,
        max_width: Option<u32>,
        format: ImageFormat,
        quality: u8,
    ) -> Result<Picture, ProviderError> {
        let handle = u32::try_from(binding.handle).map_err(|_| ProviderError::TargetGone)?;
        let window = i32::try_from(binding.pid)
            .ok()
            .and_then(|pid| window_id(handle, pid, binding.started))
            .ok_or(ProviderError::TargetGone)?;
        if self.bind_picture(app, &window)? != *binding {
            return Err(ProviderError::TargetGone);
        }
        let image = self.backend.picture_window(handle)?;
        let width = max_width.map_or(image.width, |max| image.width.min(max.max(1)));
        let height = u64::from(image.height) * u64::from(width) / u64::from(image.width.max(1));
        let height = u32::try_from(height.max(1)).map_err(|_| ProviderError::CaptureTooLarge)?;
        Ok(Picture {
            format,
            data: image.scaled(width, height).encode(format, quality)?,
            width,
            height,
        })
    }

    /// Refuses an application this provider cannot work on: none of its windows has a
    /// classic Win32 control.
    pub(super) fn check_elements(&mut self, app: &AppId) -> Result<(), ProviderError> {
        if !self.backend.automation_available() {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        let windows = self.app_windows(app)?;
        let classic = windows.iter().any(|w| {
            let (controls, more) = self.backend.controls(&w.id);
            more || controls.iter().any(|c| class_of(&c.class).is_some())
        });
        if classic {
            Ok(())
        } else {
            Err(ProviderError::UnsupportedEnvironment)
        }
    }

    /// Whether `handle` is a password field now or was one when seen before.
    fn stays_secure(&mut self, handle: ElementHandle, password: bool) -> bool {
        let mut secure = self.secure.lock();
        let seen = secure.contains(&handle);
        if password && !seen {
            secure.push_back(handle);
            while secure.len() > MAX_REMEMBERED_SECURE {
                secure.pop_front();
            }
        }
        password || seen
    }

    /// `control` as an element, or `None` when UI Automation does not answer about it. Its
    /// content is read only once it is known to take no password.
    fn see(&mut self, app: &AppId, control: &Control, class: Option<Class>) -> Option<Seen> {
        let details: ControlDetails = self.backend.describe(control)?;
        let field = matches!(class, Some(Class::Edit | Class::RichEdit));
        let password = details.password == Some(true)
            || (field && control.style & ES_PASSWORD != 0)
            || (matches!(class, Some(Class::Edit | Class::RichEdit | Class::Combo))
                && self.backend.masks_text(control));
        let secure = self.stays_secure(handle_of(control), password) || details.password.is_none();
        let enabled = self.backend.operable(control);
        // Only a control UI Automation itself takes for a classic one is acted on.
        let classic = details.framework == "Win32";
        let press = match class {
            Some(Class::Button) => button(control.style).1.filter(|how| match how {
                Press::Invoke => details.invoke,
                Press::Toggle => details.toggled.is_some(),
                Press::Select => details.selected.is_some(),
            }),
            _ => None,
        }
        .filter(|_| classic && !secure && !self.activates(app, control, &details.name));
        let set_value = matches!(class, Some(Class::Edit))
            && classic
            && !secure
            && details.settable
            && control.style & ES_READONLY == 0;
        let value = match class {
            _ if secure => None,
            Some(Class::Edit | Class::RichEdit | Class::Combo) => {
                self.backend.text(control, MAX_TEXT_UNITS)
            }
            Some(Class::Button) => match button(control.style).1 {
                Some(Press::Toggle) => details.toggled.map(|t| {
                    match t {
                        Toggled::Off => "off",
                        Toggled::On => "on",
                        Toggled::Mixed => "mixed",
                    }
                    .into()
                }),
                Some(Press::Select) => details
                    .selected
                    .map(|on| if on { "on" } else { "off" }.into()),
                _ => None,
            },
            _ => None,
        };
        Some(Seen {
            node: ElementNode {
                handle: handle_of(control),
                window: control.window.clone(),
                role: class.map_or(ElementRole::Window, |c| role(c, control.style)),
                name: details.name,
                value,
                enabled,
                press: press.is_some(),
                set_value,
                secure,
            },
            press,
        })
    }

    pub(super) fn find(
        &mut self,
        app: &AppId,
        query: &ElementQuery,
    ) -> Result<FoundElements, ProviderError> {
        let windows = self.app_windows(app)?;
        let wanted = query.name.as_ref().map(|n| n.to_lowercase());
        let started = Instant::now();
        let mut elements = Vec::new();
        let mut truncated = false;
        'windows: for window in windows
            .iter()
            .filter(|w| query.window.as_ref().map_or(true, |id| w.id == *id))
        {
            let (mut controls, more) = self.backend.controls(&window.id);
            truncated |= more;
            // In the order a person reads them: from the top, then from the left.
            controls.sort_by(|a, b| {
                a.rect
                    .y
                    .total_cmp(&b.rect.y)
                    .then(a.rect.x.total_cmp(&b.rect.x))
            });
            let top = self.backend.window_control(&window.id);
            for (control, class) in top.into_iter().map(|c| (c, None)).chain(
                controls
                    .into_iter()
                    .filter_map(|c| class_of(&c.class).map(|class| (c, Some(class)))),
            ) {
                if self.interrupted() {
                    return Err(ProviderError::TargetGone);
                }
                let found_role = class.map_or(ElementRole::Window, |c| role(c, control.style));
                if query.role.is_some_and(|r| r != found_role) {
                    continue;
                }
                if started.elapsed() >= FIND_BUDGET {
                    truncated = true;
                    break 'windows;
                }
                let Some(seen) = self.see(app, &control, class) else {
                    continue;
                };
                let matches = wanted
                    .as_ref()
                    .map_or(true, |n| seen.node.name.to_lowercase().contains(n));
                if !matches {
                    continue;
                }
                if elements.len() == query.limit {
                    truncated = true;
                    break 'windows;
                }
                elements.push(seen.node);
            }
        }
        Ok(FoundElements {
            elements,
            truncated,
        })
    }

    /// The object `handle` names, as it is now, in a window of `app`.
    fn locate(
        &self,
        app: &AppId,
        handle: &ElementHandle,
    ) -> Result<(Control, Option<Class>), ProviderError> {
        let (window, number) = parse_handle(handle).ok_or(ProviderError::TargetGone)?;
        if !self.app_windows(app)?.iter().any(|w| w.id == window) {
            return Err(ProviderError::TargetGone);
        }
        let top = self
            .backend
            .window_control(&window)
            .filter(|c| c.handle == number);
        let (control, class) = match top {
            Some(control) => (control, None),
            None => {
                let control = self
                    .backend
                    .control(number)
                    .ok_or(ProviderError::TargetGone)?;
                let class = class_of(&control.class).ok_or(ProviderError::TargetGone)?;
                (control, Some(class))
            }
        };
        // A handle Windows gave to another window, or a control moved to another window,
        // is not the object the agent saw.
        if handle_of(&control) != *handle {
            return Err(ProviderError::TargetGone);
        }
        Ok((control, class))
    }

    pub(super) fn read(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
    ) -> Result<ElementNode, ProviderError> {
        let (control, class) = self.locate(app, handle)?;
        let seen = self.see(app, &control, class);
        Ok(seen.ok_or(ProviderError::TargetGone)?.node)
    }

    /// The element as it is now, ready to be changed: the desktop is the person's, the
    /// broker may act, no stop is in, and it is enabled and takes no password.
    fn changeable(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
    ) -> Result<(Control, Seen), ProviderError> {
        if !self.may_change() {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        let (control, class) = self.locate(app, handle)?;
        let seen = self
            .see(app, &control, class)
            .ok_or(ProviderError::TargetGone)?;
        if seen.node.secure {
            return Err(ProviderError::SecureInput);
        }
        if !seen.node.enabled || self.interrupted() {
            return Err(ProviderError::TargetGone);
        }
        Ok((control, seen))
    }

    pub(super) fn press(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
    ) -> Result<(), ProviderError> {
        let (control, seen) = self.changeable(app, handle)?;
        let how = seen.press.ok_or(ProviderError::UnsupportedAction)?;
        let front = self.in_front(app);
        self.may_act_on(app)?;
        let result = self.backend.press(&control, how);
        self.element_acted();
        self.watch_activation(app, &control, &seen.node.name, front, result)
    }

    pub(super) fn set_value(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
        value: &str,
    ) -> Result<(), ProviderError> {
        let (control, seen) = self.changeable(app, handle)?;
        if !seen.node.set_value {
            return Err(ProviderError::UnsupportedAction);
        }
        let multiline = seen.node.role == ElementRole::TextArea;
        // A single line would keep only the text up to the first break.
        if !multiline && value.contains(['\n', '\r']) {
            return Err(ProviderError::UnsupportedAction);
        }
        // A Windows edit control breaks a line at CR LF.
        let value = if multiline {
            value.replace("\r\n", "\n").replace('\n', "\r\n")
        } else {
            value.to_owned()
        };
        let front = self.in_front(app);
        self.may_act_on(app)?;
        let result = self.backend.set_value(&control, &value);
        self.element_acted();
        self.watch_activation(app, &control, &seen.node.name, front, result)
    }

    /// Asked again immediately before a change, as reading the element can take a while:
    /// the lock screen and prompts, the person, then the stop, which may land while they are
    /// being looked for.
    /// [`ProviderError::OwnWindow`] is the refusal answered `busy`: nothing was sent.
    fn may_act_on(&mut self, app: &AppId) -> Result<(), ProviderError> {
        self.surface()?;
        if self.in_use(app) {
            return Err(ProviderError::OwnWindow);
        }
        if self.interrupted() {
            return Err(ProviderError::TargetGone);
        }
        Ok(())
    }

    /// The window in front belongs to `app`.
    fn in_front(&self, app: &AppId) -> bool {
        self.backend
            .keyboard_focus()
            .is_some_and(|t| t.app.as_ref() == Some(app))
    }

    fn activates(&self, app: &AppId, control: &Control, name: &str) -> bool {
        self.activating.lock().iter().any(|a| {
            a.app == *app && a.class == control.class && a.id == control.id && a.name == name
        })
    }

    /// Windows cannot be told beforehand that a press will not bring the application
    /// forward: its own code runs. So the foreground is watched afterwards, and a control
    /// that did so, without the person doing it, is not offered again. The foreground is
    /// not taken back, which would be taking it.
    fn watch_activation(
        &mut self,
        app: &AppId,
        control: &Control,
        name: &str,
        was_front: bool,
        result: Result<(), ProviderError>,
    ) -> Result<(), ProviderError> {
        if was_front || matches!(result, Err(ProviderError::TargetGone)) {
            return result;
        }
        let mut waited = 0;
        loop {
            if self.in_front(app) {
                let person = self
                    .backend
                    .person_recent(ACTIVATION_WATCH_MS + ACTIVATION_POLL_MS);
                if person.is_some_and(|p| p.apps.is_empty() && !p.mouse) {
                    self.activating.lock().push(Activates {
                        app: app.clone(),
                        class: control.class.clone(),
                        id: control.id,
                        name: name.to_owned(),
                    });
                    return Err(ProviderError::FailedAfterStart);
                }
                return result;
            }
            if waited >= ACTIVATION_WATCH_MS {
                return result;
            }
            self.backend.sleep_ms(ACTIVATION_POLL_MS);
            waited += ACTIVATION_POLL_MS;
        }
    }

    /// The person is using `app`: its window is in front, it was while they used the mouse
    /// or keyboard lately, or their mouse is over it. True also when that cannot be told.
    pub(super) fn in_use(&mut self, app: &AppId) -> bool {
        if self.backend.desktop() != Desktop::Normal {
            return true;
        }
        let Some(front) = self.backend.keyboard_focus() else {
            return true;
        };
        if front.app.as_ref() == Some(app) {
            return true;
        }
        let Some(recent) = self.backend.person_recent(PERSON_MS) else {
            return true;
        };
        if recent.apps.contains(app) {
            return true;
        }
        recent.mouse
            && self.backend.cursor().map_or(true, |at| {
                self.backend
                    .window_at(at)
                    .is_some_and(|t| t.app.as_ref() == Some(app))
            })
    }
}
