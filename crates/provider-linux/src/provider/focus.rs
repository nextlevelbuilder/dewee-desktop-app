//! When text and keys may be sent: never while the accessibility bus shows a password
//! field with the keyboard focus, but for Tab and Escape, which only leave it.
//!
//! A program says what has focus when it gets to it, browsers often late, and until then it
//! answers with where the focus was. So input that can move the focus is remembered, and
//! the next text waits until the move is seen or, where it may well not have moved, until
//! it has had [`FOCUS_MOVE_LIMIT_MS`] to show. A Tab or Enter that is not seen to move it,
//! in a field that does not take that key as text, leaves the focus unknown: text is then
//! refused until another element is reported, for up to [`FOCUS_HOLD_MS`].
//!
//! A background element press or new value can move the focus too, by what it opens. Where
//! the focus was is not asked for it, as that would make an element lane wait on whichever
//! program has the focus, so it is always given the whole [`FOCUS_MOVE_LIMIT_MS`].
//!
//! A program that publishes no tree cannot be asked, and is typed into. One that publishes
//! a tree and does not answer is refused.

use super::{LinuxProvider, Progress};
use crate::backend::{Backend, FocusBus, Hit, InputEvent, Keysym, SessionKind};
use crate::focused::{Focused, Scope, Search, Unreadable};
use crate::ids::window_owner;
use crate::keys;
use dewee_desktop_control::{FocusConstraint, Key, NamedKey, OsPoint, ProviderError, WindowId};
use std::sync::{Arc, Mutex, PoisonError};

/// Pause after input that can move the focus, before the first ask where it is.
pub(super) const FOCUS_SETTLE_MS: u64 = 100;
/// The longest such input is given to show in what the program reports.
pub(super) const FOCUS_MOVE_LIMIT_MS: u64 = 1_000;
/// How long a newly reported element must go on being reported before it is taken as where
/// the focus is: a program may pass the focus on.
const FOCUS_STABLE_MS: u64 = 50;
/// How long text is refused after a Tab or Enter that was never seen to move the focus out
/// of a field that does not take it. After that the program's answer is believed again.
pub(super) const FOCUS_HOLD_MS: u64 = 5_000;
/// Pause between two asks where the focus is.
const FOCUS_POLL_MS: u64 = 25;
/// The longest a program is given to answer before the input is refused.
const ANSWER_LIMIT_MS: u64 = 1_000;

/// Where the focus is: the window the keys go to, where that can be told, and the element
/// its program names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Place {
    window: Option<WindowId>,
    element: Option<crate::accessibility::ObjectRef>,
}

/// One answer about the focus.
struct Seen {
    place: Place,
    focused: Focused,
}

/// Input that was sent and can have moved the focus.
#[derive(Debug, Clone)]
struct Move {
    /// Where the focus was before it.
    from: Option<Place>,
    /// When it was sent.
    at_ms: u64,
    /// The Tab or Enter sent; `None` for input that often leaves the focus where it is.
    key: Option<Keysym>,
}

/// A click on a password field, or on what could not be told from one.
#[derive(Debug)]
struct PasswordClick {
    /// The window clicked.
    window: WindowId,
    /// When it was sent.
    at_ms: u64,
    /// When it is let go by itself: only where what was clicked could not be told.
    until_ms: Option<u64>,
    /// A later click elsewhere in the window, and where the focus was before it.
    left_from: Option<Option<Place>>,
}

/// What a click lands on, and where the focus was before it.
#[derive(Debug)]
pub(super) struct ClickTarget {
    /// `None` when it cannot be told.
    pub(super) password: Option<bool>,
    window: Option<WindowId>,
    from: Option<Place>,
}

/// What is remembered between commands about where the focus may have gone.
#[derive(Debug, Default)]
pub(super) struct Focus {
    /// A move not yet settled.
    moved: Option<Move>,
    /// When the latest element press or new value was sent, by this provider or one of its
    /// element lanes.
    pub(super) element_acted_at: Arc<Mutex<Option<u64>>>,
    /// Password fields clicked, one for each window: nothing is typed into such a window
    /// until a click elsewhere in it is seen to move the focus, or the person acts.
    password_clicks: Vec<PasswordClick>,
    /// The keys, and the places they were sent to, that were seen to keep the focus in a
    /// field that takes them, in the action running.
    pub(super) stayed: Vec<(Keysym, Place)>,
}

/// True for a key press that is sent even into a password field: Tab and Escape, alone or
/// with modifiers, which only leave it, and modifiers on their own. Any other key can put
/// text in, submit, edit or copy the field, or open a list of what to fill it with.
pub(super) fn leaves_field(key: Option<Key>) -> bool {
    matches!(
        key,
        None | Some(Key::Named(NamedKey::Tab | NamedKey::Escape))
    )
}

impl<B: Backend> LinuxProvider<B> {
    /// The session has an accessibility bus, so programs can be asked.
    pub(super) fn can_ask(&self) -> bool {
        !matches!(self.backend.focus_bus(), FocusBus::Absent)
    }

    /// Whose window the keys go to, and that window.
    fn keys_go_to(&self) -> (Scope, Option<WindowId>) {
        let focus = self.backend.keyboard_focus();
        let scope = focus.as_ref().and_then(|f| {
            let pid = window_owner(f.window.as_ref()?)?.pid;
            Some(Scope::App {
                pid,
                app: f.app.clone(),
            })
        });
        (
            scope.unwrap_or(Scope::Unknown),
            focus.and_then(|f| f.window),
        )
    }

    /// Runs `ask` over a search of the accessibility bus; `None` where the session has no
    /// bus.
    fn search<R>(&self, ask: impl FnOnce(&mut Search<'_>) -> R) -> Result<Option<R>, Unreadable> {
        let a11y = match self.backend.focus_bus() {
            FocusBus::Absent => return Ok(None),
            FocusBus::Unreachable => return Err(Unreadable),
            FocusBus::Bus(a11y) => a11y,
        };
        let stopped = || self.interrupted();
        let now_ms = || self.backend.now_ms();
        Ok(Some(ask(&mut Search {
            a11y: a11y.as_ref(),
            own: &self.own,
            secure: self.secure.clone(),
            stopped: &stopped,
            now_ms: &now_ms,
        })))
    }

    /// What has the focus now.
    fn report(&self) -> Result<Option<Seen>, Unreadable> {
        let (scope, window) = self.keys_go_to();
        let Some(focused) = self.search(|s| s.read(&scope))? else {
            return Ok(None);
        };
        let focused = focused?;
        let place = Place {
            window,
            element: focused.element.clone(),
        };
        Ok(Some(Seen { place, focused }))
    }

    /// Where the focus is now, for input about to be sent that can move it.
    pub(super) fn focus_before(&self) -> Option<Place> {
        self.report().ok().flatten().map(|seen| seen.place)
    }

    /// Remembers that input was sent to `from` that can have moved the focus: `key` for a
    /// Tab or Enter, `None` or another key for other input. Such other input leaves an
    /// earlier Tab or Enter that is still unsettled in place.
    pub(super) fn focus_may_move(&mut self, from: Option<Place>, key: Option<Keysym>) {
        if !self.can_ask() {
            return;
        }
        let key = key.filter(|k| *k == keys::TAB || *k == keys::RETURN);
        if key.is_none() && self.focus.moved.as_ref().is_some_and(|m| m.key.is_some()) {
            return;
        }
        self.focus.moved = Some(Move {
            from,
            at_ms: self.backend.now_ms(),
            key,
        });
    }

    /// Remembers that an element was just pressed or given a new value.
    pub(super) fn element_acted(&mut self) {
        let now = self.backend.now_ms();
        let at = &self.focus.element_acted_at;
        *at.lock().unwrap_or_else(PoisonError::into_inner) = Some(now);
    }

    /// Gives what the latest element press or new value opened the time to take the focus
    /// and be reported. False when a stop ended the wait.
    fn wait_out_element_action(&mut self) -> bool {
        let at = &self.focus.element_acted_at;
        let Some(at_ms) = *at.lock().unwrap_or_else(PoisonError::into_inner) else {
            return true;
        };
        while self.backend.now_ms().saturating_sub(at_ms) < FOCUS_MOVE_LIMIT_MS {
            if self.interrupted() {
                return false;
            }
            self.backend.sleep_ms(FOCUS_POLL_MS);
        }
        true
    }

    /// What a click at `at` is about to land on, asked before it is sent: after it, a page
    /// may have put something else there.
    pub(super) fn click_target(&self, at: OsPoint) -> ClickTarget {
        let mut window = None;
        // Wayland says nothing about what is at a point: where programs can be asked at
        // all, it cannot be told. No window is known either, so this holds nothing back.
        let unknown = self.backend.session() == SessionKind::Wayland && self.can_ask();
        let mut password = (!unknown).then_some(false);
        if self.backend.session() == SessionKind::X11 && self.can_ask() {
            if let Hit::Window(w) = self.backend.window_at(at) {
                if let (Some(owner), Some(app)) = (window_owner(&w.id), w.app) {
                    let scope = Scope::App {
                        pid: owner.pid,
                        app,
                    };
                    // Root window pixels, which are AT-SPI's screen coordinates.
                    let (x, y) = (at.x.round() as i32, at.y.round() as i32);
                    password = match self.search(|s| s.password_at(&scope, x, y)) {
                        Ok(Some(said)) => said,
                        Ok(None) => Some(false),
                        Err(Unreadable) => None,
                    };
                    window = Some(w.id);
                }
            }
        }
        ClickTarget {
            password,
            window,
            from: self.focus_before(),
        }
    }

    /// A button went down on `target`. One on a password field, or on what cannot be told
    /// from one, holds text back by itself, whatever the program goes on to report. A click
    /// elsewhere in that window lets it go once the focus is seen to move, and so with a
    /// Tab or Enter not yet seen to move it: a click can leave the focus where it was.
    pub(super) fn clicked(&mut self, target: ClickTarget) {
        let now = self.backend.now_ms();
        if let Some(window) = target.window {
            let clicks = &mut self.focus.password_clicks;
            if target.password == Some(false) {
                for click in clicks.iter_mut().filter(|c| c.window == window) {
                    click.left_from = Some(target.from.clone());
                }
            } else {
                let known = target.password == Some(true)
                    || clicks
                        .iter()
                        .any(|c| c.window == window && c.until_ms.is_none());
                clicks.retain(|c| c.window != window);
                clicks.push(PasswordClick {
                    window,
                    at_ms: now,
                    until_ms: (!known).then(|| now + FOCUS_HOLD_MS),
                    left_from: None,
                });
            }
        }
        match self.focus.moved.take() {
            Some(moved)
                if moved.key.is_some()
                    && !matches!((&moved.from, &target.from), (Some(a), Some(b)) if a != b) =>
            {
                self.focus.moved = Some(Move {
                    at_ms: now,
                    ..moved
                });
            }
            _ => self.focus_may_move(target.from, None),
        }
    }

    /// The keys would go to a window whose password field was clicked, and `seen` does not
    /// show that the focus has left it since.
    fn held_by_password_click(&mut self, seen: Option<&Seen>) -> bool {
        let now = self.backend.now_ms();
        let idle_ms = self.backend.seconds_since_human_input().map(|s| s * 1000.0);
        let clicks = &mut self.focus.password_clicks;
        clicks.retain(|c| {
            let person_acted =
                idle_ms.is_some_and(|idle| idle < now.saturating_sub(c.at_ms) as f64);
            !person_acted && c.until_ms.map_or(true, |until| now < until)
        });
        if clicks.is_empty() {
            return false;
        }
        let Some(front) = self.backend.keyboard_focus().and_then(|f| f.window) else {
            return false;
        };
        let mut held = false;
        clicks.retain(|click| {
            if click.window != front {
                return true;
            }
            let left = seen.is_some_and(|seen| {
                let from = click.left_from.as_ref().and_then(Option::as_ref);
                !seen.focused.password
                    && matches!(
                        (from.and_then(|p| p.element.as_ref()), seen.place.element.as_ref()),
                        (Some(from), Some(now)) if from != now
                    )
            });
            held |= !left;
            !left
        });
        held
    }

    /// Waits for the last input that can have moved the focus to show, and says whether
    /// where the focus is can be believed. `after_text` is true when text was typed before
    /// a Tab or Enter of the action running.
    pub(super) fn settle_focus(&mut self, after_text: bool) -> bool {
        if !self.wait_out_element_action() {
            return false;
        }
        let Some(moved) = self.focus.moved.clone() else {
            return true;
        };
        let Move { from, at_ms, key } = moved;
        // The same key to the same field that took it before is spared the whole wait,
        // once that happened and text came in between, or once it happened twice. Two
        // such keys in a row are not spared after one, as the first may only have taken a
        // suggestion and the second move on.
        let times = key.zip(from.clone()).map_or(0, |pressed| {
            self.focus.stayed.iter().filter(|s| **s == pressed).count()
        });
        let spared = times >= 2 || (times == 1 && after_text);
        let since = |backend: &B| backend.now_ms().saturating_sub(at_ms);
        let first = FOCUS_SETTLE_MS.saturating_sub(since(&self.backend));
        if first > 0 {
            self.backend.sleep_ms(first);
        }
        let seen = loop {
            if self.interrupted() {
                return false;
            }
            let now = self.focus_before();
            // With either unknown, no move has been seen.
            if matches!((&from, &now), (Some(from), Some(now)) if now != from) {
                self.backend.sleep_ms(FOCUS_STABLE_MS);
                if self.focus_before() == now {
                    break true;
                }
            } else if spared || since(&self.backend) >= FOCUS_MOVE_LIMIT_MS {
                break false;
            } else {
                self.backend.sleep_ms(FOCUS_POLL_MS);
            }
            // One that never stops changing is not waited for without end.
            if since(&self.backend) >= FOCUS_MOVE_LIMIT_MS + FOCUS_STABLE_MS {
                return false;
            }
        };
        let believed = match key {
            _ if seen => true,
            // Clicking the field that has focus, or a key that moves nothing, is ordinary.
            None => true,
            Some(key) => match self.report() {
                Ok(Some(now))
                    if (key == keys::TAB && now.focused.keeps_tab)
                        || (key == keys::RETURN && now.focused.keeps_enter) =>
                {
                    if let Some(from) = from {
                        self.focus.stayed.push((key, from));
                    }
                    true
                }
                _ => since(&self.backend) >= FOCUS_HOLD_MS,
            },
        };
        if believed {
            self.focus.moved = None;
        }
        believed
    }

    /// No stop, no takeover, nothing protected on screen and the window with the keyboard
    /// allowed; else everything held is released.
    fn may_send_keys(
        &mut self,
        focus: &FocusConstraint,
        progress: &Progress,
    ) -> Result<(), ProviderError> {
        if self.interrupted() {
            return Err(self.abort(progress, ProviderError::TargetGone));
        }
        if self.person_acted(progress) {
            return Err(self.abort(progress, ProviderError::TakenOver));
        }
        // A release presses no key, so only the window is asked about.
        let event = InputEvent::KeyUp { key: keys::RETURN };
        let allowed = self
            .may_continue()
            .and_then(|()| self.keys_ok(focus, &event));
        allowed.map_err(|reason| self.abort(progress, reason))
    }

    /// Before a key that does more than leave a field, and before each piece of text: the
    /// focus has settled and the element that has it takes no password. Where a program that
    /// publishes a tree cannot say, the input is refused as into a password field.
    pub(super) fn guard_text(
        &mut self,
        focus: &FocusConstraint,
        progress: &mut Progress,
        after_text: bool,
    ) -> Result<(), ProviderError> {
        if !self.can_ask() {
            return Ok(());
        }
        // Waited out first, so that it takes none of the time a program is given to answer.
        // A stop that ends it is seen below.
        self.wait_out_element_action();
        let deadline = self.backend.now_ms() + ANSWER_LIMIT_MS;
        loop {
            // Asked again after every pause: the wait must not outlast a stop, the person
            // or a change of window.
            self.may_send_keys(focus, progress)?;
            let settled = self.settle_focus(after_text);
            self.may_send_keys(focus, progress)?;
            if !settled {
                return Err(self.abort(progress, ProviderError::SecureInput));
            }
            let report = self.report();
            let seen = report.as_ref().ok().and_then(Option::as_ref);
            if self.held_by_password_click(seen) {
                return Err(self.abort(progress, ProviderError::SecureInput));
            }
            let pause = match report {
                Ok(Some(seen)) if seen.focused.password => {
                    return Err(self.abort(progress, ProviderError::SecureInput));
                }
                Ok(Some(seen)) => {
                    // The focus moved on its own since the piece before: wait for it to
                    // come to rest, and ask again.
                    if progress
                        .into
                        .replace(seen.place.clone())
                        .map_or(true, |before| before == seen.place)
                    {
                        return self.may_send_keys(focus, progress);
                    }
                    FOCUS_SETTLE_MS
                }
                Ok(None) => return Ok(()),
                Err(Unreadable) => FOCUS_POLL_MS,
            };
            if self.backend.now_ms() >= deadline {
                return Err(self.abort(progress, ProviderError::SecureInput));
            }
            self.backend.sleep_ms(pause);
        }
    }

    /// Before an action that types, or presses such a key, starts: no password field has
    /// the focus, waiting for the focused program to say so. Every key and piece of text is
    /// checked again as it goes.
    pub(super) fn preflight_password(&mut self) -> Result<(), ProviderError> {
        let deadline = self.backend.now_ms() + ANSWER_LIMIT_MS;
        loop {
            match self.report() {
                Ok(None) => return Ok(()),
                Ok(Some(seen)) if !seen.focused.password => return Ok(()),
                Err(Unreadable) if self.backend.now_ms() < deadline && !self.interrupted() => {}
                _ => return Err(ProviderError::SecureInput),
            }
            self.backend.sleep_ms(FOCUS_POLL_MS);
        }
    }
}
