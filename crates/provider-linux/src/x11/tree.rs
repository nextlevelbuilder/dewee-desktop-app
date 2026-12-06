//! Reading the X window tree: which window and which process own a point or the keyboard,
//! and which windows and displays there are. Only reads; nothing here changes the desktop.

use super::Conn;
use crate::backend::{GrabOwner, Hit, KeyboardFocus, StackedWindow};
use crate::ids::{linux_app_id, process_start_ticks, same_host, window_id, window_xid};
use dewee_desktop_control::{
    AppId, Bounds, DisplayId, DisplayInfo, OsPoint, ProviderError, WindowId, WindowInfo,
};
use x11rb::connection::Connection;
use x11rb::protocol::randr::ConnectionExt as _;
use x11rb::protocol::res::{self, ConnectionExt as _};
use x11rb::protocol::shape::{self, ConnectionExt as _};
use x11rb::protocol::xproto::{
    AtomEnum, ClientMessageEvent, ConfigureWindowAux, ConnectionExt as _, EventMask, GrabMode,
    GrabStatus, InputFocus, MapState, StackMode, Window, WindowClass,
};
use x11rb::{CURRENT_TIME, NONE};

/// The pid owning a window. `res` is there when the server has X-Resource and gives the
/// pid of the window's local connection; `claimed` is the window's `_NET_WM_PID`;
/// `machine` its `WM_CLIENT_MACHINE`. With X-Resource, the server's pid is trusted unless
/// the window names another machine. Without it, the claimed pid is used only when the
/// window names this machine.
fn owner_pid(
    hostname: &str,
    machine: Option<&str>,
    res: Option<impl FnOnce() -> Option<i32>>,
    claimed: impl FnOnce() -> Option<i32>,
) -> Option<i32> {
    let pid = match res {
        Some(server_pid) => {
            if machine.is_some_and(|m| !same_host(hostname, m)) {
                return None;
            }
            server_pid()?
        }
        None => {
            if !same_host(hostname, machine?) {
                return None;
            }
            claimed()?
        }
    };
    (pid > 0).then_some(pid)
}

/// True when the first of a window's `_NET_WM_WINDOW_TYPE` values, the one it prefers, is
/// one of `menus`.
fn is_menu(types: &[u32], menus: &[u32]) -> bool {
    types.first().is_some_and(|t| menus.contains(t))
}

/// The first of `windows` the X server created itself rather than a client: its id has
/// no client bits above the setup's `resource_id_mask`. Clients can only make ids inside
/// their own base, so no client can pass for one. Among root children, only the
/// compositor overlay is such a window.
fn server_window(windows: impl IntoIterator<Item = Window>, mask: u32) -> Option<Window> {
    windows.into_iter().find(|w| *w != NONE && w & !mask == 0)
}

/// `PointerRoot` as `GetInputFocus` reports it.
const POINTER_ROOT: Window = 1;

/// The process owning a window, identified.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Owner {
    /// Its process id.
    pub pid: i32,
    /// When the process started, in clock ticks since boot.
    pub start: u64,
    /// The app it runs.
    pub app: AppId,
}

/// A root child that is mapped, with its place on the screen.
struct TopWindow {
    id: Window,
    bounds: Bounds,
    border: u16,
    /// An input-only window, which takes input but shows nothing.
    input_only: bool,
    /// Not managed by the window manager: a popup menu, tooltip or lock screen.
    override_redirect: bool,
}

fn read(path: String) -> Option<String> {
    std::fs::read_to_string(path).ok()
}

impl Conn {
    /// A window property as raw bytes, whatever its type, up to 64 KiB.
    pub fn property(&self, window: Window, property: u32) -> Option<(u32, Vec<u8>)> {
        let any = u32::from(AtomEnum::ANY);
        let reply = self
            .conn
            .get_property(false, window, property, any, 0, 16_384)
            .ok()?
            .reply()
            .ok()?;
        (reply.type_ != NONE).then_some((reply.type_, reply.value))
    }

    /// A 32-bit property, as values.
    pub fn property32(&self, window: Window, property: u32) -> Option<Vec<u32>> {
        let any = u32::from(AtomEnum::ANY);
        let reply = self
            .conn
            .get_property(false, window, property, any, 0, 16_384)
            .ok()?
            .reply()
            .ok()?;
        let values = reply.value32()?.collect();
        Some(values)
    }

    fn has_wm_state(&self, window: Window) -> bool {
        self.property(window, self.atoms.WM_STATE).is_some()
    }

    fn children(&self, window: Window) -> Option<(Window, Vec<Window>)> {
        let tree = self.conn.query_tree(window).ok()?.reply().ok()?;
        Some((tree.parent, tree.children))
    }

    /// The client window inside a root child: itself when the window manager manages it
    /// (it has `WM_STATE`), else the first descendant that has it, within the depth a
    /// reparenting window manager adds; itself when none has.
    pub fn client_of(&self, top: Window) -> Window {
        if self.has_wm_state(top) {
            return top;
        }
        let mut level = vec![top];
        for _ in 0..3 {
            let mut next = Vec::new();
            for w in level {
                let Some((_, children)) = self.children(w) else {
                    continue;
                };
                for c in children.into_iter().rev() {
                    if self.has_wm_state(c) {
                        return c;
                    }
                    next.push(c);
                }
            }
            level = next;
        }
        top
    }

    /// The process owning `window`, when it can be identified. When the server has the
    /// X-Resource extension, the pid it knows for the window's local connection, whatever
    /// the window claims (a Flatpak app's `_NET_WM_PID` is its pid inside the sandbox),
    /// unless the window names another machine in `WM_CLIENT_MACHINE`: a client forwarded
    /// over `ssh -X` reaches the server through the local `ssh`, whose pid says nothing of
    /// the app. Without X-Resource, `_NET_WM_PID`, with a `WM_CLIENT_MACHINE` naming this
    /// machine. Never identified without this boot's id.
    pub fn owner(&self, window: Window) -> Option<Owner> {
        let boot = self.boot.as_deref()?;
        let machine = self
            .property(window, u32::from(AtomEnum::WM_CLIENT_MACHINE))
            .map(|(_, m)| {
                String::from_utf8_lossy(&m)
                    .trim_end_matches('\0')
                    .to_owned()
            });
        let res = self.has_res.then_some(|| self.server_pid(window));
        let claimed = || {
            let pid = *self.property32(window, self.atoms._NET_WM_PID)?.first()?;
            i32::try_from(pid).ok()
        };
        let pid = owner_pid(&self.hostname, machine.as_deref(), res, claimed)?;
        let start = process_start_ticks(&read(format!("/proc/{pid}/stat"))?)?;
        let environ = std::fs::read(format!("/proc/{pid}/environ")).unwrap_or_default();
        let exe = std::fs::read_link(format!("/proc/{pid}/exe"))
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
            .or_else(|| read(format!("/proc/{pid}/comm")).map(|c| c.trim().to_owned()));
        let app = linux_app_id(&environ, exe.as_deref(), pid, || Some(start), boot)?;
        Some(Owner { pid, start, app })
    }

    /// The pid of the local client that created `window`, as the X server knows it.
    fn server_pid(&self, window: Window) -> Option<i32> {
        let spec = res::ClientIdSpec {
            client: window,
            mask: res::ClientIdMask::LOCAL_CLIENT_PID,
        };
        let reply = self.conn.res_query_client_ids(&[spec]).ok()?.reply().ok()?;
        let pid = *reply.ids.first()?.value.first()?;
        i32::try_from(pid).ok().filter(|p| *p > 0)
    }

    /// The id of a client window with an identified owner.
    pub fn window_id(&self, client: Window, owner: &Owner) -> Option<WindowId> {
        window_id(client, owner.pid, owner.start, self.boot.as_deref()?)
    }

    /// True when no other client holds the pointer. Taking and dropping a grab is the only
    /// way X11 tells.
    pub fn pointer_free(&self) -> bool {
        let grabbed = self
            .conn
            .grab_pointer(
                false,
                self.root,
                EventMask::NO_EVENT,
                GrabMode::ASYNC,
                GrabMode::ASYNC,
                NONE,
                NONE,
                CURRENT_TIME,
            )
            .ok()
            .and_then(|c| c.reply().ok())
            .map(|r| r.status);
        if grabbed == Some(GrabStatus::SUCCESS) {
            let _ = self.conn.ungrab_pointer(CURRENT_TIME);
            let _ = self.conn.flush();
            return true;
        }
        false
    }

    /// True when no other client holds the keyboard.
    pub fn keyboard_free(&self) -> bool {
        let grabbed = self
            .conn
            .grab_keyboard(
                false,
                self.root,
                CURRENT_TIME,
                GrabMode::ASYNC,
                GrabMode::ASYNC,
            )
            .ok()
            .and_then(|c| c.reply().ok())
            .map(|r| r.status);
        if grabbed == Some(GrabStatus::SUCCESS) {
            let _ = self.conn.ungrab_keyboard(CURRENT_TIME);
            let _ = self.conn.flush();
            return true;
        }
        false
    }

    /// The mapped root children, topmost first.
    fn top_windows(&self) -> Option<Vec<TopWindow>> {
        let (_, children) = self.children(self.root)?;
        let cookies: Vec<_> = children
            .iter()
            .map(|w| {
                let attrs = self.conn.get_window_attributes(*w).ok();
                let geom = self.conn.get_geometry(*w).ok();
                (*w, attrs, geom)
            })
            .collect();
        let mut tops = Vec::new();
        for (id, attrs, geom) in cookies {
            // A window destroyed meanwhile has no reply: it is not on screen.
            let (Some(Ok(attrs)), Some(Ok(geom))) =
                (attrs.map(|c| c.reply()), geom.map(|c| c.reply()))
            else {
                continue;
            };
            if attrs.map_state != MapState::VIEWABLE {
                continue;
            }
            let border = 2 * u32::from(geom.border_width);
            tops.push(TopWindow {
                id,
                bounds: Bounds {
                    x: i64::from(geom.x),
                    y: i64::from(geom.y),
                    width: u32::from(geom.width) + border,
                    height: u32::from(geom.height) + border,
                },
                border: geom.border_width,
                input_only: attrs.class == WindowClass::INPUT_ONLY,
                override_redirect: attrs.override_redirect,
            });
        }
        tops.reverse();
        Some(tops)
    }

    /// True when `top` takes pointer input at `at`: inside its input shape, which a
    /// compositor's overlay or a click-through window leaves empty.
    fn takes_input(&self, top: &TopWindow, at: OsPoint) -> Option<bool> {
        if !self.has_shape {
            return Some(true);
        }
        let rects = self
            .conn
            .shape_get_rectangles(top.id, shape::SK::INPUT)
            .ok()?
            .reply()
            .ok()?
            .rectangles;
        let x = at.x - (top.bounds.x + i64::from(top.border)) as f64;
        let y = at.y - (top.bounds.y + i64::from(top.border)) as f64;
        Some(rects.iter().any(|r| {
            x >= f64::from(r.x)
                && y >= f64::from(r.y)
                && x < f64::from(r.x) + f64::from(r.width)
                && y < f64::from(r.y) + f64::from(r.height)
        }))
    }

    /// What a pointer event at `at` lands on when no client holds the pointer: the topmost
    /// mapped root child (any kind, override-redirect and input-only included) whose input
    /// shape holds the point, as its client window and owner.
    pub fn window_at(&self, at: OsPoint) -> Hit {
        let Some(tops) = self.top_windows() else {
            return Hit::Unreadable;
        };
        for top in &tops {
            let b = top.bounds;
            let inside = at.x >= b.x as f64
                && at.y >= b.y as f64
                && at.x < b.x as f64 + f64::from(b.width)
                && at.y < b.y as f64 + f64::from(b.height);
            if !inside {
                continue;
            }
            match self.takes_input(top, at) {
                None => return Hit::Unreadable,
                Some(false) => continue,
                Some(true) => {}
            }
            let client = self.client_of(top.id);
            let owner = self.owner(client);
            let id = match &owner {
                Some(o) => self.window_id(client, o),
                None => WindowId::new(client.to_string()).ok(),
            };
            let Some(id) = id else {
                return Hit::Unreadable;
            };
            return Hit::Window(StackedWindow {
                id,
                app: owner.map(|o| o.app),
                bounds: b,
            });
        }
        Hit::Nothing
    }

    /// The client window with keyboard focus, read with `GetInputFocus`.
    fn focus_client(&self) -> Option<Window> {
        let focus = self.conn.get_input_focus().ok()?.reply().ok()?.focus;
        if focus == NONE || focus == POINTER_ROOT || focus == self.root {
            return None;
        }
        // Up to the root child holding it, stopping at a managed client.
        let mut w = focus;
        loop {
            if self.has_wm_state(w) {
                return Some(w);
            }
            let (parent, _) = self.children(w)?;
            if parent == self.root || parent == NONE {
                return Some(self.client_of(w));
            }
            w = parent;
        }
    }

    /// Where key events go now, when no client holds the keyboard. `None` when the
    /// focused window's owner is unknown.
    pub fn keyboard_focus(&self) -> Option<KeyboardFocus> {
        let client = self.focus_client()?;
        let owner = self.owner(client)?;
        Some(KeyboardFocus {
            window: self.window_id(client, &owner),
            app: owner.app,
        })
    }

    /// The owner of the topmost mapped override-redirect window that shows something: the
    /// popup most likely holding a grab. `menu` names whether that window says it is a menu
    /// (its first `_NET_WM_WINDOW_TYPE` is a dropdown, popup or torn-off menu, or a combo
    /// box list); a tooltip, notification or OSD is not. `secure` names whether input must
    /// never go to it: its class, instance or app is in `secure_names` (an entry ending in
    /// `*` is a prefix), or it covers the whole screen, as a lock screen does.
    pub fn grab_owner(&self, secure_names: &[String]) -> Option<GrabOwner> {
        let tops = self.top_windows()?;
        let popup = tops.iter().find(|t| t.override_redirect && !t.input_only)?;
        let owner = self.owner(popup.id)?;
        let types = self
            .property32(popup.id, self.atoms._NET_WM_WINDOW_TYPE)
            .unwrap_or_default();
        let a = &self.atoms;
        let menus = [
            a._NET_WM_WINDOW_TYPE_DROPDOWN_MENU,
            a._NET_WM_WINDOW_TYPE_POPUP_MENU,
            a._NET_WM_WINDOW_TYPE_MENU,
            a._NET_WM_WINDOW_TYPE_COMBO,
        ];
        let window = self.window_id(popup.id, &owner)?;
        let screen = &self.conn.setup().roots[self.screen];
        let b = popup.bounds;
        let whole = b.x <= 0
            && b.y <= 0
            && b.x + i64::from(b.width) >= i64::from(screen.width_in_pixels)
            && b.y + i64::from(b.height) >= i64::from(screen.height_in_pixels);
        let mut names = self.classes(popup.id);
        names.push(owner.app.as_str().to_owned());
        let secure = whole || names.iter().any(|n| names_match(secure_names, n));
        Some(GrabOwner {
            window,
            app: owner.app,
            menu: is_menu(&types, &menus),
            secure,
        })
    }

    /// The `WM_CLASS` instance and class names of a window.
    fn classes(&self, w: Window) -> Vec<String> {
        self.property(w, u32::from(AtomEnum::WM_CLASS))
            .map(|(_, v)| {
                v.split(|b| *b == 0)
                    .filter(|s| !s.is_empty())
                    .map(|s| String::from_utf8_lossy(s).into_owned())
                    .collect()
            })
            .unwrap_or_default()
    }

    /// The managed client windows, frontmost first: `_NET_CLIENT_LIST_STACKING`, or the
    /// mapped root children without a window manager.
    fn clients(&self) -> Vec<Window> {
        if let Some(list) = self.property32(self.root, self.atoms._NET_CLIENT_LIST_STACKING) {
            return list.into_iter().rev().collect();
        }
        self.top_windows()
            .unwrap_or_default()
            .into_iter()
            .map(|t| self.client_of(t.id))
            .collect()
    }

    /// A client's title: `_NET_WM_NAME`, else `WM_NAME`.
    fn title(&self, w: Window) -> String {
        self.property(w, self.atoms._NET_WM_NAME)
            .or_else(|| self.property(w, u32::from(AtomEnum::WM_NAME)))
            .map(|(_, v)| String::from_utf8_lossy(&v).into_owned())
            .unwrap_or_default()
    }

    fn minimized(&self, w: Window) -> bool {
        self.property32(w, self.atoms._NET_WM_STATE)
            .is_some_and(|s| s.contains(&self.atoms._NET_WM_STATE_HIDDEN))
    }

    /// A window's bounds on the root window, without its border.
    pub fn bounds(&self, w: Window) -> Option<Bounds> {
        let geom = self.conn.get_geometry(w).ok()?.reply().ok()?;
        let at = self
            .conn
            .translate_coordinates(w, self.root, 0, 0)
            .ok()?
            .reply()
            .ok()?;
        Some(Bounds {
            x: i64::from(at.dst_x),
            y: i64::from(at.dst_y),
            width: u32::from(geom.width),
            height: u32::from(geom.height),
        })
    }

    /// The windows of identified apps, frontmost first. A window whose owner is unknown is
    /// left out: nothing can be granted on it.
    pub fn windows(&self) -> Vec<WindowInfo> {
        let displays = self.displays();
        let focused = self.focus_client();
        let mut out = Vec::new();
        for client in self.clients() {
            let (Some(owner), Some(bounds)) = (self.owner(client), self.bounds(client)) else {
                continue;
            };
            let Some(id) = self.window_id(client, &owner) else {
                continue;
            };
            let display = display_of(&displays, bounds);
            let Some(display) = display else {
                continue;
            };
            out.push(WindowInfo {
                id,
                app: owner.app,
                title: self.title(client),
                bounds,
                display,
                focused: focused == Some(client),
                minimized: self.minimized(client),
            });
        }
        out
    }

    /// True when a managed window on screen has a class or instance in `names`.
    pub fn prompt_on_screen(&self, names: &[String]) -> bool {
        self.clients()
            .into_iter()
            .filter(|w| !self.minimized(*w))
            .any(|w| self.classes(w).iter().any(|c| names_match(names, c)))
    }

    /// The monitors, from RandR, each named by its name atom; the whole root window as one
    /// display without RandR 1.5.
    pub fn displays(&self) -> Vec<DisplayInfo> {
        let monitors = self
            .conn
            .randr_get_monitors(self.root, true)
            .ok()
            .and_then(|c| c.reply().ok())
            .map(|r| r.monitors)
            .unwrap_or_default();
        let mut out: Vec<DisplayInfo> = monitors
            .iter()
            .filter_map(|m| {
                Some(DisplayInfo {
                    id: DisplayId::new(m.name.to_string()).ok()?,
                    bounds: Bounds {
                        x: i64::from(m.x),
                        y: i64::from(m.y),
                        width: u32::from(m.width),
                        height: u32::from(m.height),
                    },
                    scale_factor: 1.0,
                    primary: m.primary,
                })
            })
            .collect();
        if out.is_empty() {
            let screen = &self.conn.setup().roots[self.screen];
            out.extend(DisplayId::new("0").ok().map(|id| DisplayInfo {
                id,
                bounds: Bounds {
                    x: 0,
                    y: 0,
                    width: u32::from(screen.width_in_pixels),
                    height: u32::from(screen.height_in_pixels),
                },
                scale_factor: 1.0,
                primary: true,
            }));
        }
        if !out.iter().any(|d| d.primary) {
            if let Some(first) = out.first_mut() {
                first.primary = true;
            }
        }
        out
    }

    /// The compositing manager's overlay window, when one runs and already shows it: the
    /// only window above every other that a capture does not treat as covering, as it
    /// shows the composited screen itself. `GetOverlayWindow` creates and maps the overlay
    /// when no client holds it, so it is asked only while a compositing manager owns
    /// `_NET_WM_CM_S<screen>` and a mapped root child created by the server itself, which
    /// only the overlay is, is on screen; and the answer counts only when it is that very
    /// window. Otherwise there is no exception, and every window above counts as covering.
    fn compositor_overlay(&self, tops: &[TopWindow]) -> Option<Window> {
        let mask = self.conn.setup().resource_id_mask;
        let candidate = server_window(tops.iter().map(|t| t.id), mask)?;
        use x11rb::protocol::composite::ConnectionExt as _;
        let name = format!("_NET_WM_CM_S{}", self.screen);
        let atom = self
            .conn
            .intern_atom(false, name.as_bytes())
            .ok()?
            .reply()
            .ok()?
            .atom;
        let owner = self
            .conn
            .get_selection_owner(atom)
            .ok()?
            .reply()
            .ok()?
            .owner;
        if owner == NONE {
            return None;
        }
        let overlay = self
            .conn
            .composite_get_overlay_window(self.root)
            .ok()?
            .reply()
            .ok()
            .map(|r| r.overlay_win);
        // Only this client's reference is dropped; the compositing manager keeps its own.
        let _ = self.conn.composite_release_overlay_window(self.root);
        overlay.filter(|o| *o == candidate)
    }

    /// The mapped root children above `client`'s root child that show something, as
    /// rectangles: what covers it. Input-only windows show nothing; the compositor's
    /// overlay shows the screen itself. Every other window counts, click-through or not.
    pub fn covering(&self, client: Window) -> Option<Vec<Bounds>> {
        let mut top = client;
        loop {
            let (parent, _) = self.children(top)?;
            if parent == self.root || parent == NONE {
                break;
            }
            top = parent;
        }
        let tops = self.top_windows()?;
        let below = tops.iter().position(|t| t.id == top)?;
        let overlay = self.compositor_overlay(&tops);
        Some(
            tops[..below]
                .iter()
                .filter(|t| !t.input_only && Some(t.id) != overlay)
                .map(|t| t.bounds)
                .collect(),
        )
    }
}

impl Conn {
    /// Raises `window` and gives it focus: through the window manager
    /// (`_NET_ACTIVE_WINDOW`, which also restores a minimised window) when it supports it,
    /// else directly. [`ProviderError::TargetGone`] when the window is gone or now belongs
    /// to another process.
    pub fn raise(&self, window: &WindowInfo) -> Result<(), ProviderError> {
        let xid = window_xid(&window.id).ok_or(ProviderError::TargetGone)?;
        let same = self
            .owner(xid)
            .and_then(|o| self.window_id(xid, &o))
            .is_some_and(|id| id == window.id);
        if !same {
            return Err(ProviderError::TargetGone);
        }
        let failed = |_| ProviderError::FailedAfterStart;
        let ewmh = self
            .property32(self.root, self.atoms._NET_SUPPORTED)
            .is_some_and(|s| s.contains(&self.atoms._NET_ACTIVE_WINDOW));
        if ewmh {
            // Source 2: a pager or tool acting for the person, which window managers honour.
            let event = ClientMessageEvent::new(
                32,
                xid,
                self.atoms._NET_ACTIVE_WINDOW,
                [2, CURRENT_TIME, 0, 0, 0],
            );
            let mask = EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY;
            self.conn
                .send_event(false, self.root, mask, event)
                .map_err(failed)?;
        } else {
            self.conn
                .configure_window(xid, &ConfigureWindowAux::new().stack_mode(StackMode::ABOVE))
                .map_err(failed)?;
            self.conn
                .set_input_focus(InputFocus::PARENT, xid, CURRENT_TIME)
                .map_err(failed)?;
        }
        self.conn.flush().map_err(failed)?;
        if self.sync() {
            Ok(())
        } else {
            Err(ProviderError::FailedAfterStart)
        }
    }
}

/// True when `name` is one of `names`, ignoring case; an entry ending in `*` matches every
/// name it starts.
pub fn names_match(names: &[String], name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    names.iter().any(|n| {
        let n = n.to_ascii_lowercase();
        match n.strip_suffix('*') {
            Some(prefix) => name.starts_with(prefix),
            None => name == n,
        }
    })
}

/// The display holding most of `bounds`, or the first one it touches.
fn display_of(displays: &[DisplayInfo], bounds: Bounds) -> Option<DisplayId> {
    let overlap = |d: &DisplayInfo| {
        let x0 = d.bounds.x.max(bounds.x);
        let y0 = d.bounds.y.max(bounds.y);
        let x1 = (d.bounds.x + i64::from(d.bounds.width)).min(bounds.x + i64::from(bounds.width));
        let y1 = (d.bounds.y + i64::from(d.bounds.height)).min(bounds.y + i64::from(bounds.height));
        (x1 - x0).max(0) * (y1 - y0).max(0)
    };
    displays
        .iter()
        .max_by_key(|d| overlap(d))
        .map(|d| d.id.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secure_names_match_ignoring_case_and_by_prefix() {
        let names: Vec<String> = ["pinentry*", "slock"]
            .iter()
            .map(|s| (*s).to_owned())
            .collect();
        assert!(names_match(&names, "Pinentry-gtk-2"));
        assert!(names_match(&names, "SLOCK"));
        assert!(!names_match(&names, "slocker"));
        assert!(!names_match(&names, "gedit"));
    }

    #[test]
    fn only_a_window_whose_preferred_type_is_a_menu_counts_as_a_menu() {
        let (dropdown, popup, tooltip, notification) = (10, 11, 20, 21);
        let menus = [dropdown, popup];
        assert!(is_menu(&[popup], &menus));
        assert!(is_menu(&[dropdown, tooltip], &menus));
        // A tooltip, notification or OSD is no menu, even listing one as a fallback.
        assert!(!is_menu(&[tooltip], &menus));
        assert!(!is_menu(&[notification, popup], &menus));
        assert!(!is_menu(&[], &menus));
    }

    #[test]
    fn only_a_window_the_server_created_can_be_the_compositor_overlay() {
        let mask = 0x001f_ffff;
        // Client windows carry their client's bits above the mask.
        let clients = [0x0040_0001, 0x0060_0002, 0x0220_0005];
        assert_eq!(server_window(clients, mask), None);
        // With no mapped server window, no overlay is asked for, so none gets mapped.
        assert_eq!(server_window([], mask), None);
        assert_eq!(
            server_window([0x0040_0001, 0x0000_0123, 0x0060_0002], mask),
            Some(0x0000_0123)
        );
        assert_eq!(server_window([NONE], mask), None);
    }

    #[test]
    fn an_owner_is_the_server_s_pid_unless_the_window_names_another_machine() {
        let pid = |machine: Option<&str>, res: Option<i32>, claimed: Option<i32>| {
            let res = res.map(|p| move || Some(p));
            owner_pid("box", machine, res, || claimed)
        };
        // With X-Resource, the server's pid, whatever the window claims.
        assert_eq!(pid(Some("box"), Some(40), Some(7)), Some(40));
        assert_eq!(pid(None, Some(40), Some(7)), Some(40));
        // A client forwarded with `ssh -X` names its own machine: unknown.
        assert_eq!(pid(Some("remote"), Some(40), Some(7)), None);
        // Without X-Resource, the claimed pid, only when the window names this machine.
        assert_eq!(pid(Some("box"), None, Some(7)), Some(7));
        assert_eq!(pid(None, None, Some(7)), None);
        assert_eq!(pid(Some("remote"), None, Some(7)), None);
        assert_eq!(pid(Some("box"), None, Some(0)), None);
        assert_eq!(pid(Some("box"), None, None), None);
    }
}
