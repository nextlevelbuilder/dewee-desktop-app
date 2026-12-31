//! Application rules of the workspace policy under whole-desktop access (ADR-039 §12).
//!
//! A rule for `app:<id>` applies to a grant of that application through the policy's own
//! matchers. A whole-desktop grant has no application in its resource, and only the device
//! knows which application a window belongs to, so here every application a rule names for
//! the command is kept out of it: it is not looked at, typed into, clicked or listed.
//! `apps.open` and `apps.focus` name their application, so its rule applies to them as it
//! stands: a deny refuses, an ask needs the approval of that exact command.

use crate::action::{AppId, CaptureTarget, DesktopAction, WindowId};
use crate::capture::OsPoint;
use crate::files::action_access;
use crate::provider::{
    topmost_window_at, ActionOutput, DesktopProvider, FocusConstraint, WindowInfo,
};
use dewee_device_broker::{Matcher, Policy, PolicyLayer, Restriction, Rule, Verdict};
use dewee_device_protocol::{Access, CommandEnvelope, FailureCode};
use std::borrow::Cow;

/// The risk of an action as a workspace rule names it, pinned by the contract fixture
/// `policy.risks.json`: writing a file and reading the clipboard are high, anything else
/// that changes the computer is medium, looking and listing are low.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuleRisk {
    /// Looking and listing.
    Low,
    /// Changing the computer.
    Medium,
    /// Writing files and reading the clipboard.
    High,
}

impl RuleRisk {
    /// The risk of the action named `action`.
    pub fn of(action: &str) -> Self {
        match action {
            "files.write" | "clipboard.read" => Self::High,
            _ if action_access(action) == Some(Access::Control) => Self::Medium,
            _ => Self::Low,
        }
    }
}

/// What the rules mean for one command under a whole-desktop grant.
pub(crate) struct AppRules<'a> {
    /// The policy to decide the command under.
    pub policy: Cow<'a, Policy>,
    /// The applications kept out of it, empty when none is.
    pub excluded: Vec<AppId>,
}

impl<'a> AppRules<'a> {
    /// `aliases` is `DesktopProvider::app_aliases`: the other ids of the applications the
    /// rules name, which the rules reach as well.
    pub(crate) fn for_command(
        policy: &'a Policy,
        cmd: &CommandEnvelope,
        action: &DesktopAction,
        aliases: impl FnOnce(&[AppId]) -> Vec<Vec<AppId>>,
    ) -> Self {
        let mut rules = Self {
            policy: Cow::Borrowed(policy),
            excluded: Vec::new(),
        };
        let resource = cmd.resource.as_str();
        let granted_app = resource.strip_prefix("app:");
        if granted_app.is_none() && !resource.starts_with("desktop:") {
            return rules;
        }
        let mut restricted: Vec<(AppId, Restriction)> = policy
            .layers
            .iter()
            .flat_map(|layer| layer.rules.iter())
            .filter(|rule| {
                rule.when
                    .agent
                    .as_ref()
                    .map_or(true, |a| *a == cmd.agent_id)
                    && rule.when.action.as_ref().map_or(true, |a| *a == cmd.action)
            })
            .filter_map(|rule| {
                let app = rule.when.resource.as_ref()?.as_str().strip_prefix("app:")?;
                Some((AppId::new(app).ok()?, rule.then))
            })
            .collect();
        if restricted.is_empty() {
            return rules;
        }
        let named: Vec<AppId> = restricted.iter().map(|(app, _)| app.clone()).collect();
        let others: Vec<(AppId, Restriction)> = restricted
            .iter()
            .zip(aliases(&named))
            .flat_map(|((_, then), ids)| ids.into_iter().map(|id| (id, *then)))
            .collect();
        restricted.extend(others);
        let strictest = |app: &str| {
            restricted
                .iter()
                .filter(|(named, _)| named.as_str().eq_ignore_ascii_case(app))
                .map(|(_, then)| *then)
                .max_by_key(|then| Verdict::from(*then))
        };
        // Under a grant of one application its rules apply as they stand, whatever the
        // case the id is written in.
        if let Some(app) = granted_app {
            if let Some(then) = strictest(app) {
                rules.policy = Cow::Owned(narrowed(policy, cmd, then));
            }
            return rules;
        }
        match action {
            DesktopAction::OpenApp { app } | DesktopAction::FocusApp { app } => {
                if let Some(then) = strictest(app.as_str()) {
                    rules.policy = Cow::Owned(narrowed(policy, cmd, then));
                }
            }
            DesktopAction::Capture { .. }
            | DesktopAction::ListWindows { .. }
            | DesktopAction::FocusWindow { .. }
            | DesktopAction::PointerMove { .. }
            | DesktopAction::PointerClick { .. }
            | DesktopAction::PointerDrag { .. }
            | DesktopAction::PointerScroll { .. }
            | DesktopAction::TypeText { .. }
            | DesktopAction::KeyPress { .. } => {
                rules.excluded = restricted.into_iter().map(|(app, _)| app).collect();
                rules.excluded.sort_by(|a, b| a.as_str().cmp(b.as_str()));
                rules.excluded.dedup();
            }
            DesktopAction::ListDisplays
            | DesktopAction::ListApps
            | DesktopAction::Wait { .. }
            | DesktopAction::ClipboardRead
            | DesktopAction::ClipboardWrite { .. } => {}
        }
        rules
    }
}

/// `policy` with one more rule on the command's action.
fn narrowed(policy: &Policy, cmd: &CommandEnvelope, then: Restriction) -> Policy {
    let mut policy = policy.clone();
    let rule = Rule {
        when: Matcher {
            action: Some(cmd.action.clone()),
            ..Matcher::default()
        },
        then,
    };
    if policy.layers.is_empty() {
        // No layers already denies everything.
        return policy;
    }
    policy.layers.push(PolicyLayer {
        rules: vec![rule],
        ..PolicyLayer::default()
    });
    policy
}

fn windows_now<P: DesktopProvider>(provider: &mut P) -> Result<Vec<WindowInfo>, FailureCode> {
    match provider.perform(
        &DesktopAction::ListWindows { app: None },
        &[],
        &FocusConstraint::Device,
    ) {
        Ok(ActionOutput::Windows(windows)) => Ok(windows),
        Ok(_) => Err(FailureCode::ProviderFailed),
        Err(e) => Err(e.code()),
    }
}

/// Refuses, `policy_denied`, a command that would show or reach a window of an application
/// `except` keeps out, as the windows are now. It is asked before the command is decided, so
/// a refusal spends no approval, and again after a capture, so a window that appeared
/// meanwhile discards it. Providers also check `except` before every input event.
pub(crate) fn keep_out<P: DesktopProvider>(
    provider: &mut P,
    action: &DesktopAction,
    points: &[OsPoint],
    focus: &FocusConstraint,
    except: &FocusConstraint,
) -> Result<(), FailureCode> {
    // The list is filtered after it is read, so there is nothing to refuse.
    if matches!(action, DesktopAction::ListWindows { .. }) {
        return Ok(());
    }
    let windows = windows_now(provider)?;
    let excluded = |w: &WindowInfo| except.excludes(&w.app);
    // A window that is named must be listed as one of an application that is let in.
    let hidden = |id: &WindowId| !windows.iter().any(|w| w.id == *id && !excluded(w));
    let reached = match action {
        DesktopAction::Capture {
            target: CaptureTarget::Window(id),
            ..
        } => hidden(id),
        // A whole screen or display, or a region of one, shows everything drawn on it, panels
        // and popups included. With no window listed at all, a list that could not be read
        // cannot be told from an empty desktop.
        DesktopAction::Capture { .. } => {
            windows.is_empty()
                || windows.iter().any(|w| !w.minimized && excluded(w))
                || provider
                    .drawn_apps()
                    .map_or(true, |apps| apps.iter().any(|a| except.excludes(a)))
        }
        DesktopAction::FocusWindow { window } => hidden(window),
        DesktopAction::TypeText { .. } | DesktopAction::KeyPress { .. } => {
            windows.iter().any(|w| w.focused && excluded(w))
        }
        _ => points
            .iter()
            .any(|at| topmost_window_at(&windows, *at).is_some_and(excluded)),
    };
    let named = match focus {
        FocusConstraint::Window(id) => hidden(id),
        _ => false,
    };
    if reached || named {
        return Err(FailureCode::PolicyDenied);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::RuleRisk;
    use crate::{DesktopAction, ElementAction, FilesAction};
    use serde_json::Value;
    use std::collections::BTreeMap;

    /// The pinned table names each action's risk.
    #[test]
    fn every_action_has_the_pinned_risk() {
        let path = format!(
            "{}/../protocol/fixtures/v1/policy.risks.json",
            env!("CARGO_MANIFEST_DIR")
        );
        let pinned: BTreeMap<String, Value> =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let ours: BTreeMap<String, Value> = DesktopAction::NAMES
            .iter()
            .chain(FilesAction::NAMES)
            .chain(ElementAction::NAMES)
            .map(|name| {
                let risk = match RuleRisk::of(name) {
                    RuleRisk::Low => "low",
                    RuleRisk::Medium => "medium",
                    RuleRisk::High => "high",
                };
                ((*name).to_owned(), Value::from(risk))
            })
            .collect();
        assert_eq!(ours, pinned);
    }
}
