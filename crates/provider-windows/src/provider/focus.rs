//! When text and keys may be sent: only to an element that is known to have the keyboard
//! focus and to take no password.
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

use super::{stop_asked, AnswerWait, Progress, Shared, WinProvider, FOCUS_POLL_MS};
use crate::backend::{Backend, FocusReport};
use crate::keys;
use dewee_desktop_control::{FocusConstraint, OsPoint, ProviderError, WindowId};

/// Pause after input that can move the focus, before the first ask where it is.
pub(super) const FOCUS_SETTLE_MS: u64 = 100;
/// The longest such input is given to show in what the program reports.
pub(super) const FOCUS_MOVE_LIMIT_MS: u64 = 1_000;
/// How long a newly reported element must go on being reported before it is taken as where
/// the focus is: a program may pass the focus on.
const FOCUS_STABLE_MS: u64 = 50;
/// The longest the focus is given to come to rest once another element was reported and did
/// not stay.
pub(super) const FOCUS_REST_LIMIT_MS: u64 = 1_500;
/// How long text is refused after a Tab or Enter that was never seen to move the focus out
/// of a field that does not take it. After that the program's answer is believed again.
pub(super) const FOCUS_HOLD_MS: u64 = 5_000;

/// Input that was sent and can have moved the focus.
#[derive(Debug, Clone, Copy)]
pub(super) struct Move {
    /// The element that had focus before it.
    from: Option<u64>,
    /// When it was sent.
    at_ms: u64,
    /// The Tab or Enter sent; `None` for input that often leaves the focus where it is.
    key: Option<u16>,
}

/// A click on a password field.
#[derive(Debug)]
struct PasswordClick {
    /// The window clicked, where that could be told.
    window: Option<WindowId>,
    /// The person's input seen at the time.
    mark: Option<u64>,
    /// When it is let go by itself: only where what was clicked could not be told.
    until_ms: Option<u64>,
    /// A later click elsewhere in the window, and the element that had focus before it.
    left_from: Option<Option<u64>>,
}

/// What a click lands on, and where the focus was before it.
#[derive(Debug)]
pub(super) struct ClickTarget {
    /// `None` when it cannot be told.
    password: Option<bool>,
    window: Option<WindowId>,
    from: Option<u64>,
}

/// Which check refused keys or text as into a password field. It tells the checks apart
/// and nothing of what any field holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecureCheck {
    /// Before a keyboard action: the focused element is a password field.
    PasswordFocusedAtStart,
    /// Before a keyboard action: the program did not say what its focused field is.
    NoAnswerAtStart,
    /// A Tab or Enter was not seen to move the focus out of a field that does not take it.
    KeyNotSeenToMove,
    /// The focus was still moving at the end of the wait for it.
    FocusNeverRested,
    /// A password field was clicked and the focus was not seen to leave it.
    PasswordClicked,
    /// The element that has the focus is a password field.
    PasswordFocused,
    /// The program did not say what has the focus, or whether it takes a password.
    NoAnswer,
}

impl SecureCheck {
    /// A stable name, for logs.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PasswordFocusedAtStart => "password_focused_at_start",
            Self::NoAnswerAtStart => "no_answer_at_start",
            Self::KeyNotSeenToMove => "key_not_seen_to_move",
            Self::FocusNeverRested => "focus_never_rested",
            Self::PasswordClicked => "password_clicked",
            Self::PasswordFocused => "password_focused",
            Self::NoAnswer => "no_answer",
        }
    }
}

/// What is remembered between commands about where the focus may have gone.
#[derive(Debug, Default)]
pub(super) struct Focus {
    /// A move not yet settled.
    moved: Option<Move>,
    /// When the latest element press or new value was sent, by this provider or one of its
    /// element lanes.
    pub(super) element_acted_at: Shared<Option<u64>>,
    /// Password fields clicked, one for each window: nothing is typed into such a window
    /// until a click elsewhere in it is seen to move the focus, or the person acts.
    password_clicks: Vec<PasswordClick>,
    /// The keys, and the elements they were sent to, that were seen to keep the focus in a
    /// field that takes them, in the action running.
    pub(super) stayed: Vec<(u16, u64)>,
}

impl<B: Backend> WinProvider<B> {
    /// The element with focus now, for input about to be sent that can move it.
    pub(super) fn focus_before(&self) -> Option<u64> {
        self.backend.focus_report().element
    }

    /// Remembers that input was sent to the element `from` that can have moved the focus:
    /// `key` for a Tab or Enter, `None` for other input. Such other input leaves an earlier
    /// Tab or Enter that is still unsettled in place.
    pub(super) fn focus_may_move(&mut self, from: Option<u64>, key: Option<u16>) {
        let key = key.filter(|vk| *vk == keys::TAB || *vk == keys::RETURN);
        if key.is_none() && self.focus.moved.is_some_and(|m| m.key.is_some()) {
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
        *self.focus.element_acted_at.lock() = Some(self.backend.now_ms());
    }

    /// Gives what the latest element press or new value opened the time to take the focus
    /// and be reported.
    fn wait_out_element_action(&mut self) -> Result<(), SecureCheck> {
        let Some(at_ms) = *self.focus.element_acted_at.lock() else {
            return Ok(());
        };
        while self.backend.now_ms().saturating_sub(at_ms) < FOCUS_MOVE_LIMIT_MS {
            if self.interrupted() {
                return Err(SecureCheck::FocusNeverRested);
            }
            self.backend.sleep_ms(FOCUS_POLL_MS);
        }
        Ok(())
    }

    /// What a click at `at` is about to land on, asked before it is sent: after it, a page
    /// may have put something else there. A stop does not wait for the program's answer,
    /// and one that came meanwhile, or the person, ends the action here.
    pub(super) fn click_target(
        &mut self,
        at: OsPoint,
        progress: &Progress,
    ) -> Result<ClickTarget, ProviderError> {
        let interrupt = &self.interrupt;
        let password = self
            .backend
            .password_at_unless(at, &|| stop_asked(interrupt))
            .unwrap_or(None);
        let window = self.backend.window_at(at).and_then(|t| t.window);
        let from = self
            .backend
            .focus_report_unless(&|| stop_asked(interrupt))
            .ok()
            .and_then(|report| report.element);
        self.may_go_on(progress)?;
        Ok(ClickTarget {
            password,
            window,
            from,
        })
    }

    /// A button went down on `target`. One on a password field, or on what cannot be told
    /// from one, holds text back by itself, whatever the program goes on to report. A click
    /// elsewhere in that window lets it go once the focus is seen to move, and so with a
    /// Tab or Enter not yet seen to move it: a click can leave the focus where it was.
    pub(super) fn clicked(&mut self, target: ClickTarget) {
        let now = self.backend.now_ms();
        if target.password == Some(false) {
            for click in &mut self.focus.password_clicks {
                if click.window.is_none() || click.window == target.window {
                    click.left_from = Some(target.from);
                }
            }
        } else {
            let mark = self.backend.human_input_mark();
            let clicks = &mut self.focus.password_clicks;
            let known = target.password == Some(true)
                || clicks
                    .iter()
                    .any(|c| c.window == target.window && c.until_ms.is_none());
            clicks.retain(|c| c.window != target.window);
            clicks.push(PasswordClick {
                window: target.window,
                mark,
                until_ms: (!known).then(|| now + FOCUS_HOLD_MS),
                left_from: None,
            });
        }
        match self.focus.moved {
            Some(moved) if moved.key.is_some() && !another(moved.from, target.from) => {
                self.focus.moved = Some(Move {
                    at_ms: now,
                    ..moved
                });
            }
            _ => {
                self.focus.moved = None;
                self.focus_may_move(target.from, None);
            }
        }
    }

    /// The keys would go to a window whose password field was clicked, and `report` does
    /// not show that the focus has left it since.
    fn held_by_password_click(&mut self, report: FocusReport) -> bool {
        let (mark, now) = (self.backend.human_input_mark(), self.backend.now_ms());
        let clicks = &mut self.focus.password_clicks;
        clicks.retain(|c| c.mark == mark && c.until_ms.map_or(true, |until| now < until));
        if clicks.is_empty() {
            return false;
        }
        let Some(front) = self.backend.keyboard_focus() else {
            return false;
        };
        let mut held = false;
        clicks.retain(|click| {
            if click.window.is_some() && click.window != front.window {
                return true;
            }
            let left = report.password == Some(false)
                && click
                    .left_from
                    .is_some_and(|from| another(from, report.element));
            held |= !left;
            !left
        });
        held
    }

    /// Notes and logs that `check` refused input as into a password field.
    pub(super) fn note_secure(&mut self, check: SecureCheck) {
        self.refused_by = Some(check);
        eprintln!(
            "dewee computer use: input refused as secure_input: {}",
            check.as_str()
        );
    }

    /// [`Self::refusal`] as into a password field, by `check`.
    fn secure(&mut self, check: SecureCheck, progress: &Progress) -> ProviderError {
        self.note_secure(check);
        self.refusal(ProviderError::SecureInput, progress)
    }

    /// Waits for the last input that can have moved the focus to show, and says why where
    /// the focus is cannot be believed, if it cannot. `after_text` is true when text was
    /// typed before a Tab or Enter of the action running.
    pub(super) fn settle_focus(&mut self, after_text: bool) -> Result<(), SecureCheck> {
        self.wait_out_element_action()?;
        let Some(moved) = self.focus.moved else {
            return Ok(());
        };
        let Move { from, at_ms, key } = moved;
        // The same key to the same field that took it before is spared the whole wait,
        // once that happened and text came in between, or once it happened twice. Two
        // such keys in a row are not spared after one, as the first may only have taken a
        // suggestion and the second move on.
        let times = key.zip(from).map_or(0, |pressed| {
            self.focus.stayed.iter().filter(|s| **s == pressed).count()
        });
        let spared = times >= 2 || (times == 1 && after_text);
        let since = |backend: &B| backend.now_ms().saturating_sub(at_ms);
        let first = FOCUS_SETTLE_MS.saturating_sub(since(&self.backend));
        if first > 0 {
            self.backend.sleep_ms(first);
        }
        // When another element was first reported that then was not reported again.
        let mut unrested_since = None;
        let seen = loop {
            let now = self.backend.focus_report().element;
            if another(from, now) {
                self.backend.sleep_ms(FOCUS_STABLE_MS);
                if self.backend.focus_report().element == now {
                    break true;
                }
                unrested_since.get_or_insert(self.backend.now_ms());
            } else if (unrested_since.is_none() || now.is_some())
                && (spared || since(&self.backend) >= FOCUS_MOVE_LIMIT_MS)
            {
                // Only what is reported ends the wait for a move: how long the asks and
                // pauses took says nothing about the focus.
                break false;
            } else {
                self.backend.sleep_ms(FOCUS_POLL_MS);
            }
            if self.interrupted() {
                return Err(SecureCheck::FocusNeverRested);
            }
            // One that never stops changing is not waited for without end.
            let now_ms = self.backend.now_ms();
            if unrested_since.is_some_and(|t| now_ms.saturating_sub(t) >= FOCUS_REST_LIMIT_MS) {
                return Err(SecureCheck::FocusNeverRested);
            }
        };
        let believed = match key {
            _ if seen => true,
            // Clicking the field that has focus, or a key that moves nothing, is ordinary.
            None => true,
            Some(vk) if self.backend.keeps_focus(vk) => {
                if let Some(from) = from {
                    self.focus.stayed.push((vk, from));
                }
                true
            }
            Some(_) => since(&self.backend) >= FOCUS_HOLD_MS,
        };
        if !believed {
            return Err(SecureCheck::KeyNotSeenToMove);
        }
        self.focus.moved = None;
        Ok(())
    }

    /// Before keys that could enter or submit something, and before each piece of text:
    /// where keys go is allowed, the focus has settled, and the element that has it takes
    /// no password. Where any of that cannot be told, the input is refused as into a
    /// password field.
    pub(super) fn guard_text(
        &mut self,
        focus: &FocusConstraint,
        progress: &mut Progress,
        after_text: bool,
    ) -> Result<(), ProviderError> {
        // From the first ask of what has the focus: the wait for a move to show is not
        // part of it.
        let mut wait = None;
        loop {
            // Asked again after every pause: the wait must not outlast a stop, the person
            // or a change of window.
            self.guard_keys(focus, progress)?;
            let settled = self.settle_focus(after_text);
            self.guard_keys(focus, progress)?;
            if let Err(check) = settled {
                return Err(self.secure(check, progress));
            }
            let now_ms = self.backend.now_ms();
            let wait = wait.get_or_insert_with(|| AnswerWait::new(now_ms));
            let report = self.backend.focus_report();
            if self.held_by_password_click(report) {
                return Err(self.secure(SecureCheck::PasswordClicked, progress));
            }
            let pause = match (report.password, report.element) {
                (Some(false), Some(element)) => {
                    // The focus moved on its own since the piece before: wait for it to
                    // come to rest, and ask again.
                    if progress
                        .into
                        .replace(element)
                        .map_or(true, |p| p == element)
                    {
                        // The program may have taken long to answer.
                        return self.guard_keys(focus, progress);
                    }
                    FOCUS_SETTLE_MS
                }
                (Some(true), _) => {
                    return Err(self.secure(SecureCheck::PasswordFocused, progress));
                }
                _ => FOCUS_POLL_MS,
            };
            if wait.over(self.backend.now_ms()) {
                // Only an element that changed since the piece before waits this long.
                let check = if pause == FOCUS_SETTLE_MS {
                    SecureCheck::FocusNeverRested
                } else {
                    SecureCheck::NoAnswer
                };
                return Err(self.secure(check, progress));
            }
            self.backend.sleep_ms(pause);
        }
    }
}

/// `now` is an element other than `from`. With either unknown, no move has been seen.
fn another(from: Option<u64>, now: Option<u64>) -> bool {
    matches!((from, now), (Some(from), Some(now)) if now != from)
}
