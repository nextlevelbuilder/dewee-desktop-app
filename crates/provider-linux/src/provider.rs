//! The Linux provider's logic, over a [`Backend`]: what each action sends, where its input
//! may land, what it needs first, and what it must release. Nothing here calls the OS.

use crate::backend::{Backend, CaptureRequest, Hit, InputEvent, Keysym, MouseButton, SessionKind};
use crate::ids::{window_owner, window_xid};
use crate::keys;
use dewee_desktop_control::{
    ActionOutput, AppId, Button, CaptureTarget, DesktopAction, DesktopProvider, FocusConstraint,
    Frame, ImageFormat, Key, Modifier, OsPoint, Permission, ProviderError, ProviderInfo, Region,
    WindowId, WindowInfo,
};
use dewee_device_broker::{LaneState, Resolved, StopLane, TargetState};
use dewee_device_protocol::TargetId;
use dewee_provider_shared::{cursor_pixel, hit_allowed, keys_allowed, plan_capture};
use std::collections::hash_map::DefaultHasher;
use std::collections::BTreeSet;
use std::hash::{Hash, Hasher};
use std::sync::Arc;

/// The provider's name, as the broker reports it on attach.
pub const PROVIDER_NAME: &str = "linux-native";

/// Steps of a drag between its two ends.
const DRAG_STEPS: u32 = 10;
/// Pause between two steps of a drag, so apps see a movement.
const DRAG_STEP_MS: u64 = 8;
/// Pause between the clicks of a double click, well inside any double-click time.
const CLICK_GAP_MS: u64 = 30;
/// Longest single sleep of `observe.wait`, so a stop ends it early.
const WAIT_SLICE_MS: u64 = 50;

/// The Linux provider: X11 (XTest input, every window visible) or Wayland (the
/// xdg-desktop-portal RemoteDesktop and ScreenCast sessions). Reach it only through
/// `ControlSession`.
///
/// Input lands only where the command's [`FocusConstraint`] allows, read from the OS
/// immediately before every event: the window with keyboard focus before every key event,
/// modifier and typed character, and the topmost window under the point, across the root
/// window's whole tree, before every pointer event. Under a `window:` or `app:` constraint
/// a window whose owner cannot be identified is refused. On Wayland neither focus nor
/// windows can be read, so input is allowed only on the whole computer.
///
/// Input needs the stop hotkey: without it every input action is refused as
/// `unsupported_environment`. A stop of the lane given to [`LinuxProvider::interrupt_on`]
/// ends an action between two events, and whatever ends an action, every key and button
/// this provider pressed is released.
#[derive(Debug)]
pub struct LinuxProvider<B: Backend> {
    backend: B,
    /// Keys pressed and not yet released.
    held_keys: BTreeSet<Keysym>,
    /// Buttons pressed and not yet released.
    held_buttons: BTreeSet<MouseButton>,
    interrupt: Option<Arc<StopLane>>,
}

/// Where an action stands: before any input was sent, a refusal means nothing happened.
struct Progress {
    started: bool,
}

impl Progress {
    fn fail(&self) -> ProviderError {
        if self.started {
            ProviderError::FailedAfterStart
        } else {
            ProviderError::TargetGone
        }
    }
}

/// What must hold where an event lands, checked immediately before it.
#[derive(Clone, Copy)]
enum Check {
    /// The window with keyboard focus.
    Keys,
    /// The window under the point.
    Point(OsPoint),
    /// Both: a modifier pressed for a click goes to the focused window, the click under the
    /// point.
    KeysAndPoint(OsPoint),
}

impl<B: Backend> LinuxProvider<B> {
    /// A provider over `backend`.
    pub fn new(backend: B) -> Self {
        Self {
            backend,
            held_keys: BTreeSet::new(),
            held_buttons: BTreeSet::new(),
            interrupt: None,
        }
    }

    /// Ends an action between two input events once `lane` is no longer running, for
    /// example when the stop hotkey stops the device lane during a long typed text.
    pub fn interrupt_on(mut self, lane: Arc<StopLane>) -> Self {
        self.interrupt = Some(lane);
        self
    }

    /// The backend.
    pub fn backend(&self) -> &B {
        &self.backend
    }

    fn interrupted(&self) -> bool {
        self.interrupt
            .as_ref()
            .is_some_and(|lane| lane.state() != LaneState::Running)
    }

    /// The start of an action under `focus`: nothing sent yet. On Wayland, where neither
    /// focus nor windows can be read, only the whole computer is allowed.
    fn start(&self, focus: &FocusConstraint) -> Result<Progress, ProviderError> {
        if self.backend.session() == SessionKind::Wayland && *focus != FocusConstraint::Device {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        Ok(Progress { started: false })
    }

    /// Fails the action, releasing everything held first.
    fn abort(&mut self, progress: &Progress) -> ProviderError {
        self.release_all();
        progress.fail()
    }

    /// While another client holds the keyboard or pointer, input goes to it: allowed only
    /// when its popup's owner is identified, not a secure prompt, and, under `app:`, that
    /// app, or under `window:`, the very process owning the window.
    fn grab_ok(&self, focus: &FocusConstraint) -> bool {
        let Some(owner) = self.backend.grab_owner() else {
            return false;
        };
        if owner.secure {
            return false;
        }
        match focus {
            FocusConstraint::Device => true,
            FocusConstraint::App(app) => owner.app == *app,
            FocusConstraint::Window(id) => {
                window_owner(id).is_some() && window_owner(id) == window_owner(&owner.window)
            }
        }
    }

    /// Before a key event: under a keyboard grab, the grab's owner allowed; else the
    /// focused window allowed, and, for a key press, no other client grabbed that key with
    /// the held modifiers on the whole screen.
    fn keys_ok(&self, focus: &FocusConstraint, event: &InputEvent) -> bool {
        if self.backend.keyboard_grabbed() {
            return self.grab_ok(focus);
        }
        if *focus == FocusConstraint::Device {
            return true;
        }
        let pressed = match event {
            InputEvent::KeyDown { key } => Some(*key),
            InputEvent::Char { c } => keys::char_keysym(*c),
            _ => None,
        };
        if let Some(key) = pressed {
            let held: Vec<Keysym> = self.held_keys.iter().copied().collect();
            if self.backend.key_grabbed_elsewhere(key, &held) {
                return false;
            }
        }
        self.backend
            .keyboard_focus()
            .is_some_and(|f| keys_allowed(focus, &f))
    }

    /// Before a pointer event at `at`: under a pointer grab, the grab's owner allowed; else
    /// the topmost window under it allowed.
    fn point_ok(&self, focus: &FocusConstraint, at: OsPoint) -> bool {
        if self.backend.pointer_grabbed() {
            return self.grab_ok(focus);
        }
        match focus {
            FocusConstraint::Device => true,
            _ => match self.backend.window_at(at) {
                Hit::Unreadable => false,
                Hit::Nothing => hit_allowed(focus, None),
                Hit::Window(w) => hit_allowed(focus, Some(&w)),
            },
        }
    }

    /// Checks `check` (and, once input was sent, that no stop came), then sends one event
    /// and tracks what it holds. A refusal or failure after any input was sent is an
    /// unknown outcome.
    fn send(
        &mut self,
        event: InputEvent,
        check: Option<Check>,
        focus: &FocusConstraint,
        progress: &mut Progress,
    ) -> Result<(), ProviderError> {
        let allowed = match check {
            None => true,
            Some(Check::Keys) => self.keys_ok(focus, &event),
            Some(Check::Point(at)) => self.point_ok(focus, at),
            Some(Check::KeysAndPoint(at)) => {
                self.keys_ok(focus, &event) && self.point_ok(focus, at)
            }
        };
        if (progress.started && self.interrupted()) || !allowed {
            return Err(self.abort(progress));
        }
        if let Err(e) = self.backend.post(&event) {
            if progress.started {
                return Err(self.abort(progress));
            }
            self.release_all();
            return Err(e);
        }
        progress.started = true;
        match event {
            InputEvent::ButtonDown { button } => {
                self.held_buttons.insert(button);
            }
            InputEvent::ButtonUp { button } => {
                self.held_buttons.remove(&button);
            }
            InputEvent::KeyDown { key } => {
                self.held_keys.insert(key);
            }
            InputEvent::KeyUp { key } => {
                self.held_keys.remove(&key);
            }
            InputEvent::PointerMove { .. }
            | InputEvent::Scroll { .. }
            | InputEvent::Char { .. } => {}
        }
        Ok(())
    }

    /// Presses `modifiers` in order, each checked by `check`; returns their keysyms.
    fn press_modifiers(
        &mut self,
        modifiers: &[Modifier],
        check: Check,
        focus: &FocusConstraint,
        progress: &mut Progress,
    ) -> Result<Vec<Keysym>, ProviderError> {
        let mut held = Vec::new();
        for m in modifiers {
            let key = keys::modifier(*m).ok_or(ProviderError::UnsupportedAction)?;
            self.send(InputEvent::KeyDown { key }, Some(check), focus, progress)?;
            held.push(key);
        }
        Ok(held)
    }

    /// Releases modifiers pressed by [`LinuxProvider::press_modifiers`], last first. A
    /// release is never refused: it only lets go of what this provider holds.
    fn release_modifiers(
        &mut self,
        held: &[Keysym],
        focus: &FocusConstraint,
        progress: &mut Progress,
    ) -> Result<(), ProviderError> {
        for key in held.iter().rev() {
            self.send(InputEvent::KeyUp { key: *key }, None, focus, progress)?;
        }
        Ok(())
    }

    fn type_text(&mut self, text: &str, focus: &FocusConstraint) -> Result<(), ProviderError> {
        let mut progress = self.start(focus)?;
        // With Control, Alt or Super held, typed characters would be shortcuts.
        if self
            .held_keys
            .iter()
            .any(|k| keys::is_shortcut_modifier(*k))
        {
            return Err(self.abort(&progress));
        }
        for c in text.chars() {
            let key = match c {
                '\n' | '\r' => Some(keys::RETURN),
                '\t' => Some(keys::TAB),
                _ => None,
            };
            match key {
                Some(key) => {
                    let check = Some(Check::Keys);
                    self.send(InputEvent::KeyDown { key }, check, focus, &mut progress)?;
                    self.send(InputEvent::KeyUp { key }, None, focus, &mut progress)?;
                }
                None => {
                    let event = InputEvent::Char { c };
                    self.send(event, Some(Check::Keys), focus, &mut progress)?;
                }
            }
        }
        Ok(())
    }

    fn key_press(
        &mut self,
        modifiers: &[Modifier],
        key: Option<Key>,
        focus: &FocusConstraint,
    ) -> Result<(), ProviderError> {
        let key = match key {
            Some(k) => Some(keys::key(k).ok_or(ProviderError::UnsupportedAction)?),
            None => None,
        };
        let mut progress = self.start(focus)?;
        let held = self.press_modifiers(modifiers, Check::Keys, focus, &mut progress)?;
        if let Some(key) = key {
            let check = Some(Check::Keys);
            self.send(InputEvent::KeyDown { key }, check, focus, &mut progress)?;
            self.send(InputEvent::KeyUp { key }, None, focus, &mut progress)?;
        }
        self.release_modifiers(&held, focus, &mut progress)
    }

    fn click(
        &mut self,
        at: OsPoint,
        button: Button,
        count: u8,
        modifiers: &[Modifier],
        focus: &FocusConstraint,
    ) -> Result<(), ProviderError> {
        let button = mouse_button(button);
        let mut progress = self.start(focus)?;
        // A modifier is a key event: it goes to the window with keyboard focus, so that
        // window is checked from the start, as is the one the click lands on.
        let first = if modifiers.is_empty() {
            Check::Point(at)
        } else {
            Check::KeysAndPoint(at)
        };
        self.send(
            InputEvent::PointerMove { at },
            Some(first),
            focus,
            &mut progress,
        )?;
        let held =
            self.press_modifiers(modifiers, Check::KeysAndPoint(at), focus, &mut progress)?;
        for n in 0..count {
            if n > 0 {
                self.backend.sleep_ms(CLICK_GAP_MS);
            }
            let check = Some(Check::Point(at));
            self.send(
                InputEvent::ButtonDown { button },
                check,
                focus,
                &mut progress,
            )?;
            self.send(InputEvent::ButtonUp { button }, None, focus, &mut progress)?;
        }
        self.release_modifiers(&held, focus, &mut progress)
    }

    fn drag(
        &mut self,
        from: OsPoint,
        to: OsPoint,
        focus: &FocusConstraint,
    ) -> Result<(), ProviderError> {
        let mut progress = self.start(focus)?;
        // Both ends first: a drop on another app's window is input there.
        if !self.point_ok(focus, to) {
            return Err(self.abort(&progress));
        }
        let at_from = Some(Check::Point(from));
        self.send(
            InputEvent::PointerMove { at: from },
            at_from,
            focus,
            &mut progress,
        )?;
        let down = InputEvent::ButtonDown {
            button: MouseButton::Left,
        };
        self.send(down, at_from, focus, &mut progress)?;
        for step in 1..=DRAG_STEPS {
            let t = f64::from(step) / f64::from(DRAG_STEPS);
            let at = OsPoint {
                x: from.x + (to.x - from.x) * t,
                y: from.y + (to.y - from.y) * t,
            };
            self.backend.sleep_ms(DRAG_STEP_MS);
            // With the button held, the pointer is grabbed by the window the drag started
            // in, so the steps between the ends go there; only a stop is checked.
            self.send(InputEvent::PointerMove { at }, None, focus, &mut progress)?;
        }
        let up = InputEvent::ButtonUp {
            button: MouseButton::Left,
        };
        if !self.point_ok(focus, to) {
            // Another window came under the drop point during the drag: the button goes
            // back to where the drag started, which was allowed, and is released there.
            let back = InputEvent::PointerMove { at: from };
            let _ = self.send(back, None, focus, &mut progress);
            return Err(self.abort(&progress));
        }
        self.send(up, Some(Check::Point(to)), focus, &mut progress)
    }

    fn pointer(
        &mut self,
        at: OsPoint,
        scroll: Option<(i32, i32)>,
        focus: &FocusConstraint,
    ) -> Result<(), ProviderError> {
        let mut progress = self.start(focus)?;
        let check = Some(Check::Point(at));
        self.send(InputEvent::PointerMove { at }, check, focus, &mut progress)?;
        if let Some((dx, dy)) = scroll {
            self.send(InputEvent::Scroll { dx, dy }, check, focus, &mut progress)?;
        }
        Ok(())
    }

    fn wait(&mut self, ms: u64) {
        let mut left = ms;
        while left > 0 && !self.interrupted() {
            let slice = left.min(WAIT_SLICE_MS);
            self.backend.sleep_ms(slice);
            left -= slice;
        }
    }

    fn window(&self, id: &WindowId) -> Option<WindowInfo> {
        self.backend.windows().into_iter().find(|w| w.id == *id)
    }

    /// The app owning the window `focus` names, if it exists.
    fn constrained_app(&self, focus: &FocusConstraint) -> Option<AppId> {
        match focus {
            FocusConstraint::Window(id) => self.window(id).map(|w| w.app),
            _ => None,
        }
    }

    fn capture(
        &mut self,
        target: &CaptureTarget,
        region: Option<Region>,
        max_width: Option<u32>,
        format: ImageFormat,
        quality: u8,
    ) -> Result<Frame, ProviderError> {
        let displays = self.backend.displays();
        // A window id names its owner too; the capture plan names the X window alone. The
        // window is looked up by its full id, so a reused X id of another app is gone.
        let (target, windows) = match target {
            CaptureTarget::Window(id) => {
                if self.backend.session() == SessionKind::Wayland {
                    return Err(ProviderError::UnsupportedEnvironment);
                }
                let mut w = self.window(id).ok_or(ProviderError::TargetGone)?;
                let xid = window_xid(id).ok_or(ProviderError::TargetGone)?;
                w.id = WindowId::new(xid.to_string()).map_err(|_| ProviderError::TargetGone)?;
                (CaptureTarget::Window(w.id.clone()), vec![w])
            }
            other => (other.clone(), Vec::new()),
        };
        let plan = plan_capture(&displays, &windows, &target, region, max_width)?;
        let request = CaptureRequest {
            source: plan.source,
            rect: plan.rect,
            width: plan.transform.width,
            height: plan.transform.height,
            format,
            quality,
        };
        let data = self.backend.capture(&request)?;
        let cursor = self
            .backend
            .cursor()
            .and_then(|c| cursor_pixel(&plan.transform, c));
        Ok(Frame {
            format,
            data,
            transform: plan.transform,
            cursor,
        })
    }
}

fn mouse_button(b: Button) -> MouseButton {
    match b {
        Button::Left => MouseButton::Left,
        Button::Right => MouseButton::Right,
        Button::Middle => MouseButton::Middle,
    }
}

/// True when every key and modifier of the action exists on Linux.
fn keys_supported(action: &DesktopAction) -> bool {
    match action {
        DesktopAction::KeyPress { combo } => {
            combo.modifiers.iter().all(|m| keys::modifier(*m).is_some())
                && combo.key.map_or(true, |k| keys::key(k).is_some())
        }
        DesktopAction::PointerClick { modifiers, .. } => {
            modifiers.iter().all(|m| keys::modifier(*m).is_some())
        }
        _ => true,
    }
}

/// True for the actions that need windows or apps, which Wayland does not show.
fn needs_windows(action: &DesktopAction) -> bool {
    matches!(
        action,
        DesktopAction::ListWindows { .. }
            | DesktopAction::ListApps
            | DesktopAction::OpenApp { .. }
            | DesktopAction::FocusApp { .. }
            | DesktopAction::FocusWindow { .. }
    )
}

impl<B: Backend> DesktopProvider for LinuxProvider<B> {
    fn info(&self) -> ProviderInfo {
        ProviderInfo {
            name: PROVIDER_NAME,
            actions: DesktopAction::NAMES.to_vec(),
            takeover: self.backend.takeover_support(),
        }
    }

    fn preflight(&mut self, action: &DesktopAction) -> Result<(), ProviderError> {
        if matches!(action, DesktopAction::Wait { .. }) {
            return Ok(());
        }
        let wayland = self.backend.session() == SessionKind::Wayland;
        if wayland && needs_windows(action) {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        if !keys_supported(action) {
            return Err(ProviderError::UnsupportedAction);
        }
        if action.uses_input() && !self.backend.stop_hotkey_active() {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        if self.backend.screen_locked() {
            return Err(ProviderError::ScreenLocked);
        }
        if matches!(action, DesktopAction::Capture { .. }) && !self.backend.capture_granted() {
            return Err(ProviderError::OsPermissionMissing(
                Permission::ScreenCastPortal,
            ));
        }
        if action.uses_input() {
            if !self.backend.input_granted() {
                return Err(ProviderError::OsPermissionMissing(
                    Permission::RemoteDesktopPortal,
                ));
            }
            if self.backend.permission_prompt_on_screen() {
                return Err(ProviderError::PermissionPrompt);
            }
            let keyboard = matches!(
                action,
                DesktopAction::TypeText { .. } | DesktopAction::KeyPress { .. }
            );
            let safe_grab = || self.backend.grab_owner().is_some_and(|o| !o.secure);
            if keyboard && self.backend.keyboard_grabbed() && !safe_grab() {
                return Err(ProviderError::SecureInput);
            }
        }
        Ok(())
    }

    fn perform(
        &mut self,
        action: &DesktopAction,
        points: &[OsPoint],
        focus: &FocusConstraint,
    ) -> Result<ActionOutput, ProviderError> {
        let point = |i: usize| points.get(i).copied().ok_or(ProviderError::TargetGone);
        let wayland = self.backend.session() == SessionKind::Wayland;
        if wayland && needs_windows(action) {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        Ok(match action {
            DesktopAction::ListDisplays => ActionOutput::Displays(self.backend.displays()),
            DesktopAction::Capture {
                target,
                region,
                max_width,
                format,
            } => ActionOutput::Frame(self.capture(target, *region, *max_width, *format, 100)?),
            DesktopAction::ListApps => ActionOutput::Apps(self.backend.apps()),
            DesktopAction::ListWindows { app } => ActionOutput::Windows(
                self.backend
                    .windows()
                    .into_iter()
                    .filter(|w| app.as_ref().map_or(true, |a| w.app == *a))
                    .collect(),
            ),
            DesktopAction::Wait { ms } => {
                self.wait(*ms);
                ActionOutput::Done
            }
            DesktopAction::ClipboardRead => {
                ActionOutput::Text(self.backend.clipboard_text()?.unwrap_or_default())
            }
            DesktopAction::ClipboardWrite { text } => {
                self.backend.set_clipboard_text(text)?;
                ActionOutput::Done
            }
            DesktopAction::PointerMove { .. } => {
                self.pointer(point(0)?, None, focus)?;
                ActionOutput::Done
            }
            DesktopAction::PointerScroll { dx, dy, .. } => {
                self.pointer(point(0)?, Some((*dx, *dy)), focus)?;
                ActionOutput::Done
            }
            DesktopAction::PointerClick {
                button,
                count,
                modifiers,
                ..
            } => {
                self.click(point(0)?, *button, *count, modifiers, focus)?;
                ActionOutput::Done
            }
            DesktopAction::PointerDrag { .. } => {
                self.drag(point(0)?, point(1)?, focus)?;
                ActionOutput::Done
            }
            DesktopAction::TypeText { text } => {
                self.type_text(text, focus)?;
                ActionOutput::Done
            }
            DesktopAction::KeyPress { combo } => {
                self.key_press(&combo.modifiers, combo.key, focus)?;
                ActionOutput::Done
            }
            DesktopAction::OpenApp { app } => {
                if !focus.allows_app(app, self.constrained_app(focus).as_ref()) {
                    return Err(ProviderError::TargetGone);
                }
                self.backend.open_app(app)?;
                ActionOutput::Done
            }
            DesktopAction::FocusApp { app } => {
                if !focus.allows_app(app, self.constrained_app(focus).as_ref()) {
                    return Err(ProviderError::TargetGone);
                }
                self.backend.activate_app(app)?;
                ActionOutput::Done
            }
            DesktopAction::FocusWindow { window } => {
                let w = self.window(window).ok_or(ProviderError::TargetGone)?;
                if !focus.allows(Some(&w)) {
                    return Err(ProviderError::TargetGone);
                }
                self.backend.raise_window(&w)?;
                ActionOutput::Done
            }
        })
    }

    fn recapture(
        &mut self,
        action: &DesktopAction,
        max_width: u32,
        quality: u8,
    ) -> Result<Frame, ProviderError> {
        let DesktopAction::Capture { target, region, .. } = action else {
            return Err(ProviderError::UnsupportedAction);
        };
        self.capture(target, *region, Some(max_width), ImageFormat::Jpeg, quality)
    }

    fn release_all(&mut self) {
        // Best effort: one failure must not keep the rest held.
        for button in std::mem::take(&mut self.held_buttons) {
            let _ = self.backend.post(&InputEvent::ButtonUp { button });
        }
        for key in std::mem::take(&mut self.held_keys) {
            let _ = self.backend.post(&InputEvent::KeyUp { key });
        }
    }

    fn ms_since_human_input(&mut self) -> Option<u64> {
        let secs = self.backend.seconds_since_human_input()?;
        (secs.is_finite() && secs >= 0.0).then_some((secs * 1000.0) as u64)
    }

    fn resolve(&self, target: &TargetId) -> TargetState {
        let id = target.as_str();
        let resolved = if id == "screen" {
            if self.backend.displays().is_empty() {
                Resolved::Missing
            } else {
                Resolved::Screen
            }
        } else if let Some(d) = id.strip_prefix("display:") {
            if self.backend.displays().iter().any(|x| x.id.as_str() == d) {
                Resolved::Display
            } else {
                Resolved::Missing
            }
        } else if let Some(w) = id.strip_prefix("window:") {
            match self
                .backend
                .windows()
                .into_iter()
                .find(|x| x.id.as_str() == w)
            {
                Some(x) => Resolved::Window {
                    app_id: x.app.as_str().to_owned(),
                },
                None => Resolved::Missing,
            }
        } else {
            Resolved::Missing
        };
        TargetState {
            target_id: target.clone(),
            resolved,
        }
    }

    fn display_generation(&self) -> u64 {
        let mut h = DefaultHasher::new();
        for d in self.backend.displays() {
            d.id.as_str().hash(&mut h);
            d.bounds.x.hash(&mut h);
            d.bounds.y.hash(&mut h);
            d.bounds.width.hash(&mut h);
            d.bounds.height.hash(&mut h);
            d.scale_factor.to_bits().hash(&mut h);
            d.primary.hash(&mut h);
        }
        h.finish()
    }
}

impl<B: Backend> Drop for LinuxProvider<B> {
    fn drop(&mut self) {
        self.release_all();
    }
}

#[cfg(test)]
#[path = "provider_tests.rs"]
mod tests;
