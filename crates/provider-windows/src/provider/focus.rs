//! When text and keys may be sent: only to an element that is known to have the keyboard
//! focus and to take no password.
//!
//! A program says what has focus when it gets to it, browsers often late, and until then it
//! answers with where the focus was. So input that can move the focus is remembered, and
//! the next text waits until the move is seen or, where it may well not have moved, until
//! it has had [`FOCUS_MOVE_LIMIT_MS`] to show. A Tab or Enter that is not seen to move it,
//! in a field that does not take that key as text, leaves the focus unknown: text is then
//! refused until another element is reported, for up to [`FOCUS_HOLD_MS`].

use super::{stop_asked, AnswerWait, Progress, WinProvider, FOCUS_POLL_MS};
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

/// What is remembered between commands about where the focus may have gone.
#[derive(Debug, Default)]
pub(super) struct Focus {
    /// A move not yet settled.
    moved: Option<Move>,
    /// Password fields clicked, one for each window: nothing is typed into such a window
    /// until a click elsewhere in it is seen to move the focus, or the person acts.
    password_clicks: Vec<PasswordClick>,
    /// The keys, and the elements they were sent to, that were seen to keep the focus in a
    /// field that takes them, in the action running.
    pub(super) stayed: Vec<(u16, u64)>,
}

impl<B: Backend> WinProvider<B> {
    /// The element with focus now, for input about to be sent that can move it.
    pub(super) fn focus_before(&mut self) -> Option<u64> {
        self.report_focus().element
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
        let from = self.focus_before();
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

    /// Waits for the last input that can have moved the focus to show, and says whether
    /// where the focus is can be believed. `after_text` is true when text was typed before
    /// a Tab or Enter of the action running.
    pub(super) fn settle_focus(&mut self, after_text: bool) -> bool {
        let Some(moved) = self.focus.moved else {
            return true;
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
        let seen = loop {
            let now = self.report_focus().element;
            if another(from, now) {
                self.backend.sleep_ms(FOCUS_STABLE_MS);
                if self.report_focus().element == now {
                    break true;
                }
            } else if spared || since(&self.backend) >= FOCUS_MOVE_LIMIT_MS {
                break false;
            } else {
                self.backend.sleep_ms(FOCUS_POLL_MS);
            }
            if self.interrupted() {
                return false;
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
            Some(vk) if self.keeps_focus(vk) => {
                if let Some(from) = from {
                    self.focus.stayed.push((vk, from));
                }
                true
            }
            Some(_) => since(&self.backend) >= FOCUS_HOLD_MS,
        };
        if believed {
            self.focus.moved = None;
        }
        believed
    }

    /// [`Backend::keeps_focus`], not taken to where a stop did not wait for the answer.
    fn keeps_focus(&mut self, vk: u16) -> bool {
        let interrupt = &self.interrupt;
        self.backend
            .keeps_focus_unless(vk, &|| stop_asked(interrupt))
            .unwrap_or(false)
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
        let wait = AnswerWait::new();
        let mut waited = 0;
        loop {
            // Asked again after every pause: the wait must not outlast a stop, the person
            // or a change of window.
            self.guard_keys(focus, progress)?;
            let settled = self.settle_focus(after_text);
            self.guard_keys(focus, progress)?;
            if !settled {
                return Err(self.refusal(ProviderError::SecureInput, progress));
            }
            let report = self.report_focus();
            if self.held_by_password_click(report) {
                return Err(self.refusal(ProviderError::SecureInput, progress));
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
                    return Err(self.refusal(ProviderError::SecureInput, progress));
                }
                _ => FOCUS_POLL_MS,
            };
            if wait.over(waited) {
                return Err(self.refusal(ProviderError::SecureInput, progress));
            }
            self.backend.sleep_ms(pause);
            waited += pause;
        }
    }
}

/// `now` is an element other than `from`. With either unknown, no move has been seen.
fn another(from: Option<u64>, now: Option<u64>) -> bool {
    matches!((from, now), (Some(from), Some(now)) if now != from)
}
