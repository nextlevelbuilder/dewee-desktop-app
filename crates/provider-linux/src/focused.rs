//! Which element has the keyboard focus, and whether it takes a password, read from the
//! accessibility bus (AT-SPI2) before keys that put text somewhere.
//!
//! Only roles, states and attributes are read, never a name's or a field's text. A program
//! that publishes nothing cannot be asked, and one that publishes a tree but does not
//! answer is [`Unreadable`], which the caller refuses.

use crate::accessibility::{A11yError, Accessibility, ObjectRef};
use crate::elements::{role, state, Secure, MAX_CHILDREN, MAX_NODES};
use dewee_desktop_control::AppId;
use dewee_provider_shared::OwnProcesses;
use std::collections::HashSet;

/// The longest one window's tree is searched for the focus.
const SEARCH_MS: u64 = 1_000;
/// How deep the element under a point is looked for.
const POINT_DEPTH: usize = 32;
/// The proxy every sandboxed application is reached through, under its own name.
const SANDBOX_PROXY: &str = "xdg-dbus-proxy";

/// Whose window the keys go to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Scope {
    /// A window of this process, running this app.
    App { pid: i32, app: AppId },
    /// It cannot be told: Wayland shows no focus, and an X window may name no owner.
    Unknown,
}

/// What the programs say about the focus.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Focused {
    /// The element that has it; `None` when nothing says it has.
    pub element: Option<ObjectRef>,
    /// The program publishes a tree at all.
    pub exposed: bool,
    /// A password field has it.
    pub password: bool,
    /// Tab typed there goes into the text and leaves the focus.
    pub keeps_tab: bool,
    /// Enter typed there goes into the text and leaves the focus.
    pub keeps_enter: bool,
}

/// A program publishes a tree, and what has the focus in it could not be read in time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Unreadable;

/// What a search of the accessibility bus needs.
pub(crate) struct Search<'a> {
    pub a11y: &'a dyn Accessibility,
    /// Dewee Desktop and this broker: their windows are refused elsewhere, and not read.
    pub own: &'a OwnProcesses,
    /// Password fields seen so far.
    pub secure: Secure,
    /// Whether a stop came: the search ends between two calls.
    pub stopped: &'a dyn Fn() -> bool,
    /// Milliseconds on a clock that only goes forward.
    pub now_ms: &'a dyn Fn() -> u64,
}

/// A top-level window on the bus.
struct Top {
    at: ObjectRef,
    active: bool,
    /// It belongs to a program that may not be the focused one: only an active window of
    /// it counts.
    active_only: bool,
}

/// An object that says it has the focus.
struct Claim {
    at: ObjectRef,
    role: u32,
    states: u64,
    active: bool,
}

fn has(states: u64, bit: u32) -> bool {
    states & (1 << bit) != 0
}

/// An object that has the focus itself, not one that holds the object that has it, as a
/// web document or a web view does.
fn settles(role: u32, states: u64) -> bool {
    has(states, state::EDITABLE)
        || matches!(
            role,
            role::PASSWORD_TEXT
                | role::TERMINAL
                | role::ENTRY
                | role::TEXT
                | role::PARAGRAPH
                | role::AUTOCOMPLETE
                | role::EDITBAR
                | role::PUSH_BUTTON
                | role::TOGGLE_BUTTON
                | role::CHECK_BOX
                | role::RADIO_BUTTON
                | role::COMBO_BOX
                | role::LIST_ITEM
                | role::MENU_ITEM
                | role::CHECK_MENU_ITEM
                | role::RADIO_MENU_ITEM
                | role::SLIDER
                | role::SPIN_BUTTON
                | role::LINK
                | role::TABLE_CELL
                | role::PAGE_TAB
                | role::TREE_ITEM
        )
}

/// An answer about an object that went away meanwhile is no answer; any other failure
/// means the program did not say.
fn answered<T>(answer: Result<T, A11yError>) -> Result<Option<T>, Unreadable> {
    match answer {
        Ok(v) => Ok(Some(v)),
        Err(A11yError::Gone) => Ok(None),
        Err(A11yError::Failed) => Err(Unreadable),
    }
}

impl Search<'_> {
    /// The roots of the applications to ask, and whether only their active windows count.
    fn roots(&self, scope: &Scope) -> Result<Vec<(ObjectRef, bool)>, Unreadable> {
        let all = self.a11y.applications().map_err(|_| Unreadable)?;
        let all: Vec<(ObjectRef, i32)> = all
            .into_iter()
            .filter(|(_, pid)| !self.own.contains(*pid))
            .collect();
        let Scope::App { pid, app } = scope else {
            return Ok(all.into_iter().map(|(root, _)| (root, false)).collect());
        };
        let of = |wanted: &dyn Fn(i32) -> bool| -> Vec<(ObjectRef, bool)> {
            all.iter()
                .filter(|(_, p)| wanted(*p))
                .map(|(root, _)| (root.clone(), false))
                .collect()
        };
        let runs = |p: i32, id: &str| {
            self.a11y
                .process(p)
                .is_some_and(|process| process.app.as_str() == id)
        };
        let mut roots = of(&|p| p == *pid);
        if roots.is_empty() {
            // Another process may be the one on the bus: one of the same app, or the proxy
            // a sandboxed app is reached through. Neither is known to have the keys, so
            // only a window it marks as the focused one counts.
            roots = of(&|p| runs(p, app.as_str()) || runs(p, SANDBOX_PROXY));
            roots
                .iter_mut()
                .for_each(|(_, active_only)| *active_only = true);
        }
        Ok(roots)
    }

    /// The top-level windows of `roots`, and whether a program did not answer.
    fn windows(&self, roots: &[(ObjectRef, bool)]) -> Result<(Vec<Top>, bool), Unreadable> {
        let mut tops = Vec::new();
        let mut silent = false;
        for (root, active_only) in roots {
            if (self.stopped)() {
                return Err(Unreadable);
            }
            let windows = match answered(self.a11y.children(root, MAX_CHILDREN, self.stopped)) {
                Ok(children) => children.map(|(c, _)| c).unwrap_or_default(),
                Err(Unreadable) => {
                    silent = true;
                    continue;
                }
            };
            for at in windows {
                if (self.stopped)() {
                    return Err(Unreadable);
                }
                match answered(self.a11y.role_and_states(&at)) {
                    Ok(Some((_, states))) => tops.push(Top {
                        active: has(states, state::ACTIVE),
                        at,
                        active_only: *active_only,
                    }),
                    Ok(None) => {}
                    Err(Unreadable) => silent = true,
                }
            }
        }
        tops.retain(|t| t.active || !t.active_only);
        Ok((tops, silent))
    }

    /// Adds what says it has the focus in `top`, and says whether the window has anything
    /// in it.
    fn search(&self, top: &Top, claims: &mut Vec<Claim>) -> Result<bool, Unreadable> {
        let active = top.active;
        let mut found = Vec::new();
        // The application's own search first: it does not cost a call for every object.
        for at in answered(self.a11y.focused_below(&top.at))?.unwrap_or_default() {
            if (self.stopped)() {
                return Err(Unreadable);
            }
            let Some((role, states)) = answered(self.a11y.role_and_states(&at))? else {
                continue;
            };
            if has(states, state::FOCUSED) {
                found.push(Claim {
                    at,
                    role,
                    states,
                    active,
                });
            }
        }
        if found.iter().any(|c| settles(c.role, c.states)) {
            claims.append(&mut found);
            return Ok(true);
        }
        // Nothing, or only something that holds the focused element, as a web document or
        // a view that embeds one does: the tree is read.
        let deadline = (self.now_ms)() + SEARCH_MS;
        let mut queue = vec![(top.at.clone(), false)];
        let mut seen = HashSet::new();
        let mut filled = !found.is_empty();
        let mut cut = false;
        while let Some((at, in_web)) = queue.pop() {
            if (self.stopped)() {
                return Err(Unreadable);
            }
            if seen.len() >= MAX_NODES || (self.now_ms)() > deadline {
                cut = true;
                break;
            }
            if !seen.insert(at.clone()) {
                continue;
            }
            let Some((role, states)) = answered(self.a11y.role_and_states(&at))? else {
                continue;
            };
            if has(states, state::DEFUNCT) || (!has(states, state::SHOWING) && !in_web) {
                continue;
            }
            if has(states, state::FOCUSED) {
                found.push(Claim {
                    at: at.clone(),
                    role,
                    states,
                    active,
                });
                if settles(role, states) {
                    continue;
                }
            }
            let Some((children, more)) =
                answered(self.a11y.children(&at, MAX_CHILDREN, self.stopped))?
            else {
                continue;
            };
            cut |= more;
            filled |= !children.is_empty() && at == top.at;
            let web = in_web || role == role::DOCUMENT_WEB;
            queue.extend(children.into_iter().rev().map(|c| (c, web)));
        }
        // A tree too large to search is believed where the program's own search named
        // something, and is unreadable where it named nothing.
        if cut && found.is_empty() {
            return Err(Unreadable);
        }
        claims.append(&mut found);
        Ok(filled)
    }

    /// The input type or role that makes the object a password field, or that it was one.
    fn is_password(&mut self, at: &ObjectRef, role: u32) -> Result<bool, Unreadable> {
        let password = role == role::PASSWORD_TEXT
            || self.secure.holds(at)
            || answered(self.a11y.attributes(at))?.is_some_and(|attributes| {
                ["text-input-type", "xml-input-type"].iter().any(|name| {
                    attributes
                        .get(*name)
                        .is_some_and(|t| t.eq_ignore_ascii_case("password"))
                })
            });
        if password {
            self.secure.remember(at);
        }
        Ok(password)
    }

    /// What has the keyboard focus in `scope`.
    pub(crate) fn read(&mut self, scope: &Scope) -> Result<Focused, Unreadable> {
        let roots = self.roots(scope)?;
        let (mut tops, mut silent) = self.windows(&roots)?;
        // A program that marks its focused window says which one counts. Some, browsers
        // among them, mark none: then every window is asked.
        if tops.iter().any(|t| t.active) {
            tops.retain(|t| t.active);
        }
        let mut claims = Vec::new();
        let mut exposed = false;
        for top in &tops {
            match self.search(top, &mut claims) {
                Ok(filled) => exposed |= filled,
                Err(Unreadable) => silent = true,
            }
        }
        // The one that has the focus itself, over one that only holds it.
        claims.sort_by_key(|c| settles(c.role, c.states));
        for claim in claims.iter().rev() {
            if self.is_password(&claim.at, claim.role)? {
                return Ok(Focused {
                    element: Some(claim.at.clone()),
                    exposed: true,
                    password: true,
                    ..Focused::default()
                });
            }
        }
        // A program that did not answer may be the one with the focus, unless an active
        // window says where it is.
        if silent && !claims.iter().any(|c| c.active) {
            return Err(Unreadable);
        }
        let Some(claim) = claims.pop() else {
            // With no window marked active and nothing focused, which program has the
            // keys is not known where the scope does not say.
            let exposed = exposed && (*scope != Scope::Unknown || tops.iter().any(|t| t.active));
            return Ok(Focused {
                exposed,
                keeps_tab: !exposed,
                keeps_enter: !exposed,
                ..Focused::default()
            });
        };
        let terminal = claim.role == role::TERMINAL;
        let lines = has(claim.states, state::MULTI_LINE);
        // A web engine's field says its tag; Tab moves on from one, and its text area
        // takes Enter.
        let web = lines
            && answered(self.a11y.attributes(&claim.at))?.is_some_and(|a| a.contains_key("tag"));
        Ok(Focused {
            element: Some(claim.at),
            exposed: true,
            password: false,
            keeps_tab: terminal || (lines && !web),
            keeps_enter: terminal || lines,
        })
    }

    /// Whether the element of `scope` at this point of the screen is a password field;
    /// `None` when a program that publishes a tree did not say.
    pub(crate) fn password_at(&mut self, scope: &Scope, x: i32, y: i32) -> Option<bool> {
        let roots = self.roots(scope).ok()?;
        let (tops, mut silent) = self.windows(&roots).ok()?;
        for top in tops {
            let mut at = top.at.clone();
            for _ in 0..POINT_DEPTH {
                if (self.stopped)() {
                    return None;
                }
                match answered(self.a11y.child_at(&at, x, y)) {
                    Ok(Some(Some(child))) if child != at => at = child,
                    Ok(_) => break,
                    Err(Unreadable) => {
                        silent = true;
                        break;
                    }
                }
            }
            if at == top.at {
                continue;
            }
            let password = answered(self.a11y.role_and_states(&at))
                .and_then(|found| found.map_or(Ok(false), |(role, _)| self.is_password(&at, role)));
            match password {
                Ok(true) => return Some(true),
                Ok(false) => {}
                Err(Unreadable) => silent = true,
            }
        }
        (!silent).then_some(false)
    }
}
