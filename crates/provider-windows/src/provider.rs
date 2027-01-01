//! The Windows provider's logic, over a [`Backend`]: what each action sends, where its input
//! may land, what is refused, and what must be released. Nothing here calls the OS.

use crate::backend::{
    Backend, CaptureRequest, Desktop, HeldInput, InputEvent, MouseButton, Target, MAX_UNICODE_UNITS,
};
use crate::keys;
use crate::state::parse_window_id;
use dewee_desktop_control::{
    ActionOutput, AppId, BackgroundSupport, Button, CaptureTarget, DesktopAction, DesktopProvider,
    DisplayInfo, ElementHandle, ElementLanes, ElementNode, ElementQuery, FocusConstraint,
    FoundElements, Frame, ImageFormat, Key, Modifier, OsPoint, Picture, ProviderError,
    ProviderInfo, Region, WindowBinding, WindowId, WindowInfo,
};
use dewee_device_broker::{LaneState, Resolved, StopLane, TargetState};
use dewee_device_protocol::TargetId;
use dewee_provider_shared::{
    cursor_pixel, drag_path, plan_capture, Drag, OwnProcesses, DRAG_STEPS,
};
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeSet, VecDeque};
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

mod elements;
mod focus;

use focus::Focus;
pub use focus::SecureCheck;
#[cfg(test)]
use focus::{FOCUS_HOLD_MS, FOCUS_MOVE_LIMIT_MS, FOCUS_REST_LIMIT_MS, FOCUS_SETTLE_MS};

/// The provider's name, as the broker reports it on attach.
pub const PROVIDER_NAME: &str = "windows-native";

/// How many element lanes a backend that makes them gets: element commands on two
/// applications at once.
const ELEMENT_LANES: usize = 2;
/// Pause between two steps of a drag, so apps see a movement.
const DRAG_STEP_MS: u64 = 8;
/// Longest single sleep of `observe.wait`, so a stop ends it early.
const WAIT_SLICE_MS: u64 = 50;
/// Pause between two pieces of typed text, so a stop or the person's input lands while the
/// rest can still be held back.
const PIECE_PAUSE_MS: u64 = 5;
/// Pause between two asks where the focus is.
const FOCUS_POLL_MS: u64 = 25;
/// The longest the focused program is given to say whether its field takes a password,
/// before typing is refused. A browser that was just opened, or a page just loaded, takes
/// a moment to describe its fields.
const PASSWORD_ANSWER_LIMIT_MS: u64 = 1_500;

/// The wait for an answer about a password field: bounded by the clock, as each ask of a
/// program that hangs takes a while itself, and not over before the second ask, as one
/// slow ask on a busy computer does not make a program that gives no answer.
struct AnswerWait {
    since_ms: u64,
    asks: u32,
}

impl AnswerWait {
    fn new(now_ms: u64) -> Self {
        Self {
            since_ms: now_ms,
            asks: 0,
        }
    }

    /// Counts an ask that did not settle it, and says whether that was the last one.
    fn over(&mut self, now_ms: u64) -> bool {
        self.asks += 1;
        self.asks > 1 && now_ms.saturating_sub(self.since_ms) >= PASSWORD_ANSWER_LIMIT_MS
    }
}

/// The Windows provider: GDI and `PrintWindow` captures, `SendInput`, window focus and the
/// clipboard. Reach it only through `ControlSession`.
///
/// Before every key event, typed piece and pointer event it checks for a stop of the lane
/// given to [`WinProvider::interrupt_on`], that the person has not used the mouse or
/// keyboard since the action began, that the desktop is the person's own and unlocked, that
/// no permission prompt is up, and that the window with keyboard focus (or under the point)
/// is allowed by the command's [`FocusConstraint`], is not Dewee Desktop's and is not
/// elevated; before keys and text also that the focus has settled and is on an element that
/// takes no password (see the `focus` module). A person who acts
/// before the first event ends the action as [`ProviderError::TakenOver`] with nothing
/// sent. Whatever ends an action, every key and button it pressed is released.
#[derive(Debug)]
pub struct WinProvider<B: Backend> {
    backend: B,
    held: HeldInput,
    interrupt: Option<Arc<StopLane>>,
    /// Processes whose windows input never reaches: Dewee Desktop and this broker.
    own: OwnProcesses,
    /// Controls that brought their application to the front when acted on.
    activating: Shared<Vec<elements::Activates>>,
    /// Password fields seen so far: one whose text is later revealed stays one.
    secure: Shared<VecDeque<ElementHandle>>,
    /// Where the focus may have gone since it was last known.
    focus: Focus,
    /// The check that last refused keys or text as into a password field.
    refused_by: Option<SecureCheck>,
}

/// The lane given to [`WinProvider::interrupt_on`] is no longer running.
fn stop_asked(interrupt: &Option<Arc<StopLane>>) -> bool {
    interrupt
        .as_ref()
        .is_some_and(|lane| lane.state() != LaneState::Running)
}

/// What the provider and its element lanes remember together. Locked for one look or entry
/// at a time, never across a call into an application.
#[derive(Debug, Default)]
struct Shared<T>(Arc<Mutex<T>>);

impl<T> Clone for Shared<T> {
    fn clone(&self) -> Self {
        Self(Arc::clone(&self.0))
    }
}

impl<T> Shared<T> {
    fn lock(&self) -> MutexGuard<'_, T> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Where an action stands: before any input was sent, a refusal means nothing happened.
#[derive(Clone, Copy)]
struct Progress {
    started: bool,
    /// The person's input seen before the action, when it is watched.
    mark: Option<u64>,
    /// The element the text or keys checked last went to, until this action moves the
    /// focus.
    into: Option<u64>,
}

impl<B: Backend> WinProvider<B> {
    /// A provider over `backend`.
    pub fn new(backend: B) -> Self {
        let own = OwnProcesses::new(&backend.own_processes());
        Self {
            backend,
            held: HeldInput::default(),
            interrupt: None,
            own,
            activating: Shared::default(),
            secure: Shared::default(),
            focus: Focus::default(),
            refused_by: None,
        }
    }

    /// Takes `own` as the processes whose windows input never reaches, instead of the
    /// backend's. For tests and the self-test only, which drive their own windows; a
    /// release build cannot turn the refusal off.
    #[cfg(any(test, feature = "selftest"))]
    pub fn own_processes(mut self, own: OwnProcesses) -> Self {
        self.own = own;
        self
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

    /// Which check last refused keys or text as into a password field.
    pub fn last_secure_check(&self) -> Option<SecureCheck> {
        self.refused_by
    }

    fn interrupted(&self) -> bool {
        stop_asked(&self.interrupt)
    }

    /// The person used the mouse or keyboard since the action began, or the watch for that
    /// was lost.
    fn taken_over(&self, progress: &Progress) -> bool {
        progress.mark.is_some() && self.backend.human_input_mark() != progress.mark
    }

    /// No stop of the lane, and the person has not taken over, also before the first event.
    fn may_go_on(&mut self, progress: &Progress) -> Result<(), ProviderError> {
        if self.interrupted() {
            return Err(self.refusal(ProviderError::TargetGone, progress));
        }
        if self.taken_over(progress) {
            return Err(self.refusal(ProviderError::TakenOver, progress));
        }
        Ok(())
    }

    /// Releases everything held and gives the error for `reason`: once input was sent, the
    /// outcome is unknown.
    fn refusal(&mut self, reason: ProviderError, progress: &Progress) -> ProviderError {
        self.release_all();
        if progress.started {
            ProviderError::FailedAfterStart
        } else {
            reason
        }
    }

    /// The desktop input would reach is the person's own, with no permission prompt on it.
    fn surface(&self) -> Result<(), ProviderError> {
        match self.backend.desktop() {
            Desktop::Locked => Err(ProviderError::ScreenLocked),
            Desktop::Secure => Err(ProviderError::PermissionPrompt),
            Desktop::Normal if self.backend.permission_prompt_on_screen() => {
                Err(ProviderError::PermissionPrompt)
            }
            Desktop::Normal => Ok(()),
        }
    }

    /// A window input may reach at all, whatever the constraint.
    fn vet(&self, target: &Target) -> Result<(), ProviderError> {
        if self.own.contains(target.pid) || self.own.contains(target.owner_pid) {
            return Err(ProviderError::OwnWindow);
        }
        if target.elevated {
            return Err(ProviderError::TargetGone);
        }
        Ok(())
    }

    /// Where keys would go now is allowed. Focus that cannot be told is refused, even on
    /// the whole computer: it may be an elevated window.
    fn key_check(&self, focus: &FocusConstraint) -> Result<(), ProviderError> {
        self.surface()?;
        let target = self
            .backend
            .keyboard_focus()
            .ok_or(ProviderError::TargetGone)?;
        self.vet(&target)?;
        allows(focus, Some(&target))
    }

    /// The window that would receive a pointer event at `at` is allowed.
    fn point_check(&self, focus: &FocusConstraint, at: OsPoint) -> Result<(), ProviderError> {
        self.surface()?;
        let target = self.backend.window_at(at);
        if let Some(target) = &target {
            self.vet(target)?;
        }
        allows(focus, target.as_ref())
    }

    /// Before a key event: no stop or takeover, and the focused window allowed.
    fn guard_keys(
        &mut self,
        focus: &FocusConstraint,
        progress: &Progress,
    ) -> Result<(), ProviderError> {
        self.may_go_on(progress)?;
        if let Err(reason) = self.key_check(focus) {
            return Err(self.refusal(reason, progress));
        }
        Ok(())
    }

    /// Before a keyboard action starts: no password field has focus, waiting for the
    /// focused program to say so. Every key and piece of text is checked again as it goes.
    fn preflight_password(&mut self) -> Result<(), ProviderError> {
        let mut wait = AnswerWait::new(self.backend.now_ms());
        loop {
            let check = match self.backend.password_focused() {
                Some(false) => return Ok(()),
                None if !wait.over(self.backend.now_ms()) && !self.interrupted() => None,
                Some(true) => Some(SecureCheck::PasswordFocusedAtStart),
                None => Some(SecureCheck::NoAnswerAtStart),
            };
            if let Some(check) = check {
                self.note_secure(check);
                return Err(ProviderError::SecureInput);
            }
            self.backend.sleep_ms(FOCUS_POLL_MS);
        }
    }

    /// Before a pointer event at `at`: no stop or takeover, and the window there allowed.
    fn guard_point(
        &mut self,
        focus: &FocusConstraint,
        at: OsPoint,
        progress: &Progress,
    ) -> Result<(), ProviderError> {
        self.may_go_on(progress)?;
        if let Err(reason) = self.point_check(focus, at) {
            return Err(self.refusal(reason, progress));
        }
        Ok(())
    }

    /// Before a drag's button goes down: [`Self::guard_point`] for `from` and, under a
    /// constraint, for every point of the way to `to`.
    fn guard_path(
        &mut self,
        focus: &FocusConstraint,
        from: OsPoint,
        to: OsPoint,
        progress: &Progress,
    ) -> Result<(), ProviderError> {
        if *focus != FocusConstraint::Device {
            for at in drag_path(from, to, DRAG_STEPS) {
                self.guard_point(focus, at, progress)?;
            }
        }
        self.guard_point(focus, from, progress)
    }

    /// The start of an action under `focus`: nothing sent yet, and the constrained app
    /// running.
    fn start(&self, focus: &FocusConstraint) -> Result<Progress, ProviderError> {
        if !matches!(focus, FocusConstraint::Device | FocusConstraint::Except(_)) {
            let app = match focus {
                FocusConstraint::App(app) => Some(app.clone()),
                _ => self.constrained_app(focus),
            };
            let pid = app
                .and_then(|app| self.backend.app_pid(&app))
                .ok_or(ProviderError::TargetGone)?;
            if self.own.contains(pid) {
                return Err(ProviderError::OwnWindow);
            }
        }
        Ok(Progress {
            started: false,
            mark: self.backend.human_input_mark(),
            into: None,
        })
    }

    /// Sends one event and tracks what it holds. A failure after any input was sent is an
    /// unknown outcome.
    fn post(&mut self, event: InputEvent, progress: &mut Progress) -> Result<(), ProviderError> {
        // A press that fails may still have gone through, so it is held until released.
        let press = matches!(
            event,
            InputEvent::KeyDown { .. } | InputEvent::MouseDown { .. }
        );
        if press {
            self.held.note(&event);
        }
        if let Err(e) = self.backend.send(&event) {
            return Err(self.refusal(e, progress));
        }
        progress.started = true;
        if !press {
            self.held.note(&event);
        }
        Ok(())
    }

    /// Presses a key and releases it.
    fn tap(
        &mut self,
        vk: u16,
        extended: bool,
        progress: &mut Progress,
    ) -> Result<(), ProviderError> {
        self.post(InputEvent::KeyDown { vk, extended }, progress)?;
        self.post(InputEvent::KeyUp { vk, extended }, progress)
    }

    /// Presses `modifiers` in order, checking `guard` before each; returns the keys held.
    fn press_modifiers(
        &mut self,
        modifiers: &[Modifier],
        progress: &mut Progress,
        guard: &mut dyn FnMut(&mut Self, &Progress) -> Result<(), ProviderError>,
    ) -> Result<Vec<(u16, bool)>, ProviderError> {
        let mut pressed: Vec<(u16, bool)> = Vec::new();
        for m in modifiers {
            let Some((vk, extended)) = keys::modifier(*m) else {
                return Err(self.refusal(ProviderError::UnsupportedAction, progress));
            };
            // `cmd` and `ctrl` are one key on Windows.
            if pressed.contains(&(vk, extended)) {
                continue;
            }
            guard(self, progress)?;
            self.post(InputEvent::KeyDown { vk, extended }, progress)?;
            pressed.push((vk, extended));
        }
        Ok(pressed)
    }

    /// Releases keys pressed by [`Self::press_modifiers`], last first.
    fn release_modifiers(
        &mut self,
        pressed: &[(u16, bool)],
        progress: &mut Progress,
    ) -> Result<(), ProviderError> {
        for &(vk, extended) in pressed.iter().rev() {
            self.post(InputEvent::KeyUp { vk, extended }, progress)?;
        }
        Ok(())
    }

    fn type_text(&mut self, text: &str, focus: &FocusConstraint) -> Result<(), ProviderError> {
        let mut progress = self.start(focus)?;
        self.focus.stayed.clear();
        // Text came before the Tab or Enter just sent, and one was just sent.
        let (mut after_text, mut before_move, mut moving) = (false, false, false);
        for piece in typing_pieces(text) {
            if !std::mem::take(&mut moving) && progress.started {
                self.backend.sleep_ms(PIECE_PAUSE_MS);
            }
            self.guard_text(focus, &mut progress, before_move)?;
            match piece {
                Piece::Key(vk) => {
                    // The element the check just made: asking again could wait on the
                    // program with no check for a stop before the key.
                    let from = progress.into;
                    self.tap(vk, false, &mut progress)?;
                    self.focus_may_move(from, Some(vk));
                    progress.into = None;
                    (before_move, after_text, moving) = (after_text, false, true);
                }
                Piece::Text(text) => {
                    self.post(InputEvent::Unicode { text }, &mut progress)?;
                    after_text = true;
                }
            }
        }
        // The next command's checks must see where a last Tab or Enter went. A program may
        // also move the focus on as text arrives, from one digit's field to the next.
        if moving {
            // What it finds is asked again before the next input.
            let _ = self.settle_focus(before_move);
        } else {
            self.focus_may_move(progress.into, None);
        }
        Ok(())
    }

    fn key_press(
        &mut self,
        modifiers: &[Modifier],
        key: Option<Key>,
        focus: &FocusConstraint,
    ) -> Result<(), ProviderError> {
        let code = match key {
            Some(k) => Some(keys::key(k).ok_or(ProviderError::UnsupportedAction)?),
            None => None,
        };
        let mut progress = self.start(focus)?;
        self.focus.stayed.clear();
        // Checked before the first key; `press_modifiers` takes the progress for its
        // guard, so the element checked is carried in a copy.
        let mut into = None;
        let pressed = self.press_modifiers(modifiers, &mut progress, &mut |p, pr| {
            let mut checked = Progress { into, ..*pr };
            p.guard_text(focus, &mut checked, false)?;
            into = checked.into;
            Ok(())
        })?;
        progress.into = into;
        let mut sent = None;
        if let Some((vk, extended)) = code {
            self.guard_text(focus, &mut progress, false)?;
            sent = Some((vk, progress.into));
            self.tap(vk, extended, &mut progress)?;
        }
        self.release_modifiers(&pressed, &mut progress)?;
        let (vk, from) = match sent {
            Some((vk, from)) => (Some(vk), from),
            None => (None, into),
        };
        self.focus_may_move(from, vk);
        // Waited out as within a typed text: the next command may type where it went.
        if vk.is_some_and(|vk| vk == keys::TAB || vk == keys::RETURN) {
            let _ = self.settle_focus(false);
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
        self.guard_point(focus, at, &progress)?;
        if !modifiers.is_empty() {
            self.guard_keys(focus, &progress)?;
        }
        self.post(InputEvent::MouseMove { at }, &mut progress)?;
        // Asked with nothing held, as the program may take long to answer.
        let target = self.click_target(at, &progress)?;
        // A modifier is a key event: it goes to the window with keyboard focus, so that
        // window is checked, as is the one the click lands on.
        let pressed = self.press_modifiers(modifiers, &mut progress, &mut |p, pr| {
            p.guard_keys(focus, pr)?;
            p.guard_point(focus, at, pr)
        })?;
        let mut target = Some(target);
        for _ in 0..count {
            self.guard_point(focus, at, &progress)?;
            self.post(InputEvent::MouseDown { button, at }, &mut progress)?;
            if let Some(target) = target.take() {
                self.clicked(target);
            }
            self.post(InputEvent::MouseUp { button }, &mut progress)?;
        }
        self.release_modifiers(&pressed, &mut progress)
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
        self.guard_point(focus, at, &progress)?;
        self.post(InputEvent::MouseMove { at }, &mut progress)?;
        if let Some((dx, dy)) = scroll {
            // With "scroll inactive windows" off the wheel reaches the focused window, so
            // that window must be allowed too.
            if !self.backend.wheel_follows_pointer() {
                self.guard_keys(focus, &progress)?;
            }
            self.guard_point(focus, at, &progress)?;
            self.post(InputEvent::Scroll { dx, dy }, &mut progress)?;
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

    /// The app owning the window `focus` names, if it exists.
    fn constrained_app(&self, focus: &FocusConstraint) -> Option<AppId> {
        match focus {
            FocusConstraint::Window(id) => self.window(id).map(|w| w.app),
            _ => None,
        }
    }

    fn window(&self, id: &WindowId) -> Option<WindowInfo> {
        self.backend.windows().into_iter().find(|w| w.id == *id)
    }

    /// Before raising or focusing: the desktop is the person's, and the process is not one
    /// that cannot be driven. Dewee Desktop's own windows may be brought forward; input
    /// into them stays refused.
    fn may_focus(&self, window: &WindowInfo) -> Result<(), ProviderError> {
        self.surface()?;
        let target = self
            .backend
            .window_target(&window.id)
            .ok_or(ProviderError::TargetGone)?;
        if target.elevated {
            return Err(ProviderError::TargetGone);
        }
        Ok(())
    }

    /// Brings `app`'s frontmost window forward.
    fn focus_app(&mut self, app: &AppId) -> Result<(), ProviderError> {
        let window = self
            .backend
            .windows()
            .into_iter()
            .find(|w| same_app(&w.app, app))
            .ok_or(ProviderError::TargetGone)?;
        self.may_focus(&window)?;
        self.raise(&window.id)
    }

    /// Brings a window forward, which moves the keyboard focus to it.
    fn raise(&mut self, window: &WindowId) -> Result<(), ProviderError> {
        let from = self.focus_before();
        self.backend.raise_window(window)?;
        self.focus_may_move(from, None);
        Ok(())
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
        let mut windows = self.backend.windows();
        // The shared capture plan names a window by its handle alone.
        let mut planned = target.clone();
        if let CaptureTarget::Window(id) = target {
            let window = windows
                .iter_mut()
                .find(|w| w.id == *id)
                .ok_or(ProviderError::TargetGone)?;
            // An elevated window is not observed on its own either.
            if self.backend.window_target(id).map_or(true, |t| t.elevated) {
                return Err(ProviderError::TargetGone);
            }
            let (handle, ..) = parse_window_id(id).ok_or(ProviderError::TargetGone)?;
            let handle =
                WindowId::new(handle.to_string()).map_err(|_| ProviderError::TargetGone)?;
            window.id = handle.clone();
            planned = CaptureTarget::Window(handle);
        }
        let plan = plan_capture(&displays, &windows, &planned, region, max_width)?;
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

/// An app id is an executable's file name, which Windows compares without regard to case.
/// For finding a running app only: the focus constraint still matches ids exactly.
fn same_app(a: &AppId, b: &AppId) -> bool {
    a.as_str().eq_ignore_ascii_case(b.as_str())
}

/// Whether `focus` allows input into `target`, or, for `None`, where no window is. A window
/// whose app cannot be named passes only on the whole computer.
fn allows(focus: &FocusConstraint, target: Option<&Target>) -> Result<(), ProviderError> {
    let allowed = match focus {
        FocusConstraint::Device => true,
        FocusConstraint::Window(id) => {
            target.is_some_and(|t| t.app.is_some() && t.window.as_ref() == Some(id))
        }
        FocusConstraint::App(app) => target.is_some_and(|t| t.app.as_ref() == Some(app)),
        FocusConstraint::Except(_) => {
            target.is_some_and(|t| t.app.as_ref().is_some_and(|a| !focus.excludes(a)))
        }
    };
    allowed.then_some(()).ok_or(ProviderError::TargetGone)
}

/// One step of typing: a key for a line break or tab, or text for one Unicode event.
#[derive(Debug, Clone, PartialEq)]
enum Piece {
    Key(u16),
    Text(String),
}

/// Splits text into pieces of at most [`MAX_UNICODE_UNITS`] UTF-16 units, never inside a
/// character, with line breaks and tabs sent as the Enter and Tab keys. The text is not
/// normalised: Vietnamese arrives precomposed or decomposed, as given.
fn typing_pieces(text: &str) -> Vec<Piece> {
    let mut pieces = Vec::new();
    let mut chunk = String::new();
    let mut units = 0;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        let key = match c {
            // A Windows line ending is one Enter.
            '\r' if chars.peek() == Some(&'\n') => continue,
            '\n' | '\r' => Some(keys::RETURN),
            '\t' => Some(keys::TAB),
            _ => None,
        };
        if (key.is_some() || units + c.len_utf16() > MAX_UNICODE_UNITS) && !chunk.is_empty() {
            pieces.push(Piece::Text(std::mem::take(&mut chunk)));
            units = 0;
        }
        match key {
            Some(vk) => pieces.push(Piece::Key(vk)),
            None => {
                chunk.push(c);
                units += c.len_utf16();
            }
        }
    }
    if !chunk.is_empty() {
        pieces.push(Piece::Text(chunk));
    }
    pieces
}

fn mouse_button(b: Button) -> MouseButton {
    match b {
        Button::Left => MouseButton::Left,
        Button::Right => MouseButton::Right,
        Button::Middle => MouseButton::Middle,
    }
}

/// True when every key and modifier of the action exists on Windows.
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

impl<B: Backend> DesktopProvider for WinProvider<B> {
    fn info(&self) -> ProviderInfo {
        ProviderInfo {
            name: PROVIDER_NAME,
            actions: DesktopAction::NAMES.to_vec(),
            takeover: self.backend.takeover_support(),
            reads_window_owners: true,
        }
    }

    fn background_support(&self) -> BackgroundSupport {
        self.background()
    }

    fn preflight_elements(&mut self, app: &AppId) -> Result<(), ProviderError> {
        self.check_elements(app)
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
        app: &AppId,
        binding: &WindowBinding,
        max_width: Option<u32>,
        format: ImageFormat,
        quality: u8,
    ) -> Result<Picture, ProviderError> {
        self.take_picture(app, binding, max_width, format, quality)
    }

    fn find_elements(
        &mut self,
        app: &AppId,
        query: &ElementQuery,
    ) -> Result<FoundElements, ProviderError> {
        self.find(app, query)
    }

    fn read_element(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
    ) -> Result<ElementNode, ProviderError> {
        self.read(app, handle)
    }

    fn press_element(&mut self, app: &AppId, handle: &ElementHandle) -> Result<(), ProviderError> {
        self.press(app, handle)
    }

    fn set_element_value(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
        value: &str,
    ) -> Result<(), ProviderError> {
        self.set_value(app, handle, value)
    }

    fn person_using(&mut self, app: &AppId) -> bool {
        self.in_use(app)
    }

    /// The application's id and the processes that own its windows, whose controls are the
    /// only elements of it. Listing windows sends them no message.
    fn app_identity(&self, app: &AppId) -> Option<Vec<String>> {
        let pids: BTreeSet<i32> = self
            .backend
            .windows()
            .iter()
            .filter(|w| w.app == *app)
            .filter_map(|w| parse_window_id(&w.id))
            .map(|(_, pid, _)| pid)
            .collect();
        if pids.is_empty() {
            return None;
        }
        let mut keys = vec![format!("app:{}", app.as_str())];
        keys.extend(pids.iter().map(|pid| format!("pid:{pid}")));
        Some(keys)
    }

    fn element_lanes(&self) -> Option<ElementLanes> {
        let backend = self.backend.element_backend()?;
        let own = self.own.clone();
        let (secure, activating) = (self.secure.clone(), self.activating.clone());
        let element_acted_at = self.focus.element_acted_at.clone();
        Some(ElementLanes {
            count: ELEMENT_LANES,
            factory: Arc::new(move |interrupt| {
                let backend = backend().ok_or(ProviderError::UnsupportedEnvironment)?;
                let mut lane = WinProvider::new(backend).interrupt_on(interrupt);
                // The same processes are refused, a password field stays one and a control
                // that came forward is not acted on again, on every lane. What a lane
                // changes is waited for before this provider types.
                lane.own = own.clone();
                lane.secure = secure.clone();
                lane.activating = activating.clone();
                lane.focus.element_acted_at = element_acted_at.clone();
                Ok(Box::new(lane) as Box<dyn DesktopProvider>)
            }),
        })
    }

    fn preflight(&mut self, action: &DesktopAction) -> Result<(), ProviderError> {
        if matches!(action, DesktopAction::Wait { .. }) {
            return Ok(());
        }
        if !keys_supported(action) {
            return Err(ProviderError::UnsupportedAction);
        }
        match self.backend.desktop() {
            Desktop::Normal => {}
            Desktop::Locked => return Err(ProviderError::ScreenLocked),
            Desktop::Secure => return Err(ProviderError::PermissionPrompt),
        }
        if action.uses_input() {
            // An elevated broker could drive elevated windows, and without the stop
            // hotkey the person cannot end the input from the app they are in.
            if self.backend.broker_elevated() || !self.backend.stop_hotkey_armed() {
                return Err(ProviderError::UnsupportedEnvironment);
            }
            self.surface()?;
            let keyboard = matches!(
                action,
                DesktopAction::TypeText { .. } | DesktopAction::KeyPress { .. }
            );
            if keyboard {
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
                // A running app is brought forward, not started a second time.
                if self.backend.windows().iter().any(|w| same_app(&w.app, app)) {
                    self.focus_app(app)?;
                } else {
                    self.surface()?;
                    let from = self.focus_before();
                    self.backend.open_app(app)?;
                    self.focus_may_move(from, None);
                }
                ActionOutput::Done
            }
            DesktopAction::FocusApp { app } => {
                if !focus.allows_app(app, self.constrained_app(focus).as_ref()) {
                    return Err(ProviderError::TargetGone);
                }
                self.focus_app(app)?;
                ActionOutput::Done
            }
            DesktopAction::FocusWindow { window } => {
                let w = self.window(window).ok_or(ProviderError::TargetGone)?;
                if !focus.allows(Some(&w)) {
                    return Err(ProviderError::TargetGone);
                }
                self.may_focus(&w)?;
                self.raise(&w.id)?;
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

    /// An application here goes by one id.
    fn app_aliases(&self, _apps: &[AppId]) -> Vec<Vec<AppId>> {
        Vec::new()
    }

    /// Without lanes, commands run one at a time and no lock on an application is needed.
    /// Which document a window shows is not read here: a write is held to its window.
    fn window_document(&self, _app: &AppId, _window: &WindowId) -> Option<String> {
        None
    }

    /// Element commands run one at a time on the broker's thread.
    fn release_all(&mut self) {
        for event in self.held.release_events() {
            // Best effort: one failure must not keep the rest held.
            let _ = self.backend.send(&event);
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

    fn displays(&self) -> Vec<DisplayInfo> {
        self.backend.displays()
    }

    fn drawn_apps(&self) -> Option<Vec<AppId>> {
        self.backend.drawn_apps()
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

impl<B: Backend> Drop for WinProvider<B> {
    fn drop(&mut self) {
        self.release_all();
    }
}

/// A drag in progress, in the order [`dewee_provider_shared::drag`] gives.
struct Dragging<'a, B: Backend> {
    provider: &'a mut WinProvider<B>,
    focus: &'a FocusConstraint,
    progress: Progress,
    to: OsPoint,
}

impl<B: Backend> Drag for Dragging<'_, B> {
    fn displays(&self) -> Vec<DisplayInfo> {
        self.provider.backend.displays()
    }

    fn drop_allowed(&mut self, to: OsPoint) -> Result<(), ProviderError> {
        self.provider.point_check(self.focus, to)
    }

    fn press(&mut self, from: OsPoint) -> Result<(), ProviderError> {
        let p = &mut *self.provider;
        // With the button held, a stop or the person taking over releases it wherever the
        // pointer has got to, and a drop there is input to what lies under it: under a
        // constraint, nothing but what it allows may be on the path.
        p.guard_path(self.focus, from, self.to, &self.progress)?;
        p.post(InputEvent::MouseMove { at: from }, &mut self.progress)?;
        let button = MouseButton::Left;
        let target = p.click_target(from, &self.progress)?;
        // The program may have taken long to answer: a window may have come up meanwhile.
        p.guard_path(self.focus, from, self.to, &self.progress)?;
        p.post(
            InputEvent::MouseDown { button, at: from },
            &mut self.progress,
        )?;
        p.clicked(target);
        Ok(())
    }

    fn pause(&mut self) {
        self.provider.backend.sleep_ms(DRAG_STEP_MS);
    }

    fn stopped(&self) -> bool {
        self.provider.interrupted()
    }

    /// The button is then released where the pointer is, never moved against their hand.
    fn taken_over(&mut self) -> bool {
        self.provider.taken_over(&self.progress)
    }

    fn may_continue(&mut self) -> Result<(), ProviderError> {
        self.provider.surface()
    }

    fn step(&mut self, at: OsPoint) -> Result<(), ProviderError> {
        self.provider
            .backend
            .send(&InputEvent::MouseMove { at })
            .map_err(|_| ProviderError::FailedAfterStart)
    }

    fn abort(&mut self, reason: ProviderError) -> ProviderError {
        self.provider.refusal(reason, &self.progress)
    }

    fn drop_back(&mut self, from: OsPoint, reason: ProviderError) -> ProviderError {
        let _ = self
            .provider
            .backend
            .send(&InputEvent::MouseMove { at: from });
        self.abort(reason)
    }

    // The last step put the pointer at the drop point; a release carries none of its own.
    fn release(&mut self, _to: OsPoint) -> Result<(), ProviderError> {
        let button = MouseButton::Left;
        self.provider
            .post(InputEvent::MouseUp { button }, &mut self.progress)
    }
}

#[cfg(test)]
#[path = "provider_tests.rs"]
mod tests;
