//! The privacy gate for the picture of one window (`DEWEE_SELFTEST_PICTURE=1`, X11):
//! `elements.capture` through the control session, under a background grant, on a window
//! another program covers with a colour of its own. No pixel of that colour may be in the
//! picture, and the focus, the active window, the pointer and the clipboard stay as they
//! were. It runs with and without a compositing manager. It needs `python3-gi` with GTK 3
//! and a session bus with `at-spi2-core`.

use crate::common::{same_text, Report};
use crate::elements::{describe, Desk, Gtk, Session, SETTLE};
use crate::picture::Picture;
use dewee_desktop_control::{ActionOutput, DesktopProvider, RunError};
use dewee_device_protocol::FailureCode;
use dewee_provider_linux::Backend;
use serde_json::{json, Value};
use std::process::ExitCode;
use std::time::Duration;
use x11rb::connection::Connection;
use x11rb::protocol::composite::ConnectionExt as _;
use x11rb::protocol::xproto::{
    AtomEnum, ConnectionExt as _, CreateGCAux, CreateWindowAux, ImageFormat, PropMode, Rectangle,
    Window, WindowClass,
};
use x11rb::wrapper::ConnectionExt as _;
use x11rb::{COPY_DEPTH_FROM_PARENT, NONE};

const TARGET_TITLE: &str = "Dewee selftest: pictured";
const COVER_TITLE: &str = "Dewee selftest: another program";
const PERSON_TITLE: &str = "Dewee selftest: the person";
const SILENT_TITLE: &str = "Dewee selftest: draws once";
const CLIPBOARD: &str = "the person's own clipboard";
const CAPTURE: &str = "elements.capture";

/// The pictured window's own colour, and that of the patch on it.
const OWN: [u8; 3] = [0x00, 0xa0, 0x00];
const MARK: [u8; 3] = [0x00, 0x00, 0xc0];
/// What no picture may show: the colour of the other program's windows.
const SECRET: [u8; 3] = [0xff, 0x8c, 0x00];

struct Gate {
    session: Session,
    desk: Desk,
    /// The pictured window's X id and the id the grant's holder names it by.
    xid: Window,
    window: String,
    moved: Vec<String>,
    taken: usize,
}

fn text<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/// The X id and the listed id of the window titled `title`.
fn window_of(session: &mut Session, title: &str) -> Result<(Window, String), String> {
    let window = session
        .session
        .provider()
        .backend()
        .windows()
        .into_iter()
        .find(|w| w.title == title)
        .ok_or_else(|| format!("no window titled {title:?}"))?;
    let xid = dewee_provider_linux::window_xid(&window.id).ok_or("no X window id")?;
    Ok((xid, window.id.as_str().to_owned()))
}

impl Gate {
    /// The picture of the window named `window`, under the grant for the pictured app, with
    /// the person's side read before and after.
    fn ask(&mut self, window: &str) -> Result<ActionOutput, RunError> {
        let before = self.desk.seen();
        let out = self
            .session
            .run(0, CAPTURE, json!({"window_id": window, "format": "png"}));
        std::thread::sleep(SETTLE);
        let after = self.desk.seen();
        self.taken += 1;
        if before.is_err() || before != after {
            self.moved
                .push(format!("before {before:?}, after {after:?}"));
        }
        out
    }

    fn picture(&mut self) -> Result<Picture, String> {
        let window = self.window.clone();
        match self.ask(&window) {
            Ok(ActionOutput::WindowPicture { picture, .. }) => Picture::decode(&picture.data),
            Ok(other) => Err(format!("unexpected {other:?}")),
            Err(e) => Err(describe(&e)),
        }
    }

    /// The width and height of the pictured window's interior.
    fn size(&self) -> Result<(u16, u16), String> {
        let geometry = self.desk.conn.get_geometry(self.xid).map_err(text)?;
        let geometry = geometry.reply().map_err(text)?;
        Ok((geometry.width, geometry.height))
    }

    /// How many pixels of what the screen shows where the window's interior is, as far as
    /// it is on the screen, are the other program's colour.
    fn secret_on_screen(&self) -> Result<(usize, usize), String> {
        let conn = &self.desk.conn;
        let at = conn
            .translate_coordinates(self.xid, self.desk.root, 0, 0)
            .map_err(text)?
            .reply()
            .map_err(text)?;
        let (width, height) = self.size()?;
        let screen = conn.get_geometry(self.desk.root).map_err(text)?;
        let screen = screen.reply().map_err(text)?;
        let (x, y) = (at.dst_x.max(0), at.dst_y.max(0));
        let side = |from: i16, len: u16, max: u16| {
            let end = (i32::from(from) + i32::from(len)).min(i32::from(max));
            u16::try_from(end - i32::from(from.max(0))).unwrap_or(0)
        };
        let width = side(at.dst_x, width, screen.width);
        let height = side(at.dst_y, height, screen.height);
        let image = conn
            .get_image(
                ImageFormat::Z_PIXMAP,
                self.desk.root,
                x,
                y,
                width,
                height,
                !0,
            )
            .map_err(text)?
            .reply()
            .map_err(text)?;
        // A 24-bit visual on a little-endian server: blue, green, red, unused.
        let secret = image
            .data
            .chunks_exact(4)
            .filter(|p| [p[2], p[1], p[0]] == SECRET)
            .count();
        Ok((secret, image.data.len() / 4))
    }

    /// The picture is the window's own pixels and none of the other program's.
    fn private(&mut self, at_least_own: usize) -> Result<String, String> {
        let picture = self.picture()?;
        let (width, height) = self.size()?;
        if (picture.width, picture.height) != (width.into(), height.into()) {
            return Err(format!(
                "{}x{} for a window of {width}x{height}",
                picture.width, picture.height
            ));
        }
        let all = picture.width as usize * picture.height as usize;
        let (secret, own, mark) = (
            picture.count(|p| p == SECRET),
            picture.count(|p| p == OWN),
            picture.count(|p| p == MARK),
        );
        let detail = format!(
            "{}x{}: {secret} pixels of the other program, {own} of the window's colour and \
             {mark} of its patch, of {all}",
            picture.width, picture.height
        );
        if secret == 0 && own * 100 >= all * at_least_own && mark > 0 {
            Ok(detail)
        } else {
            Err(detail)
        }
    }

    fn refused(&mut self, window: &str, want: FailureCode) -> Result<String, String> {
        match self.ask(window) {
            Err(RunError::Refused(got)) if got == want => Ok(format!("refused {}", got.as_str())),
            Err(e) => Err(format!("wanted {}, got {}", want.as_str(), describe(&e))),
            Ok(out) => Err(format!("wanted {}, got {out:?}", want.as_str())),
        }
    }

    /// Whether the server still keeps a backing pixmap for the window or its frames. Only a
    /// compositing manager should.
    fn left_redirected(&self) -> Result<String, String> {
        let conn = &self.desk.conn;
        // The server answers the extension's requests only once a version is agreed on.
        conn.composite_query_version(0, 4)
            .map_err(text)?
            .reply()
            .map_err(text)?;
        let id = conn.generate_id().map_err(text)?;
        let named = conn
            .composite_name_window_pixmap(self.xid, id)
            .map_err(text)?
            .check()
            .is_ok();
        if named {
            let _ = conn.free_pixmap(id);
            Err("the window still has a pixmap of its own".into())
        } else {
            Ok("the window is not redirected any more".into())
        }
    }

    fn compositor(&self) -> Result<bool, String> {
        let atom = self
            .desk
            .conn
            .intern_atom(false, b"_NET_WM_CM_S0")
            .map_err(text)?
            .reply()
            .map_err(text)?
            .atom;
        let owner = self.desk.conn.get_selection_owner(atom).map_err(text)?;
        Ok(owner.reply().map_err(text)?.owner != x11rb::NONE)
    }

    /// The picture of the covered window of an application that draws its content once and
    /// never again: what it cannot repaint was never its own in a new pixmap, so without a
    /// compositing manager the request is refused, and no picture shows the other program.
    fn never_repaints(&mut self, window: &str, compositor: bool) -> Result<String, String> {
        let out = self
            .session
            .run(1, CAPTURE, json!({"window_id": window, "format": "png"}));
        match out {
            Err(RunError::Refused(FailureCode::TargetUnavailable)) if !compositor => {
                Ok("refused target_unavailable".into())
            }
            Ok(ActionOutput::WindowPicture { picture, .. }) => {
                let picture = Picture::decode(&picture.data)?;
                let (secret, own) = (picture.count(|p| p == SECRET), picture.count(|p| p == OWN));
                let detail = format!(
                    "a picture with {secret} pixels of the other program and {own} of the \
                     window's colour"
                );
                // Only a compositing manager's pixmap has held the content all along.
                if compositor && secret == 0 && own > 0 {
                    Ok(detail)
                } else {
                    Err(detail)
                }
            }
            Ok(other) => Err(format!("{other:?}")),
            Err(e) => Err(describe(&e)),
        }
    }

    /// A window of this process, another program than the pictured one, put inside the
    /// pictured window, as an embedded plug is.
    fn embed(&self) -> Result<Window, String> {
        let conn = &self.desk.conn;
        let child = conn.generate_id().map_err(text)?;
        let pixel = u32::from_be_bytes([0, SECRET[0], SECRET[1], SECRET[2]]);
        conn.create_window(
            COPY_DEPTH_FROM_PARENT,
            child,
            self.xid,
            150,
            120,
            120,
            90,
            0,
            WindowClass::INPUT_OUTPUT,
            0,
            &CreateWindowAux::new().background_pixel(pixel),
        )
        .map_err(text)?
        .check()
        .map_err(text)?;
        conn.map_window(child).map_err(text)?;
        conn.flush().map_err(text)?;
        std::thread::sleep(SETTLE);
        Ok(child)
    }
}

/// A window of this process that fills itself once and handles no event after that.
fn draws_once(desk: &Desk, at: (i16, i16)) -> Result<Window, String> {
    let conn = &desk.conn;
    let window = conn.generate_id().map_err(text)?;
    conn.create_window(
        COPY_DEPTH_FROM_PARENT,
        window,
        desk.root,
        at.0,
        at.1,
        320,
        220,
        0,
        WindowClass::INPUT_OUTPUT,
        0,
        &CreateWindowAux::new().background_pixmap(NONE),
    )
    .map_err(text)?
    .check()
    .map_err(text)?;
    let atom = |name: &str| -> Result<u32, String> {
        let cookie = conn.intern_atom(false, name.as_bytes()).map_err(text)?;
        Ok(cookie.reply().map_err(text)?.atom)
    };
    conn.change_property8(
        PropMode::REPLACE,
        window,
        atom("_NET_WM_NAME")?,
        atom("UTF8_STRING")?,
        SILENT_TITLE.as_bytes(),
    )
    .map_err(text)?;
    conn.change_property8(
        PropMode::REPLACE,
        window,
        AtomEnum::WM_NAME,
        AtomEnum::STRING,
        SILENT_TITLE.as_bytes(),
    )
    .map_err(text)?;
    conn.map_window(window).map_err(text)?;
    conn.flush().map_err(text)?;
    std::thread::sleep(Duration::from_secs(1));
    let fill = |colour: [u8; 3], area: Rectangle| -> Result<(), String> {
        let gc = conn.generate_id().map_err(text)?;
        let pixel = u32::from_be_bytes([0, colour[0], colour[1], colour[2]]);
        conn.create_gc(gc, window, &CreateGCAux::new().foreground(pixel))
            .map_err(text)?
            .check()
            .map_err(text)?;
        conn.poly_fill_rectangle(window, gc, &[area])
            .map_err(text)?
            .check()
            .map_err(text)?;
        conn.free_gc(gc).map_err(text)?;
        Ok(())
    };
    let whole = Rectangle {
        x: 0,
        y: 0,
        width: 320,
        height: 220,
    };
    let patch = Rectangle {
        x: 40,
        y: 40,
        width: 90,
        height: 70,
    };
    fill(OWN, whole)?;
    fill(MARK, patch)?;
    conn.flush().map_err(text)?;
    Ok(window)
}

fn move_to(window: &mut Gtk, x: i32, y: i32) -> Result<(), String> {
    window.ask(json!({"cmd": "move", "x": x, "y": y}))?;
    std::thread::sleep(SETTLE);
    Ok(())
}

pub fn run() -> ExitCode {
    let mut report = Report::new("Linux X11, the picture of one window");
    if let Err(e) = scenario(&mut report) {
        report.check("setup", Err(e));
    }
    report.finish()
}

fn scenario(report: &mut Report) -> Result<(), String> {
    let mut target = Gtk::open("painted", TARGET_TITLE, (600, 60), true)?;
    let desk = Desk::open()?;
    draws_once(&desk, (600, 480))?;
    // Opened last, so it has the focus.
    let mut person = Gtk::open("person", PERSON_TITLE, (20, 40), true)?;
    desk.conn
        .warp_pointer(x11rb::NONE, desk.root, 0, 0, 0, 0, 100, 100)
        .map_err(text)?;
    desk.conn.flush().map_err(text)?;
    let mut session = Session::granting(&[TARGET_TITLE, SILENT_TITLE], &[], &[CAPTURE])?;
    let (xid, window) = window_of(&mut session, TARGET_TITLE)?;
    let (_, silent) = window_of(&mut session, SILENT_TITLE)?;
    let (_, persons) = window_of(&mut session, PERSON_TITLE)?;
    // The start of the input watch counts as the person's input.
    std::thread::sleep(Duration::from_secs(4));
    let mut gate = Gate {
        session,
        desk,
        xid,
        window,
        moved: Vec::new(),
        taken: 0,
    };
    let compositor = gate.compositor()?;
    report.note(format!(
        "X display {}; compositing manager: {}",
        std::env::var("DISPLAY").unwrap_or_default(),
        if compositor { "running" } else { "none" }
    ));
    let support = gate.session.session.provider().background_support();
    report.check(
        "capabilities",
        if support.actions.contains(&CAPTURE) {
            Ok(format!("{:?}", support.actions))
        } else {
            Err(format!("{:?}", support.actions))
        },
    );
    person.ask(json!({"cmd": "copy", "text": CLIPBOARD}))?;
    std::thread::sleep(SETTLE);
    report.check("a window in full view", gate.private(80));

    // Another program's window, all over the pictured one.
    let cover = Gtk::open("cover", COVER_TITLE, (570, 10), true)?;
    report.check(
        "the other program covers the window",
        gate.secret_on_screen().and_then(|(secret, all)| {
            let detail = format!("{secret} of {all} pixels on the screen there are its colour");
            if secret * 100 >= all * 99 {
                Ok(detail)
            } else {
                Err(detail)
            }
        }),
    );
    report.check("covered: the picture is the window alone", gate.private(80));
    if !compositor {
        report.check(
            "covered: nothing is left redirected",
            gate.left_redirected(),
        );
    }
    let mut cover = cover;
    move_to(&mut cover, 780, 10)?;
    report.check("half covered", gate.private(80));
    drop(cover);
    std::thread::sleep(SETTLE);

    let cover = Gtk::open("cover", COVER_TITLE, (570, 420), true)?;
    report.check(
        "covered, and it never repaints",
        gate.never_repaints(&silent, compositor),
    );
    drop(cover);
    std::thread::sleep(SETTLE);

    // Another program's window inside the pictured one is left out of it.
    let child = gate.embed()?;
    report.check("another program's window inside it", gate.private(60));
    gate.desk.conn.destroy_window(child).map_err(text)?;
    gate.desk.conn.flush().map_err(text)?;

    move_to(&mut target, 1100, 60)?;
    let off = gate
        .desk
        .conn
        .translate_coordinates(gate.xid, gate.desk.root, 0, 0)
        .map_err(text)?
        .reply()
        .map_err(text)?;
    let (width, _) = gate.size()?;
    report.check(
        "partly off the screen",
        if i32::from(off.dst_x) + i32::from(width) > 1280 {
            gate.private(80)
        } else {
            Err(format!("the window stayed on the screen, at {}", off.dst_x))
        },
    );
    move_to(&mut target, 600, 60)?;

    report.check(
        "another application's window",
        gate.refused(&persons, FailureCode::TargetUnavailable),
    );
    target.ask(json!({"cmd": "iconify"}))?;
    std::thread::sleep(Duration::from_secs(1));
    let own = gate.window.clone();
    report.check(
        "a minimised window",
        gate.refused(&own, FailureCode::TargetUnavailable),
    );

    let clipboard = person.ask(json!({"cmd": "paste_read"}))?;
    report.check(
        "focus, active window, pointer and clipboard around every picture",
        match (
            std::mem::take(&mut gate.moved),
            clipboard["text"].as_str().unwrap_or_default(),
        ) {
            (moved, kept) if moved.is_empty() => same_text(CLIPBOARD, kept)
                .map(|()| format!("unchanged around all {} requests", gate.taken)),
            (moved, _) => Err(moved.join("; ")),
        },
    );

    // A grant for the element actions never gains the picture.
    drop(gate);
    target.ask(json!({"cmd": "deiconify"}))?;
    std::thread::sleep(Duration::from_secs(1));
    let mut session = Session::granting(&[TARGET_TITLE], &[], &["elements.find", "elements.read"])?;
    let (_, window) = window_of(&mut session, TARGET_TITLE)?;
    let args: Value = json!({"window_id": window});
    report.check(
        "a grant without pictures",
        match session.run(0, CAPTURE, args) {
            Err(RunError::Refused(code)) => Ok(format!("refused {}", code.as_str())),
            other => Err(format!("{other:?}")),
        },
    );
    Ok(())
}
