//! The macOS provider's logic, over a [`Backend`]: what each action sends, where its input
//! may land, what it needs first, and what it must release. Nothing here calls the OS.

use crate::backend::{Backend, CaptureRequest, Flags, InputEvent, MouseButton, MAX_UNICODE_UNITS};
use crate::keys;
use dewee_desktop_control::{
    ActionOutput, AppId, BackgroundSupport, Bounds, Button, CaptureTarget, DesktopAction,
    DesktopProvider, DisplayInfo, ElementHandle, ElementLanes, ElementNode, ElementQuery,
    FocusConstraint, FoundElements, Frame, ImageFormat, Key, Modifier, OsPoint, Permission,
    Picture, ProviderError, ProviderInfo, Region, WindowBinding, WindowId,
};
use dewee_device_broker::{LaneState, Resolved, StopLane, TargetState};
use dewee_device_protocol::TargetId;
pub use dewee_provider_shared::{app_id, is_unbundled, unbundled_app_id};
use dewee_provider_shared::{
    cursor_pixel, drag_path, hit_allowed, keys_allowed, plan_capture, ActionWatch, Drag,
    OwnProcesses, DRAG_STEPS,
};
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, BTreeSet};
use std::hash::{Hash, Hasher};
use std::sync::Arc;

mod elements;
mod picture;

/// The provider's name, as the broker reports it on attach.
pub const PROVIDER_NAME: &str = "macos-native";

/// How many element commands run at once, each on an application of its own. One, so there
/// are no lanes: with two, a stop took more than 250 ms at the 95th percentile in two of
/// three runs on a hosted Mac.
const ELEMENT_LANES: usize = 1;
/// Pause between two steps of a drag, so apps see a movement.
const DRAG_STEP_MS: u64 = 8;
/// Longest single sleep of `observe.wait`, so a stop ends it early.
const WAIT_SLICE_MS: u64 = 50;
/// Pause after input that can move the focus into a password field (Tab or Return within a
/// text; at the end of typing, a key, a click, a drag or bringing something forward; and
/// after an element press or new value): a program turns secure input on only once it has
/// handled the input, and until then the text that follows would pass the check and be typed
/// into that field.
const FOCUS_SETTLE_MS: u64 = 150;
/// Pause between two pieces of typed text, so that a program that moves the focus by
/// itself as text arrives has a moment to turn secure input on before the next check.
const PIECE_PAUSE_MS: u64 = 5;
/// Before a scroll, how often the cursor is read, and how long between two readings, until
/// it is where the pointer was moved to.
const ARRIVAL_CHECKS: u32 = 20;
const ARRIVAL_POLL_MS: u64 = 5;
/// How far, in points, the cursor may read from where it was moved to: the window server
/// keeps it on a whole pixel.
const ARRIVAL_SLACK: f64 = 2.0;

/// The macOS provider: ScreenCaptureKit captures, CGEvent input from a private event
/// source, AX window focus. Reach it only through `ControlSession`.
///
/// Input lands only where the command's [`FocusConstraint`] allows: the focused window is
/// checked before every key event, modifier and typed chunk, and the window under the point
/// before every pointer event. Under a `window:` or `app:` constraint, keys and text are
/// also posted to that app's process only, so a focus change between the check and the
/// event cannot carry them elsewhere. Pointer events cannot be: one posted to a process
/// names no window, and no view receives it. They go to the login session under every
/// constraint, so the check of the window under the point, made just before each event, is
/// what keeps them off other windows; and a constrained drag starts only when its whole path
/// is over windows it may touch.
///
/// A stop of the lane given to [`MacProvider::interrupt_on`] ends an action between two
/// events, and so does the person using the mouse or keyboard after the action began, where
/// their input is watched. The stop hotkey is delivered by the main thread's event loop, so the session
/// must run the provider on another thread: input and waits on the main thread are refused
/// as `unsupported_environment`. Whatever ends an action, every key and button this provider
/// pressed is released.
#[derive(Debug)]
pub struct MacProvider<B: Backend> {
    backend: B,
    /// Keys pressed and not yet released, with the process they were posted to.
    held_keys: BTreeMap<u16, Option<i32>>,
    /// Buttons pressed and not yet released.
    held_buttons: BTreeSet<MouseButton>,
    /// Where this provider last put the pointer. A button is released here, not where the
    /// cursor is: the person may have moved it over another window.
    pointer: Option<OsPoint>,
    interrupt: Option<Arc<StopLane>>,
    /// Processes whose windows input never reaches: Dewee Desktop and this broker.
    own: OwnProcesses,
    /// The elements background actions handed out, one table for the provider and its
    /// element lanes.
    handles: elements::Shared,
    /// How many element lanes are offered; fewer than two is none.
    lanes: usize,
    /// Why the latest input action ended before it was done.
    cut_short: Option<CutShort>,
}

/// Why an input action ended before it had sent everything. The command's answer says only
/// that its outcome is unknown once input went out; the self-test reports this beside it.
#[derive(Debug, Clone, PartialEq)]
pub enum CutShort {
    /// A stop of the interrupt lane.
    Stopped,
    /// The person's input, or a watch that could no longer rule it out: how long ago the
    /// watch says they acted, and how long the action had run.
    PersonActed {
        /// `None` when the watch no longer says.
        idle: Option<f64>,
        /// Since the action began.
        ran: std::time::Duration,
    },
    /// Keyboard focus was not where the command may type, or could not be read.
    FocusElsewhere,
    /// The application had not said where keys go when the action was stopped.
    FocusUnanswered,
    /// A protected surface, one of Dewee's own windows, or an event the system refused.
    Refused(ProviderError),
}

/// The bundle id of the system process that shows `CFUserNotification` alerts, Dewee
/// Desktop's consent and approval prompts among them.
const SYSTEM_ALERTS: &str = "com.apple.UserNotificationCenter";

/// Where an action stands: before any input was sent, a refusal means nothing happened.
struct Progress {
    started: bool,
    /// The process the action's keys and text are posted to; `None` posts to the session.
    to: Option<i32>,
    /// Whether the person takes over while it runs.
    person: ActionWatch,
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

impl<B: Backend> MacProvider<B> {
    /// A provider over `backend`.
    pub fn new(backend: B) -> Self {
        Self {
            backend,
            held_keys: BTreeMap::new(),
            held_buttons: BTreeSet::new(),
            pointer: None,
            interrupt: None,
            own: OwnProcesses::of_this_process(),
            handles: elements::Shared::default(),
            lanes: ELEMENT_LANES,
            cut_short: None,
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

    /// True when `app` runs in one of [`OwnProcesses`], or is the system process that
    /// shows Dewee Desktop's consent and approval alerts (`CFUserNotification`), which
    /// shows only such alerts, of any app: none is ever an agent's to answer.
    fn is_own(&self, app: &AppId) -> bool {
        app.as_str() == SYSTEM_ALERTS
            || self
                .backend
                .app_pid(app)
                .is_some_and(|pid| self.own.contains(pid))
    }

    /// Refuses [`ProviderError::OwnWindow`] when `reached` is true, releasing everything
    /// held first; once input was sent the outcome is unknown.
    fn refuse_own(&mut self, reached: bool, progress: &Progress) -> Result<(), ProviderError> {
        if !reached {
            return Ok(());
        }
        self.cut_short = Some(CutShort::Refused(ProviderError::OwnWindow));
        if progress.started {
            return Err(self.abort(progress));
        }
        self.release_all();
        Err(ProviderError::OwnWindow)
    }

    /// Ends an action between two input events once `lane` is no longer running, for
    /// example when the stop hotkey stops the device lane during a long typed text.
    pub fn interrupt_on(mut self, lane: Arc<StopLane>) -> Self {
        self.interrupt = Some(lane);
        self
    }

    /// Offers `count` element lanes in place of [`ELEMENT_LANES`]. For tests and the
    /// self-test only, which measure what two would do.
    #[cfg(any(test, feature = "selftest"))]
    pub fn element_lane_count(mut self, count: usize) -> Self {
        self.lanes = count;
        self
    }

    /// The backend.
    pub fn backend(&self) -> &B {
        &self.backend
    }

    /// Why the latest input action ended before it was done; `None` when it ran through.
    pub fn cut_short(&self) -> Option<&CutShort> {
        self.cut_short.as_ref()
    }

    fn interrupted(&self) -> bool {
        self.interrupt
            .as_ref()
            .is_some_and(|lane| lane.state() != LaneState::Running)
    }

    /// The start of an action under `focus`: nothing sent yet, and the process its events
    /// go to. [`ProviderError::TargetGone`] when the constrained app is not running.
    fn start(&mut self, focus: &FocusConstraint) -> Result<Progress, ProviderError> {
        self.cut_short = None;
        let to = match focus {
            FocusConstraint::Device | FocusConstraint::Except(_) => None,
            FocusConstraint::App(app) => {
                Some(self.backend.app_pid(app).ok_or(ProviderError::TargetGone)?)
            }
            // The window's own process: an app can run twice under one id, and keys posted
            // to the other process would reach one of its windows.
            FocusConstraint::Window(id) => Some(
                self.constrained_app(focus)
                    .and_then(|_| self.backend.window_pid(id))
                    .ok_or(ProviderError::TargetGone)?,
            ),
        };
        if to.is_some_and(|pid| self.own.contains(pid)) {
            return Err(ProviderError::OwnWindow);
        }
        let person = ActionWatch::begin(self.backend.seconds_since_human_input());
        Ok(Progress {
            started: false,
            to,
            person,
        })
    }

    /// True when the person used the mouse or keyboard since the action began.
    fn person_acted(&mut self, progress: &Progress) -> bool {
        let mut idle = None;
        let acted = progress.person.taken_over(|| {
            idle = self.backend.seconds_since_human_input();
            idle
        });
        if acted {
            self.cut_short = Some(CutShort::PersonActed {
                idle,
                ran: progress.person.ran(),
            });
        }
        acted
    }

    /// Ends the action when the person has taken over: everything held is released, and
    /// nothing else is sent.
    fn yield_to_person(&mut self, progress: &Progress) -> Result<(), ProviderError> {
        if !self.person_acted(progress) {
            return Ok(());
        }
        self.release_all();
        Err(if progress.started {
            ProviderError::FailedAfterStart
        } else {
            ProviderError::TakenOver
        })
    }

    /// Fails the action, releasing everything held first.
    fn abort(&mut self, progress: &Progress) -> ProviderError {
        self.release_all();
        progress.fail()
    }

    /// Ends the action once a stop has landed. Asked before each query of a guard as well
    /// as after it: the application answers a query when it can, and a stop must not wait
    /// for one that has not started.
    fn end_if_stopped(&mut self, progress: &Progress) -> Result<(), ProviderError> {
        if self.interrupted() {
            self.cut_short = Some(CutShort::Stopped);
            return Err(self.abort(progress));
        }
        Ok(())
    }

    /// Refuses a locked screen, an authentication prompt and, before a key, secure input:
    /// each can begin while an action runs, and none is driven. Everything held is
    /// released first; once input was sent the outcome is unknown.
    fn refuse_protected(&mut self, keys: bool, progress: &Progress) -> Result<(), ProviderError> {
        self.end_if_stopped(progress)?;
        let locked = self.backend.screen_locked();
        // As in the guards: a stop does not wait for a query that has not started.
        self.end_if_stopped(progress)?;
        let reason = if locked {
            ProviderError::ScreenLocked
        } else if self.backend.permission_prompt_on_screen() {
            ProviderError::PermissionPrompt
        } else if keys && self.backend.secure_input() {
            ProviderError::SecureInput
        } else {
            // It may have landed while the system was answering.
            return self.end_if_stopped(progress);
        };
        self.cut_short = Some(CutShort::Refused(reason.clone()));
        if progress.started {
            return Err(self.abort(progress));
        }
        self.release_all();
        Err(reason)
    }

    /// Before a key event or typed chunk: the person has not taken over, no stop, the
    /// focused window allowed, and no lock screen, prompt or secure input.
    fn guard_keys(
        &mut self,
        focus: &FocusConstraint,
        progress: &Progress,
    ) -> Result<(), ProviderError> {
        self.yield_to_person(progress)?;
        self.end_if_stopped(progress)?;
        // A stop does not wait for the application's answer. Without one nothing more is
        // sent, whatever the constraint: no answer is not the same as no focused window.
        let interrupt = &self.interrupt;
        let stopped = || {
            interrupt
                .as_ref()
                .is_some_and(|lane| lane.state() != LaneState::Running)
        };
        let Ok(focused) = self.backend.keyboard_focus_unless(&stopped) else {
            self.cut_short = Some(CutShort::FocusUnanswered);
            return Err(self.abort(progress));
        };
        // It may have landed while the application was answering.
        self.end_if_stopped(progress)?;
        let own = focused
            .as_ref()
            .is_some_and(|f| f.to.app.as_str() == SYSTEM_ALERTS || self.own.contains(f.pid));
        self.refuse_own(own, progress)?;
        let allowed = match focus {
            FocusConstraint::Device => true,
            _ => focused.is_some_and(|f| keys_allowed(focus, &f.to)),
        };
        if !allowed {
            self.cut_short = Some(CutShort::FocusElsewhere);
            return Err(self.abort(progress));
        }
        self.end_if_stopped(progress)?;
        self.refuse_protected(true, progress)
    }

    /// Before a pointer event at `at`: the person has not taken over, no stop, and the
    /// topmost window under it, across every layer, allowed.
    fn guard_point(
        &mut self,
        focus: &FocusConstraint,
        at: OsPoint,
        progress: &Progress,
    ) -> Result<(), ProviderError> {
        self.yield_to_person(progress)?;
        self.end_if_stopped(progress)?;
        let verdict = self.point_check(focus, at);
        self.refuse_own(verdict == Err(ProviderError::OwnWindow), progress)?;
        self.end_if_stopped(progress)?;
        if verdict.is_err() {
            self.cut_short = Some(CutShort::FocusElsewhere);
            return Err(self.abort(progress));
        }
        Ok(())
    }

    /// The topmost window receiving pointer events at `at`: [`ProviderError::OwnWindow`]
    /// when it is Dewee Desktop's, [`ProviderError::TargetGone`] when the constraint does
    /// not allow it.
    fn point_check(&self, focus: &FocusConstraint, at: OsPoint) -> Result<(), ProviderError> {
        let hit = self.backend.window_at(at);
        if hit
            .as_ref()
            .and_then(|w| w.app.as_ref())
            .is_some_and(|app| self.is_own(app))
        {
            return Err(ProviderError::OwnWindow);
        }
        let allowed = match focus {
            FocusConstraint::Device => true,
            _ => hit_allowed(focus, hit.as_ref()),
        };
        allowed.then_some(()).ok_or(ProviderError::TargetGone)
    }

    /// Posts one event and tracks what it holds. A failure after any input was sent is an
    /// unknown outcome.
    fn post(&mut self, event: InputEvent, progress: &mut Progress) -> Result<(), ProviderError> {
        if let Err(e) = self.backend.post(&event, route(&event, progress.to)) {
            self.cut_short = Some(CutShort::Refused(e.clone()));
            if progress.started {
                return Err(self.abort(progress));
            }
            self.release_all();
            return Err(e);
        }
        progress.started = true;
        self.note_pointer(&event);
        match event {
            InputEvent::MouseDown { button, .. } => {
                self.held_buttons.insert(button);
            }
            InputEvent::MouseUp { button, .. } => {
                self.held_buttons.remove(&button);
            }
            InputEvent::KeyDown { code, .. } => {
                self.held_keys.insert(code, progress.to);
            }
            InputEvent::KeyUp { code, .. } => {
                self.held_keys.remove(&code);
            }
            InputEvent::MouseMove { .. }
            | InputEvent::MouseDrag { .. }
            | InputEvent::Scroll { .. }
            | InputEvent::Unicode { .. } => {}
        }
        Ok(())
    }

    /// Records where a posted pointer event put the pointer.
    fn note_pointer(&mut self, event: &InputEvent) {
        match event {
            InputEvent::MouseMove { at }
            | InputEvent::MouseDrag { at }
            | InputEvent::MouseDown { at, .. }
            | InputEvent::MouseUp { at, .. } => self.pointer = Some(*at),
            InputEvent::KeyDown { .. }
            | InputEvent::KeyUp { .. }
            | InputEvent::Scroll { .. }
            | InputEvent::Unicode { .. } => {}
        }
    }

    /// Moves the pointer with the button held, unchecked; a drag's step.
    fn drag_to(&mut self, at: OsPoint) -> Result<(), ProviderError> {
        let event = InputEvent::MouseDrag { at };
        self.backend.post(&event, None)?;
        self.note_pointer(&event);
        Ok(())
    }

    /// Presses `code` and releases it, under `flags`.
    fn tap(
        &mut self,
        code: u16,
        flags: Flags,
        progress: &mut Progress,
    ) -> Result<(), ProviderError> {
        self.post(InputEvent::KeyDown { code, flags }, progress)?;
        self.post(InputEvent::KeyUp { code, flags }, progress)
    }

    /// Presses `modifiers` in order, checking `guard` before each; returns the flags held.
    fn press_modifiers(
        &mut self,
        modifiers: &[Modifier],
        progress: &mut Progress,
        guard: &mut dyn FnMut(&mut Self, &Progress) -> Result<(), ProviderError>,
    ) -> Result<(Flags, Vec<u16>), ProviderError> {
        let mut flags = Flags::default();
        let mut codes = Vec::new();
        for m in modifiers {
            let (code, bit) = keys::modifier(*m).ok_or(ProviderError::UnsupportedAction)?;
            guard(self, progress)?;
            flags.0 |= bit;
            self.post(InputEvent::KeyDown { code, flags }, progress)?;
            codes.push(code);
        }
        Ok((flags, codes))
    }

    /// Releases modifiers pressed by [`MacProvider::press_modifiers`], last first.
    fn release_modifiers(
        &mut self,
        mut flags: Flags,
        codes: &[u16],
        progress: &mut Progress,
    ) -> Result<(), ProviderError> {
        for code in codes.iter().rev() {
            let bit = modifier_bit(*code);
            flags.0 &= !bit;
            self.post(InputEvent::KeyUp { code: *code, flags }, progress)?;
        }
        Ok(())
    }

    fn type_text(&mut self, text: &str, focus: &FocusConstraint) -> Result<(), ProviderError> {
        let mut progress = self.start(focus)?;
        // A Tab or Return was just sent.
        let mut moving = false;
        for piece in typing_pieces(text) {
            if std::mem::take(&mut moving) {
                self.wait(FOCUS_SETTLE_MS);
            } else if progress.started {
                self.wait(PIECE_PAUSE_MS);
            }
            self.guard_keys(focus, &progress)?;
            match piece {
                Piece::Key(code) => {
                    self.tap(code, Flags::default(), &mut progress)?;
                    moving = true;
                }
                Piece::Text(text) => self.post(InputEvent::Unicode { text }, &mut progress)?,
            }
        }
        // The next command's checks must see where a last Tab or Return went, or where the
        // program moved on to by itself.
        self.wait(FOCUS_SETTLE_MS);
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
        let (flags, codes) = self.press_modifiers(modifiers, &mut progress, &mut |p, pr| {
            p.guard_keys(focus, pr)
        })?;
        if let Some(code) = code {
            self.guard_keys(focus, &progress)?;
            self.tap(code, flags, &mut progress)?;
        }
        self.release_modifiers(flags, &codes, &mut progress)?;
        // Any key or shortcut can move the focus: the next command may type where it went.
        self.wait(FOCUS_SETTLE_MS);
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
        // A modifier is a key event: it goes to the window with keyboard focus, so that
        // window is checked, as is the one the click lands on.
        let (flags, codes) = self.press_modifiers(modifiers, &mut progress, &mut |p, pr| {
            p.guard_keys(focus, pr)?;
            p.guard_point(focus, at, pr)
        })?;
        for clicks in 1..=count {
            // The click before may have opened a prompt.
            self.refuse_protected(false, &progress)?;
            self.guard_point(focus, at, &progress)?;
            self.post(
                InputEvent::MouseDown {
                    button,
                    at,
                    clicks,
                    flags,
                },
                &mut progress,
            )?;
            self.post(
                InputEvent::MouseUp {
                    button,
                    at,
                    clicks,
                    flags,
                },
                &mut progress,
            )?;
        }
        self.release_modifiers(flags, &codes, &mut progress)?;
        self.wait(FOCUS_SETTLE_MS);
        Ok(())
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
        )?;
        self.wait(FOCUS_SETTLE_MS);
        Ok(())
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
            // A scroll goes to the window under the cursor, so the cursor has to be there,
            // and what is under it is checked too.
            let cursor = self.arrived(at, &progress)?;
            self.refuse_protected(false, &progress)?;
            self.guard_point(focus, cursor, &progress)?;
            self.guard_point(focus, at, &progress)?;
            self.post(InputEvent::Scroll { at, dx, dy }, &mut progress)?;
        }
        Ok(())
    }

    /// Where the cursor is once it has arrived at `at`; the action fails when it does not.
    fn arrived(&mut self, at: OsPoint, progress: &Progress) -> Result<OsPoint, ProviderError> {
        for _ in 0..ARRIVAL_CHECKS {
            let near = self.backend.cursor().filter(|c| {
                (c.x - at.x).abs() <= ARRIVAL_SLACK && (c.y - at.y).abs() <= ARRIVAL_SLACK
            });
            if let Some(cursor) = near {
                return Ok(cursor);
            }
            self.backend.sleep_ms(ARRIVAL_POLL_MS);
        }
        Err(self.abort(progress))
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
            FocusConstraint::Window(id) => self
                .backend
                .windows()
                .into_iter()
                .find(|w| w.id == *id)
                .map(|w| w.app),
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
        let plan = plan_capture(
            &displays,
            &self.backend.windows(),
            target,
            region,
            max_width,
        )?;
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

/// Where `event` is posted: keys and text to `to`, the constrained app's process; pointer
/// events to the login session, as one posted to a process reaches no view.
fn route(event: &InputEvent, to: Option<i32>) -> Option<i32> {
    match event {
        InputEvent::KeyDown { .. } | InputEvent::KeyUp { .. } | InputEvent::Unicode { .. } => to,
        InputEvent::MouseMove { .. }
        | InputEvent::MouseDown { .. }
        | InputEvent::MouseUp { .. }
        | InputEvent::MouseDrag { .. }
        | InputEvent::Scroll { .. } => None,
    }
}

/// One step of typing: a key for a line break or tab, or text for one Unicode event.
#[derive(Debug, Clone, PartialEq)]
enum Piece {
    Key(u16),
    Text(String),
}

/// Splits text into Unicode events of at most [`MAX_UNICODE_UNITS`] UTF-16 units, never
/// inside a character, with `\n` and `\t` sent as the Return and Tab keys.
fn typing_pieces(text: &str) -> Vec<Piece> {
    let mut pieces = Vec::new();
    let mut chunk = String::new();
    let mut units = 0;
    for c in text.chars() {
        let key = match c {
            '\n' | '\r' => Some(keys::RETURN),
            '\t' => Some(keys::TAB),
            _ => None,
        };
        if (key.is_some() || units + c.len_utf16() > MAX_UNICODE_UNITS) && !chunk.is_empty() {
            pieces.push(Piece::Text(std::mem::take(&mut chunk)));
            units = 0;
        }
        match key {
            Some(code) => pieces.push(Piece::Key(code)),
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

fn modifier_bit(code: u16) -> u64 {
    match code {
        0x37 => Flags::COMMAND,
        0x38 => Flags::SHIFT,
        0x3A => Flags::OPTION,
        0x3B => Flags::CONTROL,
        0x3F => Flags::FUNCTION,
        _ => 0,
    }
}

fn mouse_button(b: Button) -> MouseButton {
    match b {
        Button::Left => MouseButton::Left,
        Button::Right => MouseButton::Right,
        Button::Middle => MouseButton::Middle,
    }
}

/// Why a window to raise could not be told apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowMatch {
    /// No Accessibility window has its frame (and title).
    NoMatch,
    /// This many windows have the same frame and title; raising any could raise the wrong
    /// one.
    Ambiguous(usize),
}

impl std::fmt::Display for WindowMatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoMatch => f.write_str("no Accessibility window has the window's frame"),
            Self::Ambiguous(n) => write!(
                f,
                "{n} Accessibility windows have the window's frame and title; none is raised"
            ),
        }
    }
}

/// Picks the one candidate (Accessibility windows, as frame and title) that is the window
/// with `bounds` and `title`: by frame, then, among several, by title when it is known.
pub fn pick_window(
    candidates: &[(Option<Bounds>, Option<String>)],
    bounds: Bounds,
    title: Option<&str>,
) -> Result<usize, WindowMatch> {
    let mut found: Vec<usize> = (0..candidates.len())
        .filter(|&i| candidates[i].0 == Some(bounds))
        .collect();
    if found.len() > 1 {
        if let Some(title) = title {
            found.retain(|&i| candidates[i].1.as_deref() == Some(title));
        }
    }
    match found.as_slice() {
        [one] => Ok(*one),
        [] => Err(WindowMatch::NoMatch),
        many => Err(WindowMatch::Ambiguous(many.len())),
    }
}

/// What an action needs from macOS before it runs.
fn needs(action: &DesktopAction) -> (bool, bool) {
    let screen = matches!(action, DesktopAction::Capture { .. });
    let accessibility = matches!(
        action,
        DesktopAction::PointerMove { .. }
            | DesktopAction::PointerClick { .. }
            | DesktopAction::PointerDrag { .. }
            | DesktopAction::PointerScroll { .. }
            | DesktopAction::TypeText { .. }
            | DesktopAction::KeyPress { .. }
            | DesktopAction::FocusWindow { .. }
    );
    (screen, accessibility)
}

/// True when every key and modifier of the action exists on macOS.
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

impl<B: Backend> DesktopProvider for MacProvider<B> {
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

    fn app_identity(&self, app: &AppId) -> Option<Vec<String>> {
        self.backend.app_keys(app)
    }

    fn element_lanes(&self) -> Option<ElementLanes> {
        if self.lanes < 2 {
            return None;
        }
        let backend = self.backend.element_backend()?;
        let (own, handles) = (self.own.clone(), self.handles.clone());
        Some(ElementLanes {
            count: self.lanes,
            factory: Arc::new(move |interrupt| {
                let backend = backend().ok_or(ProviderError::UnsupportedEnvironment)?;
                let mut lane = MacProvider::new(backend).interrupt_on(interrupt);
                // The same processes are refused, a handle names the same element and a
                // password field stays one, on every lane.
                lane.own = own.clone();
                lane.handles = handles.clone();
                Ok(Box::new(lane) as Box<dyn DesktopProvider>)
            }),
        })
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

    fn preflight_elements(&mut self, app: &AppId) -> Result<(), ProviderError> {
        self.element_guard(app).map(|_| ())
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
        self.inspect(app, handle).map(|(node, _)| node)
    }

    fn press_element(&mut self, app: &AppId, handle: &ElementHandle) -> Result<(), ProviderError> {
        self.press_at(app, handle)
    }

    fn set_element_value(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
        value: &str,
    ) -> Result<(), ProviderError> {
        self.set_value_at(app, handle, value)
    }

    fn person_using(&mut self, app: &AppId) -> bool {
        self.person_is_using(app)
    }

    fn preflight(&mut self, action: &DesktopAction) -> Result<(), ProviderError> {
        let stoppable = action.uses_input() || matches!(action, DesktopAction::Wait { .. });
        if stoppable && self.backend.on_main_thread() {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        if matches!(action, DesktopAction::Wait { .. }) {
            return Ok(());
        }
        if !keys_supported(action) {
            return Err(ProviderError::UnsupportedAction);
        }
        if self.backend.screen_locked() {
            return Err(ProviderError::ScreenLocked);
        }
        let (screen, accessibility) = needs(action);
        if screen && !self.backend.screen_recording_granted() {
            return Err(ProviderError::OsPermissionMissing(
                Permission::ScreenRecording,
            ));
        }
        if accessibility && !self.backend.accessibility_granted() {
            return Err(ProviderError::OsPermissionMissing(
                Permission::Accessibility,
            ));
        }
        if action.uses_input() {
            if self.backend.permission_prompt_on_screen() {
                return Err(ProviderError::PermissionPrompt);
            }
            let keyboard = matches!(
                action,
                DesktopAction::TypeText { .. } | DesktopAction::KeyPress { .. }
            );
            if keyboard && self.backend.secure_input() {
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
                self.wait(FOCUS_SETTLE_MS);
                ActionOutput::Done
            }
            DesktopAction::FocusApp { app } => {
                if !focus.allows_app(app, self.constrained_app(focus).as_ref()) {
                    return Err(ProviderError::TargetGone);
                }
                self.backend.activate_app(app)?;
                self.wait(FOCUS_SETTLE_MS);
                ActionOutput::Done
            }
            DesktopAction::FocusWindow { window } => {
                let w = self
                    .backend
                    .windows()
                    .into_iter()
                    .find(|w| w.id == *window)
                    .ok_or(ProviderError::TargetGone)?;
                if !focus.allows(Some(&w)) {
                    return Err(ProviderError::TargetGone);
                }
                self.backend.raise_window(&w)?;
                self.wait(FOCUS_SETTLE_MS);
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
        let at = self
            .pointer
            .or_else(|| self.backend.cursor())
            .unwrap_or(OsPoint { x: 0.0, y: 0.0 });
        for button in std::mem::take(&mut self.held_buttons) {
            let up = InputEvent::MouseUp {
                button,
                at,
                clicks: 1,
                flags: Flags::default(),
            };
            // Best effort: one failure must not keep the rest held.
            let _ = self.backend.post(&up, None);
        }
        for (code, to) in std::mem::take(&mut self.held_keys) {
            let up = InputEvent::KeyUp {
                code,
                flags: Flags::default(),
            };
            let _ = self.backend.post(&up, to);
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
            match self.backend.window_app(w) {
                Some(app) => Resolved::Window {
                    app_id: app.as_str().to_owned(),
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

impl<B: Backend> Drop for MacProvider<B> {
    fn drop(&mut self) {
        self.release_all();
    }
}

/// A drag in progress, in the order [`dewee_provider_shared::drag`] gives.
struct Dragging<'a, B: Backend> {
    provider: &'a mut MacProvider<B>,
    focus: &'a FocusConstraint,
    progress: Progress,
    /// The drop point.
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
        // With the button held, the steps are real pointer movement over whatever lies on
        // the way, and a drag and drop may be released there by a stop: under a constraint,
        // nothing but what it allows may be on the path.
        if *self.focus != FocusConstraint::Device {
            for at in drag_path(from, self.to, DRAG_STEPS) {
                p.guard_point(self.focus, at, &self.progress)?;
            }
        }
        p.guard_point(self.focus, from, &self.progress)?;
        p.post(InputEvent::MouseMove { at: from }, &mut self.progress)?;
        // The move may have raised something under the pointer, such as a tooltip.
        p.guard_point(self.focus, from, &self.progress)?;
        // Checking the path can take a while, and the button down is a click.
        p.refuse_protected(false, &self.progress)?;
        let down = InputEvent::MouseDown {
            button: MouseButton::Left,
            at: from,
            clicks: 1,
            flags: Flags::default(),
        };
        p.post(down, &mut self.progress)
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
        if self.provider.backend.screen_locked() {
            Err(ProviderError::ScreenLocked)
        } else if self.provider.backend.permission_prompt_on_screen() {
            Err(ProviderError::PermissionPrompt)
        } else {
            Ok(())
        }
    }

    fn step(&mut self, at: OsPoint) -> Result<(), ProviderError> {
        self.provider
            .drag_to(at)
            .map_err(|_| ProviderError::FailedAfterStart)
    }

    /// Before the press, the refusal's own reason (a drop on Dewee Desktop is
    /// [`ProviderError::OwnWindow`]); after it, the outcome is unknown.
    fn abort(&mut self, reason: ProviderError) -> ProviderError {
        if self.progress.started || reason != ProviderError::OwnWindow {
            return self.provider.abort(&self.progress);
        }
        self.provider.release_all();
        reason
    }

    fn drop_back(&mut self, from: OsPoint, reason: ProviderError) -> ProviderError {
        let _ = self.provider.drag_to(from);
        self.abort(reason)
    }

    fn release(&mut self, to: OsPoint) -> Result<(), ProviderError> {
        let up = InputEvent::MouseUp {
            button: MouseButton::Left,
            at: to,
            clicks: 1,
            flags: Flags::default(),
        };
        self.provider.post(up, &mut self.progress)
    }
}

#[cfg(test)]
#[path = "element_tests.rs"]
mod element_tests;
#[cfg(test)]
#[path = "provider_tests.rs"]
mod tests;
