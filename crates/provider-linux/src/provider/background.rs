//! The background element actions of [`LinuxProvider`], through the accessibility bus. None
//! of them gives a window the focus, moves the pointer, sends a key or uses the clipboard.

use super::LinuxProvider;
use crate::accessibility::{Accessibility, Process};
use crate::backend::{Backend, FocusedApp, Hit, SessionKind};
use crate::elements::{self, Secure, Target, Tree};
use crate::ids::window_owner;
use crate::names::names_match;
use dewee_desktop_control::{
    AppId, BackgroundReason, BackgroundSupport, DesktopProvider, ElementAction, ElementHandle,
    ElementNode, ElementQuery, FoundElements, ProviderError, SessionType, WindowBinding, WindowId,
    WindowInfo,
};
use dewee_device_protocol::ELEMENT_CAPTURE_ACTION;
use std::collections::BTreeSet;
use std::sync::Arc;

/// The person's input this recent over a window of an app means they are using it.
const RECENT_SECONDS: f64 = 3.0;
/// Never acted on: desktop shells, which draw permission prompts and the lock screen
/// themselves; the portal's permission dialogs; and the sandbox's bus proxy, under whose
/// name every sandboxed application would be reached at once.
const REFUSED: [&str; 5] = [
    "gnome-shell",
    "org.gnome.Shell",
    "xdg-desktop-portal*",
    "org.freedesktop.impl.portal.*",
    "xdg-dbus-proxy",
];

/// The tree of an application with the node a handle names.
struct Found {
    tree: Tree,
    index: usize,
    node: ElementNode,
}

impl<B: Backend> LinuxProvider<B> {
    fn accessibility(&self) -> Result<Arc<dyn Accessibility>, ProviderError> {
        self.backend
            .accessibility()
            .ok_or(ProviderError::UnsupportedEnvironment)
    }

    /// The elements of `app`, read now.
    fn tree(&mut self, a11y: &dyn Accessibility, app: &AppId) -> Result<Tree, ProviderError> {
        let mut secure = self.secure.clone();
        self.read_tree(a11y, app, &mut secure)
    }

    fn read_tree(
        &self,
        a11y: &dyn Accessibility,
        app: &AppId,
        secure: &mut Secure,
    ) -> Result<Tree, ProviderError> {
        let stopped = || self.interrupted();
        let target = Target {
            a11y,
            app,
            own: &self.own,
            stopped: &stopped,
        };
        let roots = target.roots()?;
        if roots.is_empty() {
            return Err(self.no_tree(app));
        }
        let tree = target.walk(roots, secure)?;
        // A toolkit with accessibility off shows windows with nothing in them.
        if (tree.has_windows() && tree.bare()) || (!tree.has_windows() && self.has_window(app)) {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        Ok(tree)
    }

    fn has_window(&self, app: &AppId) -> bool {
        self.backend.windows().iter().any(|w| w.app == *app)
    }

    /// Why `app` has nothing on the accessibility bus: it publishes no tree, or, where
    /// windows can be seen and it has none, it is not running.
    fn no_tree(&self, app: &AppId) -> ProviderError {
        if self.backend.session() == SessionKind::X11 && !self.has_window(app) {
            ProviderError::TargetGone
        } else {
            ProviderError::UnsupportedEnvironment
        }
    }

    /// Reads the element `handle` names, with everything that decides what may be done
    /// with it: its windows, the modal dialogs over them and whether it is a password field.
    fn locate(&mut self, app: &AppId, handle: &ElementHandle) -> Result<Found, ProviderError> {
        let a11y = self.accessibility()?;
        let tree = self.tree(a11y.as_ref(), app)?;
        let index = tree.locate(handle).ok_or(ProviderError::TargetGone)?;
        let modal = self.modal_over(a11y.as_ref(), app);
        let mut secure = self.secure.clone();
        let stopped = || self.interrupted();
        let target = Target {
            a11y: a11y.as_ref(),
            app,
            own: &self.own,
            stopped: &stopped,
        };
        let node = elements::describe(&target, &tree, index, modal, &mut secure);
        Ok(Found {
            node: node?,
            tree,
            index,
        })
    }

    /// The modal windows the display server reports over `app`'s.
    fn modal_over(&self, a11y: &dyn Accessibility, app: &AppId) -> Option<elements::ModalWindows> {
        let mut all: Option<elements::ModalWindows> = None;
        let apps = a11y.applications().unwrap_or_default();
        for (_, pid) in apps {
            if !a11y.process(pid).is_some_and(|p| p.app == *app) {
                continue;
            }
            if let Some(found) = self.backend.modal_windows(pid) {
                let all = all.get_or_insert_with(Default::default);
                all.own += found.own;
                all.foreign += found.foreign;
            }
        }
        all
    }

    /// Immediately before a change: the stop shortcut works, no stop came, and the screen
    /// is neither locked nor showing an authentication prompt.
    fn may_change(&self) -> Result<(), ProviderError> {
        if !self.backend.stop_hotkey_active() {
            Err(ProviderError::UnsupportedEnvironment)
        } else if self.interrupted() {
            Err(ProviderError::TargetGone)
        } else if self.backend.screen_locked() {
            Err(ProviderError::ScreenLocked)
        } else if self.backend.permission_prompt_on_screen() {
            Err(ProviderError::PermissionPrompt)
        } else {
            Ok(())
        }
    }

    /// Asked again immediately before a change, as reading the tree can take seconds: the
    /// person, then what [`Self::may_change`] asks. Looking for the person can take as long
    /// on Wayland, so a stop that lands meanwhile still counts.
    /// [`ProviderError::OwnWindow`] is the refusal answered `busy`: nothing was sent.
    fn may_act_on(&self, app: &AppId) -> Result<(), ProviderError> {
        if self.person_on(app) {
            return Err(ProviderError::OwnWindow);
        }
        self.may_change()
    }

    /// Every key `app` goes by now (see `DesktopProvider::app_identity`): its ids, and the
    /// processes that publish elements or show windows under one of them, with the
    /// processes they started that publish under another name. `None` when it has no
    /// process to be told by. Asks the display server, the accessibility registry and the
    /// bus daemon, never the application.
    pub(super) fn identity(&self, app: &AppId) -> Option<Vec<String>> {
        let a11y = self.backend.accessibility()?;
        let mut names = vec![app.clone()];
        names.extend(self.app_aliases(std::slice::from_ref(app)).concat());
        let published: Vec<(i32, Process)> = a11y
            .applications()
            .ok()?
            .into_iter()
            .filter_map(|(_, pid)| Some((pid, a11y.process(pid)?)))
            .collect();
        let mut own: BTreeSet<i32> = published
            .iter()
            .filter(|(_, process)| names.contains(&process.app))
            .map(|(pid, _)| *pid)
            .collect();
        own.extend(
            self.backend
                .windows()
                .iter()
                .filter(|w| names.contains(&w.app))
                .filter_map(|w| window_owner(&w.id))
                .map(|owner| owner.pid),
        );
        if own.is_empty() {
            return None;
        }
        let started_by_it: Vec<i32> = published
            .iter()
            .filter(|(_, process)| {
                let mut parent = process.parent;
                (0..16).any(|_| {
                    if parent <= 1 {
                        return false;
                    }
                    if own.contains(&parent) {
                        return true;
                    }
                    parent = a11y.process(parent).map_or(0, |p| p.parent);
                    false
                })
            })
            .map(|(pid, _)| *pid)
            .collect();
        own.extend(started_by_it);
        Some(
            names
                .iter()
                .map(|name| format!("app:{}", name.as_str()))
                .chain(own.iter().map(|pid| format!("pid:{pid}")))
                .collect(),
        )
    }

    pub(super) fn support(&self) -> BackgroundSupport {
        let mut support = if self.backend.accessibility().is_some() {
            let mut actions: Vec<&'static str> = ElementAction::NAMES.to_vec();
            if !self.backend.pictures_windows() {
                actions.retain(|a| *a != ELEMENT_CAPTURE_ACTION);
            }
            // Without the stop shortcut nothing is changed, as no input is sent. A picture
            // changes nothing.
            if !self.backend.stop_hotkey_active() {
                actions.retain(|a| !matches!(*a, "elements.press" | "elements.set_value"));
            }
            BackgroundSupport {
                actions,
                reason: None,
                ..BackgroundSupport::unsupported(BackgroundReason::NotImplemented)
            }
        } else {
            // The session's accessibility service is what the person has to turn on, as the
            // permission is elsewhere.
            BackgroundSupport::unsupported(BackgroundReason::PermissionMissing)
        };
        let facts = self.backend.desktop_facts();
        support.os_version = facts.os_version;
        support.os_build = facts.os_build;
        support.compositor = facts.compositor;
        support.session = match self.backend.session() {
            SessionKind::X11 => SessionType::X11,
            SessionKind::Wayland => SessionType::Wayland,
        };
        support
    }

    pub(super) fn check_elements(&mut self, app: &AppId) -> Result<(), ProviderError> {
        let a11y = self.accessibility()?;
        if self.backend.screen_locked() {
            return Err(ProviderError::ScreenLocked);
        }
        if self.backend.permission_prompt_on_screen()
            || names_match(&self.backend.secure_owners(), app.as_str())
            || names_match(&REFUSED.map(str::to_owned), app.as_str())
        {
            return Err(ProviderError::PermissionPrompt);
        }
        let own_window = self
            .backend
            .windows()
            .iter()
            .any(|w| w.app == *app && self.is_own(&w.id));
        if own_window {
            return Err(ProviderError::OwnWindow);
        }
        let stopped = || self.interrupted();
        Target {
            a11y: a11y.as_ref(),
            app,
            own: &self.own,
            stopped: &stopped,
        }
        .roots()
        .map(drop)
    }

    /// The binding of `window`, one of `app`'s, when a picture of it can be taken now.
    /// Refuses as an element action does, and a window that is not `app`'s, is minimised or
    /// is one of Dewee's own.
    pub(super) fn bind_picture(
        &mut self,
        app: &AppId,
        window: &WindowId,
    ) -> Result<WindowBinding, ProviderError> {
        if !self.backend.pictures_windows() {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        self.check_elements(app)?;
        let shown = self.shown_window(app, window)?;
        if self.is_own(&shown.id) {
            return Err(ProviderError::OwnWindow);
        }
        if shown.minimized {
            return Err(ProviderError::TargetGone);
        }
        self.backend.bind_window(&shown)
    }

    /// The window of the screen that `window` names: itself, or, for a window of the
    /// accessibility tree, the one of the same process with the same title. When more or
    /// fewer than one can be meant, none is.
    fn shown_window(
        &mut self,
        app: &AppId,
        window: &WindowId,
    ) -> Result<WindowInfo, ProviderError> {
        let mut windows: Vec<WindowInfo> = self.backend.windows();
        windows.retain(|w| w.app == *app);
        let Some(named) = window.as_str().strip_prefix("ax.") else {
            return windows
                .into_iter()
                .find(|w| w.id == *window)
                .ok_or(ProviderError::TargetGone);
        };
        let a11y = self.accessibility()?;
        if elements::window_app(a11y.as_ref(), window.as_str()).as_ref() != Some(app) {
            return Err(ProviderError::TargetGone);
        }
        let mut parts = named.split('.');
        let pid: Option<i32> = parts.next().and_then(|p| p.parse().ok());
        let start: Option<u64> = parts.next().and_then(|p| p.parse().ok());
        windows.retain(|w| {
            window_owner(&w.id).is_some_and(|o| Some(o.pid) == pid && Some(o.start) == start)
        });
        let boot = a11y.boot().ok_or(ProviderError::TargetGone)?.to_owned();
        let tree = self.tree(a11y.as_ref(), app)?;
        let tops = tree.windows(&boot);
        let name = tops
            .iter()
            .find(|(id, _)| id == window)
            .map(|(_, name)| name.clone())
            .ok_or(ProviderError::TargetGone)?;
        let same_process = format!("ax.{}.{}.", pid.unwrap_or(0), start.unwrap_or(0));
        let in_process = tops
            .iter()
            .filter(|(id, _)| id.as_str().starts_with(&same_process))
            .count();
        let titled: Vec<usize> = (0..windows.len())
            .filter(|i| !name.is_empty() && windows[*i].title == name)
            .collect();
        match titled[..] {
            [one] => Ok(windows.swap_remove(one)),
            [] if windows.len() == 1 && in_process == 1 => Ok(windows.swap_remove(0)),
            _ => Err(ProviderError::TargetGone),
        }
    }

    pub(super) fn find_in(
        &mut self,
        app: &AppId,
        query: &ElementQuery,
    ) -> Result<FoundElements, ProviderError> {
        let a11y = self.accessibility()?;
        let tree = self.tree(a11y.as_ref(), app)?;
        let modal = self.modal_over(a11y.as_ref(), app);
        let mut secure = self.secure.clone();
        let stopped = || self.interrupted();
        let target = Target {
            a11y: a11y.as_ref(),
            app,
            own: &self.own,
            stopped: &stopped,
        };
        elements::find(&target, &tree, query, modal, &mut secure)
    }

    pub(super) fn read_one(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
    ) -> Result<ElementNode, ProviderError> {
        self.locate(app, handle).map(|found| found.node)
    }

    pub(super) fn press_one(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
    ) -> Result<(), ProviderError> {
        self.may_change()?;
        let found = self.locate(app, handle)?;
        let a11y = self.accessibility()?;
        let mut sent = false;
        let result = elements::press(a11y.as_ref(), &found.tree, found.index, &found.node, || {
            self.may_act_on(app)?;
            sent = true;
            Ok(())
        });
        if sent {
            self.element_acted();
        }
        result
    }

    pub(super) fn set_one(
        &mut self,
        app: &AppId,
        handle: &ElementHandle,
        value: &str,
    ) -> Result<(), ProviderError> {
        self.may_change()?;
        let found = self.locate(app, handle)?;
        let a11y = self.accessibility()?;
        let mut sent = false;
        let result = elements::set_value(
            a11y.as_ref(),
            &found.tree,
            found.index,
            &found.node,
            value,
            || {
                self.may_act_on(app)?;
                sent = true;
                Ok(())
            },
        );
        if sent {
            self.element_acted();
        }
        result
    }

    /// Whether the person is using `app`: it has the keyboard focus or holds an open menu,
    /// or their pointer was just over it; and true whenever that cannot be told.
    pub(super) fn person_on(&self, app: &AppId) -> bool {
        if self.backend.session() == SessionKind::Wayland {
            return match self.backend.accessibility() {
                Some(a11y) => elements::active_or_unknown(a11y.as_ref(), app),
                None => true,
            };
        }
        match self.backend.focused_app() {
            FocusedApp::Unknown => return true,
            FocusedApp::App(focused) if focused == *app => return true,
            FocusedApp::App(_) | FocusedApp::Nothing => {}
        }
        if self.backend.keyboard_grabbed()
            && self.backend.grab_owner().is_some_and(|g| g.app == *app)
        {
            return true;
        }
        match self.backend.seconds_since_human_input() {
            None => true,
            Some(idle) if idle >= RECENT_SECONDS => false,
            Some(_) => match self.backend.cursor().map(|at| self.backend.window_at(at)) {
                // A window whose owner cannot be told may be one of the application's.
                Some(Hit::Window(w)) => w.app.as_ref().map_or(true, |a| a == app),
                Some(Hit::Nothing) => false,
                Some(Hit::Unreadable) | None => true,
            },
        }
    }
}
