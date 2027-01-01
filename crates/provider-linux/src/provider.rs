//! The Linux provider's logic, over a [`Backend`]: what each action sends, where its input
//! may land, what it needs first, and what it must release. Nothing here calls the OS.

mod background;
mod focus;

use focus::{leaves_field, Focus, Place};

use crate::backend::{Backend, CaptureRequest, Hit, InputEvent, Keysym, MouseButton, SessionKind};
use crate::elements::{window_app, Secure};
use crate::ids::{window_owner, window_xid};
use crate::keys;
use dewee_desktop_control::{
    ActionOutput, AppId, BackgroundSupport, Button, CaptureTarget, DesktopAction, DesktopProvider,
    DisplayInfo, ElementHandle, ElementLanes, ElementNode, ElementQuery, FocusConstraint,
    FoundElements, Frame, ImageFormat, Key, Modifier, OsPoint, Permission, Picture, ProviderError,
    ProviderInfo, Region, WindowBinding, WindowId, WindowInfo,
};
use dewee_device_broker::{LaneState, Resolved, StopLane, TargetState};
use dewee_device_protocol::TargetId;
use dewee_provider_shared::{
    cursor_pixel, drag_path, hit_allowed, keys_allowed, plan_capture, ActionWatch, Drag,
    OwnProcesses, DRAG_STEPS,
};
use std::collections::hash_map::DefaultHasher;
use std::collections::BTreeSet;
use std::hash::{Hash, Hasher};
use std::sync::Arc;

/// The provider's name, as the broker reports it on attach.
pub const PROVIDER_NAME: &str = "linux-native";

/// Pause between two steps of a drag, so apps see a movement.
const DRAG_STEP_MS: u64 = 8;
/// Pause between the clicks of a double click, well inside any double-click time.
const CLICK_GAP_MS: u64 = 30;
/// The most UTF-16 units typed between two checks of what has the focus.
const PIECE_UNITS: usize = 20;
/// Pause between two pieces of typed text, so a program that moves the focus by itself as
/// text arrives has a moment to say so before the next check.
const PIECE_PAUSE_MS: u64 = 5;
/// Pause between two asks whether the next character can be typed.
const TYPE_WAIT_MS: u64 = 10;
/// Longest single sleep of `observe.wait`, so a stop ends it early.
const WAIT_SLICE_MS: u64 = 50;
/// How many element lanes a backend that makes them gets: element commands on two
/// applications at once.
const ELEMENT_LANES: usize = 2;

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
/// Nothing is typed, and no key but Tab and Escape is pressed, while the accessibility bus
/// shows a password field with the keyboard focus; it is asked again before every piece of
/// text and after input that can move the focus. A program that publishes nothing there is
/// typed into.
///
/// Input needs the stop hotkey: without it every input action is refused as
/// `unsupported_environment`. A stop of the lane given to [`LinuxProvider::interrupt_on`]
/// ends an action between two events, and so does the person using the mouse or keyboard
/// after the action began, where their input is watched (X11; Wayland reports none).
/// Whatever ends an action, every key and button this provider pressed is released.
#[derive(Debug)]
pub struct LinuxProvider<B: Backend> {
    backend: B,
    /// Keys pressed and not yet released.
    held_keys: BTreeSet<Keysym>,
    /// Buttons pressed and not yet released.
    held_buttons: BTreeSet<MouseButton>,
    interrupt: Option<Arc<StopLane>>,
    /// Processes whose windows input never reaches: Dewee Desktop and this broker.
    own: OwnProcesses,
    /// Password fields seen by the element actions and the checks before typing.
    secure: Secure,
    /// Where the focus may have gone since it was last known.
    focus: Focus,
}

/// Where an action stands: before any input was sent, a refusal means nothing happened.
struct Progress {
    started: bool,
    /// Whether the person takes over while it runs.
    person: ActionWatch,
    /// Where the text or keys checked last went, until this action moves the focus.
    into: Option<Place>,
}

impl Progress {
    /// The error for a refusal for `reason`: once input was sent, the outcome is unknown.
    fn fail(&self, reason: ProviderError) -> ProviderError {
        if self.started {
            ProviderError::FailedAfterStart
        } else {
            reason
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
            own: OwnProcesses::of_this_process(),
            secure: Secure::default(),
            focus: Focus::default(),
        }
    }

    /// Takes `own` as the processes whose windows input never reaches, instead of this
    /// process and its parent. For tests and the self-test only, which drive their own
    /// windows; a release build cannot turn the refusal off.
    #[cfg(any(test, feature = "selftest"))]
    pub fn own_processes(mut self, own: OwnProcesses) -> Self {
        self.own = own;
        self
    }

    /// True when the window `id` names belongs to one of [`OwnProcesses`].
    fn is_own(&self, id: &WindowId) -> bool {
        window_owner(id).is_some_and(|o| self.own.contains(o.pid))
    }

    /// True when a grab's likely holder is one of [`OwnProcesses`].
    fn grab_is_own(&self) -> bool {
        self.backend
            .grab_owner()
            .is_some_and(|g| self.is_own(&g.window))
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

    /// The backend, for a test to change what it reports.
    #[cfg(test)]
    pub(crate) fn backend_mut(&mut self) -> &mut B {
        &mut self.backend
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
        let person = ActionWatch::begin(self.backend.seconds_since_human_input());
        Ok(Progress {
            started: false,
            person,
            into: None,
        })
    }

    /// True when the person used the mouse or keyboard since the action began.
    fn person_acted(&self, progress: &Progress) -> bool {
        progress
            .person
            .taken_over(|| self.backend.seconds_since_human_input())
    }

    /// Fails the action for `reason`, releasing everything held first.
    fn abort(&mut self, progress: &Progress, reason: ProviderError) -> ProviderError {
        self.release_all();
        progress.fail(reason)
    }

    /// Before every event but a release: the stop hotkey is still active (on Wayland the
    /// person or the compositor can unbind it at any time), and no authentication prompt
    /// is on screen, read now, as one can appear in the middle of an action. On X11 the
    /// prompt costs one round trip for the client list and two per managed window, before
    /// every event.
    fn may_continue(&self) -> Result<(), ProviderError> {
        if !self.backend.stop_hotkey_active() {
            Err(ProviderError::UnsupportedEnvironment)
        } else if self.backend.screen_locked() {
            Err(ProviderError::ScreenLocked)
        } else if self.backend.permission_prompt_on_screen() {
            Err(ProviderError::PermissionPrompt)
        } else {
            Ok(())
        }
    }

    /// While another client holds the keyboard or pointer, input goes to it. X11 does not
    /// say which client that is, so it is allowed only when all of these hold:
    /// - the topmost override-redirect window says it is a menu, its owner is identified,
    ///   and it is no lock screen or authentication prompt;
    /// - the window with keyboard focus belongs to the same process as that menu;
    /// - under `app:`, that is the app, and it has focus; under `window:`, the menu belongs
    ///   to the process owning the window, and that window has focus.
    ///
    /// One case passes that should not: the focused app shows a menu that does not hold
    /// the grab, while another client, not a known lock screen or prompt, holds the
    /// keyboard or pointer without taking focus. Input then goes to that client. X11 gives
    /// no way to tell the two apart.
    fn grab_ok(&self, focus: &FocusConstraint) -> bool {
        let Some(popup) = self.backend.grab_owner() else {
            return false;
        };
        if popup.secure || !popup.menu {
            return false;
        }
        let Some(popup_owner) = window_owner(&popup.window) else {
            return false;
        };
        let Some(focused) = self.backend.keyboard_focus() else {
            return false;
        };
        if focused.window.as_ref().and_then(window_owner) != Some(popup_owner) {
            return false;
        }
        match focus {
            FocusConstraint::Device => true,
            FocusConstraint::Except(_) => {
                !focus.excludes(&popup.app) && keys_allowed(focus, &focused)
            }
            FocusConstraint::App(app) => popup.app == *app && keys_allowed(focus, &focused),
            FocusConstraint::Window(id) => {
                window_owner(id) == Some(popup_owner) && keys_allowed(focus, &focused)
            }
        }
    }

    /// Before a key event: under a keyboard grab, the grab's holder allowed, else
    /// [`ProviderError::SecureInput`]; without one, the focused window allowed, and, for a
    /// key press, no other client grabbed that key with the held modifiers on the whole
    /// screen.
    fn keys_ok(&self, focus: &FocusConstraint, event: &InputEvent) -> Result<(), ProviderError> {
        let grabbed = self.backend.keyboard_grabbed();
        let focused_own = self
            .backend
            .keyboard_focus()
            .and_then(|f| f.window)
            .is_some_and(|w| self.is_own(&w));
        if focused_own || (grabbed && self.grab_is_own()) {
            return Err(ProviderError::OwnWindow);
        }
        if grabbed {
            return if self.grab_ok(focus) {
                Ok(())
            } else {
                Err(ProviderError::SecureInput)
            };
        }
        if *focus == FocusConstraint::Device {
            return Ok(());
        }
        let pressed = match event {
            InputEvent::KeyDown { key } => Some(*key),
            InputEvent::Char { c } => keys::char_keysym(*c),
            _ => None,
        };
        if let Some(key) = pressed {
            let held: Vec<Keysym> = self.held_keys.iter().copied().collect();
            if self.backend.key_grabbed_elsewhere(key, &held) {
                return Err(ProviderError::TargetGone);
            }
        }
        let allowed = self
            .backend
            .keyboard_focus()
            .is_some_and(|f| keys_allowed(focus, &f));
        allowed.then_some(()).ok_or(ProviderError::TargetGone)
    }

    /// Before a pointer event at `at`: under a pointer grab, the grab's holder allowed;
    /// else the topmost window under it allowed.
    fn point_ok(&self, focus: &FocusConstraint, at: OsPoint) -> Result<(), ProviderError> {
        let allowed = if self.backend.pointer_grabbed() {
            if self.grab_is_own() {
                return Err(ProviderError::OwnWindow);
            }
            self.grab_ok(focus)
        } else {
            match self.backend.window_at(at) {
                Hit::Window(w) if self.is_own(&w.id) => return Err(ProviderError::OwnWindow),
                // Under a device constraint input may land anywhere else, also where the
                // window tree cannot be read (Wayland gives no window tree).
                _ if *focus == FocusConstraint::Device => true,
                Hit::Unreadable => false,
                Hit::Nothing => hit_allowed(focus, None),
                Hit::Window(w) => hit_allowed(focus, Some(&w)),
            }
        };
        allowed.then_some(()).ok_or(ProviderError::TargetGone)
    }

    /// Checks that no stop came and, unless the event only releases something, `check`,
    /// that the screen is not locked, that no authentication prompt is on screen and that
    /// the person has not taken over;
    /// then sends one event and tracks what it holds. A refusal or failure after any input
    /// was sent is an unknown outcome.
    fn send(
        &mut self,
        event: InputEvent,
        check: Option<Check>,
        focus: &FocusConstraint,
        progress: &mut Progress,
    ) -> Result<(), ProviderError> {
        if self.interrupted() {
            return Err(self.abort(progress, ProviderError::TargetGone));
        }
        let release = matches!(
            event,
            InputEvent::KeyUp { .. } | InputEvent::ButtonUp { .. }
        );
        if !release && self.person_acted(progress) {
            return Err(self.abort(progress, ProviderError::TakenOver));
        }
        // Waited for before the checks below, so that they see the screen as it is when
        // the button goes down.
        if matches!(event, InputEvent::ButtonDown { .. }) {
            self.ready_to_press(progress)?;
        }
        let verdict =
            if release { Ok(()) } else { self.may_continue() }.and_then(|()| match check {
                None => Ok(()),
                Some(Check::Keys) => self.keys_ok(focus, &event),
                Some(Check::Point(at)) => self.point_ok(focus, at),
                Some(Check::KeysAndPoint(at)) => self
                    .keys_ok(focus, &event)
                    .and_then(|()| self.point_ok(focus, at)),
            });
        if let Err(reason) = verdict {
            return Err(self.abort(progress, reason));
        }
        if let Err(e) = self.backend.post(&event) {
            if progress.started {
                return Err(self.abort(progress, ProviderError::FailedAfterStart));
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

    /// Waits until a button may go down, ending early on a stop or a takeover.
    fn ready_to_press(&mut self, progress: &Progress) -> Result<(), ProviderError> {
        while !self.backend.ready_to_press() {
            if self.interrupted() {
                return Err(self.abort(progress, ProviderError::TargetGone));
            }
            if self.person_acted(progress) {
                return Err(self.abort(progress, ProviderError::TakenOver));
            }
            self.backend.sleep_ms(TYPE_WAIT_MS);
        }
        // The wait may have outlasted the action, and the person may have taken over while
        // the last ask was answered.
        if self.interrupted() {
            return Err(self.abort(progress, ProviderError::TargetGone));
        }
        if self.person_acted(progress) {
            return Err(self.abort(progress, ProviderError::TakenOver));
        }
        Ok(())
    }

    /// Waits until the backend can type `c`, ending early on a stop or a takeover.
    fn ready_to_type(&mut self, c: char, progress: &Progress) -> Result<(), ProviderError> {
        loop {
            if self.interrupted() {
                return Err(self.abort(progress, ProviderError::TargetGone));
            }
            if self.person_acted(progress) {
                return Err(self.abort(progress, ProviderError::TakenOver));
            }
            match self.backend.ready_to_type(c) {
                Ok(true) => return Ok(()),
                Ok(false) => self.backend.sleep_ms(TYPE_WAIT_MS),
                Err(reason) => return Err(self.abort(progress, reason)),
            }
        }
    }

    fn type_text(&mut self, text: &str, focus: &FocusConstraint) -> Result<(), ProviderError> {
        let mut progress = self.start(focus)?;
        // Every character is checked before any is typed: none is ever skipped.
        let typable = |c: char| matches!(c, '\n' | '\r' | '\t') || keys::char_keysym(c).is_some();
        if !text.chars().all(typable) {
            return Err(self.abort(&progress, ProviderError::UnsupportedAction));
        }
        // With Control, Meta, Alt, Super or Hyper held, typed characters would be
        // shortcuts: typing then is not supported.
        if self
            .held_keys
            .iter()
            .any(|k| keys::is_shortcut_modifier(*k))
        {
            return Err(self.abort(&progress, ProviderError::UnsupportedAction));
        }
        // Left over from an action that ended early.
        self.backend.typing_unconfirmed();
        self.focus.stayed.clear();
        let asks = self.can_ask();
        // Text came before the Tab or Enter just sent, and one was just sent.
        let (mut after_text, mut before_move, mut moving) = (false, false, false);
        for piece in typing_pieces(text) {
            if !std::mem::take(&mut moving) && progress.started && asks {
                self.backend.sleep_ms(PIECE_PAUSE_MS);
            }
            self.guard_text(focus, &mut progress, before_move)?;
            match piece {
                Piece::Key(key) => {
                    // Where the check just made found the focus.
                    let from = progress.into.take();
                    let check = Some(Check::Keys);
                    self.send(InputEvent::KeyDown { key }, check, focus, &mut progress)?;
                    self.send(InputEvent::KeyUp { key }, None, focus, &mut progress)?;
                    self.focus_may_move(from, Some(key));
                    (before_move, after_text, moving) = (after_text, false, true);
                }
                Piece::Text(chars) => {
                    for c in chars.chars() {
                        self.ready_to_type(c, &progress)?;
                        let event = InputEvent::Char { c };
                        self.send(event, Some(Check::Keys), focus, &mut progress)?;
                    }
                    after_text = true;
                }
            }
        }
        // The next command's checks must see where a last Tab or Enter went. A program may
        // also move the focus on as text arrives, from one digit's field to the next.
        if moving {
            self.settle_focus(before_move);
        } else {
            let into = progress.into.take();
            self.focus_may_move(into, None);
        }
        // Everything was sent, but not all of it surely arrived.
        if self.backend.typing_unconfirmed() {
            return Err(progress.fail(ProviderError::FailedAfterStart));
        }
        Ok(())
    }

    fn key_press(
        &mut self,
        modifiers: &[Modifier],
        key: Option<Key>,
        focus: &FocusConstraint,
    ) -> Result<(), ProviderError> {
        let guarded = !leaves_field(key);
        let key = match key {
            Some(k) => Some(keys::key(k).ok_or(ProviderError::UnsupportedAction)?),
            None => None,
        };
        let mut progress = self.start(focus)?;
        self.focus.stayed.clear();
        // Checked before a modifier is held, and again before the key.
        if guarded {
            self.guard_text(focus, &mut progress, false)?;
        }
        let held = self.press_modifiers(modifiers, Check::Keys, focus, &mut progress)?;
        if guarded {
            self.guard_text(focus, &mut progress, false)?;
        }
        // Where the check just made found the focus; asked only where none was made.
        let from = progress.into.take().or_else(|| self.focus_before());
        if let Some(key) = key {
            let check = Some(Check::Keys);
            self.send(InputEvent::KeyDown { key }, check, focus, &mut progress)?;
            self.send(InputEvent::KeyUp { key }, None, focus, &mut progress)?;
        }
        self.release_modifiers(&held, focus, &mut progress)?;
        self.focus_may_move(from, key);
        // Waited out as within a typed text: the next command may type where it went.
        if key.is_some_and(|k| k == keys::TAB || k == keys::RETURN) {
            self.settle_focus(false);
        }
        Ok(())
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
        // A middle click pastes the selection where it lands, so what is there must be
        // known to take no password: on Wayland it cannot be.
        if button == MouseButton::Middle && self.click_target(at).password != Some(false) {
            return Err(self.abort(&progress, ProviderError::SecureInput));
        }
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
        // Asked with nothing held, as the program may take long to answer. A stop or the
        // person meanwhile ends the action before the next event.
        let mut target = Some(self.click_target(at));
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
            if let Some(target) = target.take() {
                self.clicked(target);
            }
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
        let progress = self.start(focus)?;
        dewee_provider_shared::drag(
            &mut Dragging {
                provider: self,
                focus,
                progress,
                to,
            },
            from,
            to,
        )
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

/// A typed text cut for checking: Tab and Enter, which move the focus, on their own, and
/// the rest in pieces of at most [`PIECE_UNITS`].
enum Piece<'a> {
    Key(Keysym),
    Text(&'a str),
}

fn typing_pieces(text: &str) -> Vec<Piece<'_>> {
    let mut pieces = Vec::new();
    let (mut start, mut units) = (0, 0);
    for (i, c) in text.char_indices() {
        let key = match c {
            '\n' | '\r' => Some(keys::RETURN),
            '\t' => Some(keys::TAB),
            _ => None,
        };
        if key.is_some() || units + c.len_utf16() > PIECE_UNITS {
            if start < i {
                pieces.push(Piece::Text(&text[start..i]));
            }
            (start, units) = (i, 0);
        }
        match key {
            Some(key) => {
                pieces.push(Piece::Key(key));
                start = i + c.len_utf8();
            }
            None => units += c.len_utf16(),
        }
    }
    if start < text.len() {
        pieces.push(Piece::Text(&text[start..]));
    }
    pieces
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
            // X11 names the window under the pointer and its owner; Wayland does not.
            reads_window_owners: self.backend.session() == SessionKind::X11,
        }
    }

    fn background_support(&self) -> BackgroundSupport {
        self.support()
    }

    fn app_identity(&self, app: &AppId) -> Option<Vec<String>> {
        self.identity(app)
    }

    /// No system interface used here says which document a window shows.
    fn window_document(&self, _app: &AppId, _window: &WindowId) -> Option<String> {
        None
    }

    fn element_lanes(&self) -> Option<ElementLanes> {
        let backend = self.backend.element_backend()?;
        let (own, secure) = (self.own.clone(), self.secure.clone());
        let element_acted_at = self.focus.element_acted_at.clone();
        Some(ElementLanes {
            count: ELEMENT_LANES,
            factory: Arc::new(move |interrupt| {
                let backend = backend().ok_or(ProviderError::UnsupportedEnvironment)?;
                let mut lane = LinuxProvider::new(backend).interrupt_on(interrupt);
                // The same processes are refused, and a password field stays one, on
                // every lane. What a lane changes is waited for before this provider
                // types.
                lane.own = own.clone();
                lane.secure = secure.clone();
                lane.focus.element_acted_at = element_acted_at.clone();
                Ok(Box::new(lane) as Box<dyn DesktopProvider>)
            }),
        })
    }

    fn preflight_elements(&mut self, app: &AppId) -> Result<(), ProviderError> {
        self.check_elements(app)
    }

    fn find_elements(
        &mut self,
        app: &AppId,
        query: &ElementQuery,
    ) -> Result<FoundElements, ProviderError> {
        self.find_in(app, query)
    }

    fn read_element(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
    ) -> Result<ElementNode, ProviderError> {
        self.read_one(app, handle)
    }

    fn press_element(&mut self, app: &AppId, handle: &ElementHandle) -> Result<(), ProviderError> {
        self.press_one(app, handle)
    }

    fn set_element_value(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
        value: &str,
    ) -> Result<(), ProviderError> {
        self.set_one(app, handle, value)
    }

    fn person_using(&mut self, app: &AppId) -> bool {
        self.person_on(app)
    }

    fn bind_window(
        &mut self,
        app: &AppId,
        window: &WindowId,
    ) -> Result<WindowBinding, ProviderError> {
        self.bind_picture(app, window)
    }

    fn picture_window(
        &mut self,
        _app: &AppId,
        binding: &WindowBinding,
        max_width: Option<u32>,
        format: ImageFormat,
        quality: u8,
    ) -> Result<Picture, ProviderError> {
        let image = self.backend.picture_window(binding)?;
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
        let refused_in_password = match action {
            DesktopAction::TypeText { .. } => true,
            DesktopAction::KeyPress { combo } => !leaves_field(combo.key),
            _ => false,
        };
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
            // Whose grab it is can be told only from a menu on top; the focus and the
            // constraint are checked before each event.
            let safe_grab = || {
                self.backend
                    .grab_owner()
                    .is_some_and(|o| o.menu && !o.secure)
            };
            if keyboard && self.backend.keyboard_grabbed() && !safe_grab() {
                return Err(ProviderError::SecureInput);
            }
            if refused_in_password {
                self.preflight_password()?;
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
                let from = self.focus_before();
                self.backend.open_app(app)?;
                self.focus_may_move(from, None);
                ActionOutput::Done
            }
            DesktopAction::FocusApp { app } => {
                if !focus.allows_app(app, self.constrained_app(focus).as_ref()) {
                    return Err(ProviderError::TargetGone);
                }
                let from = self.focus_before();
                self.backend.activate_app(app)?;
                self.focus_may_move(from, None);
                ActionOutput::Done
            }
            DesktopAction::FocusWindow { window } => {
                let w = self.window(window).ok_or(ProviderError::TargetGone)?;
                if !focus.allows(Some(&w)) {
                    return Err(ProviderError::TargetGone);
                }
                let from = self.focus_before();
                self.backend.raise_window(&w)?;
                self.focus_may_move(from, None);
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
        } else if let Some(w) = id.strip_prefix("window:").filter(|w| w.starts_with("ax.")) {
            // A window of an element action, known to the accessibility tree alone.
            match self
                .backend
                .accessibility()
                .and_then(|a11y| window_app(a11y.as_ref(), w))
            {
                Some(app) => Resolved::Window {
                    app_id: app.as_str().to_owned(),
                },
                None => Resolved::Missing,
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

    fn displays(&self) -> Vec<DisplayInfo> {
        self.backend.displays()
    }

    fn drawn_apps(&self) -> Option<Vec<AppId>> {
        self.backend.drawn_apps()
    }

    fn app_aliases(&self, apps: &[AppId]) -> Vec<Vec<AppId>> {
        let (entries, running) = self.backend.app_names();
        apps.iter()
            .map(|app| crate::names::aliases(app, &entries, &running))
            .collect()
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

/// A drag in progress, in the order [`dewee_provider_shared::drag`] gives.
struct Dragging<'a, B: Backend> {
    provider: &'a mut LinuxProvider<B>,
    focus: &'a FocusConstraint,
    progress: Progress,
    to: OsPoint,
}

impl<B: Backend> Drag for Dragging<'_, B> {
    fn displays(&self) -> Vec<DisplayInfo> {
        // On X11 the monitors RandR reports, so a gap between two is off them.
        self.provider.backend.displays()
    }

    fn drop_allowed(&mut self, to: OsPoint) -> Result<(), ProviderError> {
        self.provider.point_ok(self.focus, to)
    }

    fn press(&mut self, from: OsPoint) -> Result<(), ProviderError> {
        let at_from = Some(Check::Point(from));
        let p = &mut *self.provider;
        // With the button held, a stop or the person taking over releases it wherever the
        // pointer has got to, and a drop there is input to what lies under it: under a
        // constraint, nothing but what it allows may be on the path.
        let guard_path = |p: &LinuxProvider<B>, focus: &FocusConstraint, to| {
            if *focus == FocusConstraint::Device {
                return Ok(());
            }
            drag_path(from, to, DRAG_STEPS)
                .into_iter()
                .try_for_each(|at| p.point_ok(focus, at))
        };
        guard_path(p, self.focus, self.to)?;
        p.send(
            InputEvent::PointerMove { at: from },
            at_from,
            self.focus,
            &mut self.progress,
        )?;
        let down = InputEvent::ButtonDown {
            button: MouseButton::Left,
        };
        let target = p.click_target(from);
        // The program may have taken long to answer: a window may have come up meanwhile.
        if let Err(reason) = guard_path(p, self.focus, self.to) {
            return Err(p.abort(&self.progress, reason));
        }
        p.send(down, at_from, self.focus, &mut self.progress)?;
        p.clicked(target);
        Ok(())
    }

    fn pause(&mut self) {
        self.provider.backend.sleep_ms(DRAG_STEP_MS);
    }

    fn stopped(&self) -> bool {
        self.provider.interrupted()
    }

    fn taken_over(&mut self) -> bool {
        self.provider.person_acted(&self.progress)
    }

    fn may_continue(&mut self) -> Result<(), ProviderError> {
        self.provider.may_continue()
    }

    fn step(&mut self, at: OsPoint) -> Result<(), ProviderError> {
        self.provider
            .backend
            .post(&InputEvent::PointerMove { at })
            .map_err(|_| ProviderError::FailedAfterStart)
    }

    fn abort(&mut self, reason: ProviderError) -> ProviderError {
        self.provider.abort(&self.progress, reason)
    }

    fn drop_back(&mut self, from: OsPoint, reason: ProviderError) -> ProviderError {
        let _ = self
            .provider
            .backend
            .post(&InputEvent::PointerMove { at: from });
        self.abort(reason)
    }

    fn release(&mut self, to: OsPoint) -> Result<(), ProviderError> {
        let up = InputEvent::ButtonUp {
            button: MouseButton::Left,
        };
        self.provider
            .send(up, Some(Check::Point(to)), self.focus, &mut self.progress)
    }
}

#[cfg(test)]
#[path = "provider_tests.rs"]
pub(crate) mod tests;
