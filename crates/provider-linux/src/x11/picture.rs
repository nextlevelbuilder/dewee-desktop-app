//! The picture of one window, read from that window's own backing pixmap through the
//! Composite extension. The root window is never read, so nothing lying over the window can
//! appear in the picture.
//!
//! A window that no compositing manager redirects is redirected here for the length of one
//! picture. Its new backing pixmap starts as a copy of what was on the screen where the
//! window is, so the parts of it that are not on the screen (covered, off the screen or
//! outside a shape) hold other programs' pixels: they are painted over before the
//! application is let run again, the application is asked to repaint them, and whatever it
//! has not repainted is black. Nothing that is visible on the screen is painted over.

use super::capture::ServerGrab;
use super::ping::{Answer, Ping};
use super::Conn;
use crate::identity::identify;
use crate::image::{PixelLayout, Rgb};
use dewee_desktop_control::{ProviderError, WindowBinding};
use std::collections::BTreeSet;
use std::thread::sleep;
use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::protocol::composite::{ConnectionExt as _, Redirect};
use x11rb::protocol::shape::{self, ConnectionExt as _};
use x11rb::protocol::xproto::{
    ConnectionExt as _, CreateGCAux, ImageFormat as XImageFormat, ImageOrder, MapState, Pixmap,
    Rectangle, Window, WindowClass,
};

/// The colour painted over what the application has to repaint, as (red, green, blue).
const SENTINEL: (u8, u8, u8) = (0xfe, 0x01, 0xfd);
/// How long a window that answers pings may take to answer one.
const ANSWER_WITHIN: Duration = Duration::from_secs(2);
/// How long the application is given to repaint.
const PAINT_WITHIN: Duration = Duration::from_millis(1_500);
/// How long between two reads while it repaints.
const PAINT_PAUSE: Duration = Duration::from_millis(60);
/// The most windows looked at inside one window.
const MAX_INSIDE: usize = 512;
/// The most bytes asked of the server in one `GetImage`.
const STRIP_BYTES: usize = 4 << 20;

/// A rectangle of whole pixels, `x1` and `y1` excluded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Area {
    x0: i32,
    y0: i32,
    x1: i32,
    y1: i32,
}

impl Area {
    fn new(x: i32, y: i32, width: u32, height: u32) -> Self {
        let side = |v: u32| i32::try_from(v).unwrap_or(i32::MAX);
        Self {
            x0: x,
            y0: y,
            x1: x.saturating_add(side(width)),
            y1: y.saturating_add(side(height)),
        }
    }

    fn and(self, other: Self) -> Option<Self> {
        let out = Self {
            x0: self.x0.max(other.x0),
            y0: self.y0.max(other.y0),
            x1: self.x1.min(other.x1),
            y1: self.y1.min(other.y1),
        };
        (out.x0 < out.x1 && out.y0 < out.y1).then_some(out)
    }

    fn width(self) -> u32 {
        u32::try_from(self.x1 - self.x0).unwrap_or(0)
    }

    fn height(self) -> u32 {
        u32::try_from(self.y1 - self.y0).unwrap_or(0)
    }

    fn pixels(self) -> u64 {
        u64::from(self.width()) * u64::from(self.height())
    }
}

/// What is left of `parts`, which do not overlap, once `cut` is taken out.
fn without(parts: Vec<Area>, cut: Area) -> Vec<Area> {
    let mut out = Vec::new();
    for part in parts {
        let Some(hit) = part.and(cut) else {
            out.push(part);
            continue;
        };
        let pieces = [
            Area { y1: hit.y0, ..part },
            Area { y0: hit.y1, ..part },
            Area {
                y0: hit.y0,
                y1: hit.y1,
                x1: hit.x0,
                ..part
            },
            Area {
                y0: hit.y0,
                y1: hit.y1,
                x0: hit.x1,
                ..part
            },
        ];
        out.extend(pieces.into_iter().filter(|p| p.x0 < p.x1 && p.y0 < p.y1));
    }
    out
}

/// The parts of `parts` inside any of `within`, which do not overlap either.
fn inside(parts: &[Area], within: &[Area]) -> Vec<Area> {
    parts
        .iter()
        .flat_map(|p| within.iter().filter_map(|w| p.and(*w)))
        .collect()
}

/// A window's size, border, depth and visual.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Shape {
    width: u16,
    height: u16,
    border: u16,
    depth: u8,
    visual: u32,
}

/// Raw 32-bit pixels of a window's interior, row by row.
type Raw = Vec<u8>;

/// A window redirected by this connection while this lives.
struct Redirected<'a>(&'a Conn, Window);

impl Drop for Redirected<'_> {
    fn drop(&mut self) {
        let _ = self
            .0
            .conn
            .composite_unredirect_window(self.1, Redirect::AUTOMATIC);
        let _ = self.0.conn.flush();
    }
}

/// A named backing pixmap, freed when this is dropped.
struct Backing<'a>(&'a Conn, Pixmap);

impl<'a> Backing<'a> {
    /// The backing pixmap of `window`; `None` when nothing redirects it.
    fn of(conn: &'a Conn, window: Window) -> Option<Self> {
        let pixmap = conn.conn.generate_id().ok()?;
        conn.conn
            .composite_name_window_pixmap(window, pixmap)
            .ok()?
            .check()
            .ok()?;
        Some(Self(conn, pixmap))
    }
}

impl Drop for Backing<'_> {
    fn drop(&mut self) {
        let _ = self.0.conn.free_pixmap(self.1);
        let _ = self.0.conn.flush();
    }
}

fn gone<E>(_: E) -> ProviderError {
    ProviderError::TargetGone
}

/// Waits until `window`'s application has read what was sent to it, or is one that says
/// nothing to pings. A hung application is refused: what it shows is not its own.
fn answers(window: Window) -> Result<(), ProviderError> {
    let mut ping = Ping::send(&BTreeSet::from([window]), false).ok_or(ProviderError::TargetGone)?;
    let started = Instant::now();
    loop {
        match ping.answer() {
            Answer::Read | Answer::Unknown => return Ok(()),
            Answer::Unread => return Err(ProviderError::TargetGone),
            Answer::Waiting if started.elapsed() > ANSWER_WITHIN => {
                return Err(ProviderError::TargetGone)
            }
            Answer::Waiting => sleep(Duration::from_millis(10)),
        }
    }
}

impl Conn {
    /// The binding of the client window `xid`, when it is on a screen now: its owning
    /// process, that process's start, and the window itself.
    pub fn bind_picture(&self, xid: Window) -> Result<WindowBinding, ProviderError> {
        let attributes = self
            .conn
            .get_window_attributes(xid)
            .map_err(gone)?
            .reply()
            .map_err(gone)?;
        // Unmapped (minimised, or on another workspace) and input-only windows render nothing.
        if attributes.map_state != MapState::VIEWABLE
            || attributes.class != WindowClass::INPUT_OUTPUT
            || self.minimized(xid)
        {
            return Err(ProviderError::TargetGone);
        }
        let owner = self.owner(xid).ok_or(ProviderError::TargetGone)?;
        Ok(WindowBinding {
            pid: u32::try_from(owner.pid).map_err(gone)?,
            started: owner.start,
            handle: u64::from(xid),
        })
    }

    /// The pixels of the window `binding` names, from its own backing pixmap.
    pub fn picture(&self, binding: &WindowBinding) -> Result<Rgb, ProviderError> {
        if !self.has_composite {
            return Err(ProviderError::UnsupportedEnvironment);
        }
        let client = Window::try_from(binding.handle).map_err(gone)?;
        self.still(client, binding)?;
        answers(client)?;
        let shape = self.shape_of(client)?;
        let layout = self.layout_of(shape)?;
        let mut image = match self.redirected_holder(client) {
            Some(holder) => self.read_holder(client, holder, binding, shape, layout)?,
            None => self.redirect_and_read(client, binding, shape, layout)?,
        };
        let pixel = |i: usize| &image.data[i..i + 3];
        let blank = (0..image.data.len())
            .step_by(3)
            .all(|i| pixel(i) == pixel(0));
        if blank {
            return Err(ProviderError::TargetGone);
        }
        image.data.shrink_to_fit();
        Ok(image)
    }

    /// Refuses `client` unless it is still the window `binding` names, on the screen.
    fn still(&self, client: Window, binding: &WindowBinding) -> Result<(), ProviderError> {
        if self.bind_picture(client)? == *binding {
            Ok(())
        } else {
            Err(ProviderError::TargetGone)
        }
    }

    fn shape_of(&self, window: Window) -> Result<Shape, ProviderError> {
        let geometry = self
            .conn
            .get_geometry(window)
            .map_err(gone)?
            .reply()
            .map_err(gone)?;
        let visual = self
            .conn
            .get_window_attributes(window)
            .map_err(gone)?
            .reply()
            .map_err(gone)?
            .visual;
        if geometry.width == 0 || geometry.height == 0 {
            return Err(ProviderError::TargetGone);
        }
        Ok(Shape {
            width: geometry.width,
            height: geometry.height,
            border: geometry.border_width,
            depth: geometry.depth,
            visual,
        })
    }

    /// How a window of `shape` packs its pixels; only 32-bit true colour ones are read.
    fn layout_of(&self, shape: Shape) -> Result<PixelLayout, ProviderError> {
        let setup = self.conn.setup();
        let bpp = setup
            .pixmap_formats
            .iter()
            .find(|f| f.depth == shape.depth)
            .map(|f| f.bits_per_pixel);
        let visual = setup.roots[self.screen]
            .allowed_depths
            .iter()
            .flat_map(|d| &d.visuals)
            .find(|v| v.visual_id == shape.visual);
        match (bpp, visual) {
            (Some(32), Some(v)) => Ok(PixelLayout {
                red: v.red_mask,
                green: v.green_mask,
                blue: v.blue_mask,
                little_endian: setup.image_byte_order == ImageOrder::LSB_FIRST,
            }),
            _ => Err(ProviderError::UnsupportedEnvironment),
        }
    }

    /// `window` and the windows holding it, up to the child of the root.
    fn chain(&self, window: Window) -> Result<Vec<Window>, ProviderError> {
        let mut chain = vec![window];
        let mut at = window;
        loop {
            let (parent, _) = self.children(at).ok_or(ProviderError::TargetGone)?;
            if parent == self.root || parent == x11rb::NONE {
                return Ok(chain);
            }
            chain.push(parent);
            at = parent;
        }
    }

    /// The window of `client`'s chain that a compositing manager (or anyone else) already
    /// redirects, whose backing pixmap therefore holds what `client` shows.
    fn redirected_holder(&self, client: Window) -> Option<Window> {
        self.chain(client)
            .ok()?
            .into_iter()
            .find(|w| Backing::of(self, *w).is_some())
    }

    /// Where `window`'s interior starts, from where `of`'s does.
    fn offset(&self, window: Window, of: Window) -> Result<(i32, i32), ProviderError> {
        let at = self
            .conn
            .translate_coordinates(window, of, 0, 0)
            .map_err(gone)?
            .reply()
            .map_err(gone)?;
        Ok((i32::from(at.dst_x), i32::from(at.dst_y)))
    }

    /// `window`'s outline with its border, from where `client`'s interior starts, when it
    /// shows anything.
    fn outline(&self, window: Window, client: Window) -> Option<Area> {
        let attributes = self.conn.get_window_attributes(window).ok()?.reply().ok()?;
        if attributes.map_state != MapState::VIEWABLE
            || attributes.class != WindowClass::INPUT_OUTPUT
        {
            return None;
        }
        let geometry = self.conn.get_geometry(window).ok()?.reply().ok()?;
        let (x, y) = self.offset(window, client).ok()?;
        let border = i32::from(geometry.border_width);
        let side = |v: u16| u32::from(v) + 2 * u32::from(geometry.border_width);
        Some(Area::new(
            x - border,
            y - border,
            side(geometry.width),
            side(geometry.height),
        ))
    }

    /// The bounding shape of `window`, from where `client`'s interior starts; everything
    /// when the server has no Shape extension.
    fn bounding(&self, window: Window, client: Window) -> Result<Vec<Area>, ProviderError> {
        if !self.has_shape {
            return Ok(vec![Area {
                x0: i32::MIN,
                y0: i32::MIN,
                x1: i32::MAX,
                y1: i32::MAX,
            }]);
        }
        let rectangles = self
            .conn
            .shape_get_rectangles(window, shape::SK::BOUNDING)
            .map_err(gone)?
            .reply()
            .map_err(gone)?
            .rectangles;
        let (x, y) = self.offset(window, client)?;
        Ok(rectangles
            .iter()
            .map(|r| {
                Area::new(
                    x + i32::from(r.x),
                    y + i32::from(r.y),
                    u32::from(r.width),
                    u32::from(r.height),
                )
            })
            .collect())
    }

    /// The parts of `client` that are on the screen now: inside the screen, every window
    /// holding it and their shapes, and under no other window.
    fn visible(&self, client: Window, full: Area) -> Result<Vec<Area>, ProviderError> {
        let screen = &self.conn.setup().roots[self.screen];
        let (x, y) = self.offset(self.root, client)?;
        let screen = Area::new(
            x,
            y,
            u32::from(screen.width_in_pixels),
            u32::from(screen.height_in_pixels),
        );
        let mut parts = inside(&[full], &[screen]);
        let chain = self.chain(client)?;
        for (depth, window) in chain.iter().copied().enumerate() {
            parts = inside(&parts, &self.bounding(window, client)?);
            if depth > 0 {
                let shape = self.shape_of(window)?;
                let (x, y) = self.offset(window, client)?;
                let interior = Area::new(x, y, shape.width.into(), shape.height.into());
                parts = inside(&parts, &[interior]);
            }
            let parent = chain.get(depth + 1).copied().unwrap_or(self.root);
            let (_, siblings) = self.children(parent).ok_or(ProviderError::TargetGone)?;
            let at = siblings
                .iter()
                .position(|w| *w == window)
                .ok_or(ProviderError::TargetGone)?;
            // `QueryTree` lists the lowest first: those after it lie over it.
            for above in &siblings[at + 1..] {
                if let Some(area) = self.outline(*above, client) {
                    parts = without(parts, area);
                }
            }
        }
        Ok(parts)
    }

    /// True when `window`, inside a window of the process `owner`, is that application's
    /// own: the same process, one it started, or the same application.
    fn belongs(&self, window: Window, owner: i32) -> bool {
        let Some(boot) = self.boot.as_deref() else {
            return false;
        };
        let Some(pid) = self.window_pid(window) else {
            return false;
        };
        if pid == owner {
            return true;
        }
        let app = identify(owner, boot).map(|p| p.app);
        let Some(process) = identify(pid, boot) else {
            return false;
        };
        if app.as_ref() == Some(&process.app) {
            return true;
        }
        let mut parent = process.parent;
        for _ in 0..32 {
            if parent == owner {
                return true;
            }
            if parent <= 1 {
                break;
            }
            let Some(above) = identify(parent, boot) else {
                break;
            };
            parent = above.parent;
        }
        false
    }

    /// Every viewable window below `window`.
    fn below(&self, window: Window) -> Result<Vec<Window>, ProviderError> {
        let mut found = Vec::new();
        let mut left = vec![window];
        while let Some(next) = left.pop() {
            let (_, children) = self.children(next).ok_or(ProviderError::TargetGone)?;
            for child in children {
                found.push(child);
                left.push(child);
                if found.len() > MAX_INSIDE {
                    return Err(ProviderError::TargetGone);
                }
            }
        }
        Ok(found)
    }

    /// The outlines, inside `client`'s backing pixmap or that of `holder`, of windows other
    /// applications drew there: those inside `client`, and those laid over it below
    /// `holder`.
    fn foreign(
        &self,
        client: Window,
        holder: Window,
        owner: u32,
    ) -> Result<Vec<Area>, ProviderError> {
        let owner = i32::try_from(owner).map_err(gone)?;
        let mut windows = self.below(client)?;
        let chain = self.chain(client)?;
        for pair in chain.windows(2) {
            if pair[0] == holder {
                break;
            }
            let (_, siblings) = self.children(pair[1]).ok_or(ProviderError::TargetGone)?;
            let at = siblings
                .iter()
                .position(|w| *w == pair[0])
                .ok_or(ProviderError::TargetGone)?;
            for above in &siblings[at + 1..] {
                windows.push(*above);
                windows.extend(self.below(*above)?);
            }
        }
        Ok(windows
            .into_iter()
            .filter_map(|w| Some((w, self.outline(w, client)?)))
            .filter(|(w, _)| !self.belongs(*w, owner))
            .map(|(_, area)| area)
            .collect())
    }

    /// The raw pixels of the `full` interior starting at `at` in `pixmap`.
    fn read_raw(&self, pixmap: Pixmap, at: (i32, i32), full: Area) -> Result<Raw, ProviderError> {
        let (width, height) = (full.width(), full.height());
        let w = u16::try_from(width).map_err(gone)?;
        let x = i16::try_from(at.0).map_err(gone)?;
        let row = width as usize * 4;
        let rows_per = u32::try_from((STRIP_BYTES / row.max(1)).max(1)).unwrap_or(1);
        let mut raw = Vec::with_capacity(row * height as usize);
        let mut top = 0;
        while top < height {
            let rows = rows_per.min(height - top);
            let y = i16::try_from(i64::from(at.1) + i64::from(top)).map_err(gone)?;
            let h = u16::try_from(rows).map_err(gone)?;
            let reply = self
                .conn
                .get_image(XImageFormat::Z_PIXMAP, pixmap, x, y, w, h, !0)
                .map_err(gone)?
                .reply()
                .map_err(gone)?;
            if reply.data.len() != row * rows as usize {
                return Err(ProviderError::TargetGone);
            }
            raw.extend_from_slice(&reply.data);
            top += rows;
        }
        Ok(raw)
    }

    /// The picture from the backing pixmap of `holder`, which something else keeps: what a
    /// compositing manager shows as this window.
    fn read_holder(
        &self,
        client: Window,
        holder: Window,
        binding: &WindowBinding,
        shape: Shape,
        layout: PixelLayout,
    ) -> Result<Rgb, ProviderError> {
        let full = Area::new(0, 0, shape.width.into(), shape.height.into());
        let (raw, hidden) = {
            let _grab = ServerGrab::new(self)?;
            self.still(client, binding)?;
            if self.shape_of(client)? != shape {
                return Err(ProviderError::TargetGone);
            }
            let backing = Backing::of(self, holder).ok_or(ProviderError::TargetGone)?;
            let border = i32::from(self.shape_of(holder)?.border);
            let (x, y) = self.offset(client, holder)?;
            let raw = self.read_raw(backing.1, (x + border, y + border), full)?;
            let mut shaped = vec![full];
            for window in self.chain(client)? {
                shaped = inside(&shaped, &self.bounding(window, client)?);
                if window == holder {
                    break;
                }
            }
            let mut hidden = shaped.into_iter().fold(vec![full], without);
            hidden.extend(self.foreign(client, holder, binding.pid)?);
            (raw, hidden)
        };
        unpack(&raw, full, layout, &hidden)
    }

    /// Redirects `client` for one picture, has the application repaint what was not on the
    /// screen, and reads its backing pixmap.
    fn redirect_and_read(
        &self,
        client: Window,
        binding: &WindowBinding,
        shape: Shape,
        layout: PixelLayout,
    ) -> Result<Rgb, ProviderError> {
        let full = Area::new(0, 0, shape.width.into(), shape.height.into());
        let border = i32::from(shape.border);
        let sentinel = pack(SENTINEL, layout);
        let (backing, _redirected, covered) = {
            let _grab = ServerGrab::new(self)?;
            self.still(client, binding)?;
            if self.shape_of(client)? != shape {
                return Err(ProviderError::TargetGone);
            }
            let visible = self.visible(client, full)?;
            let covered = visible.into_iter().fold(vec![full], without);
            self.conn
                .composite_redirect_window(client, Redirect::AUTOMATIC)
                .map_err(gone)?
                .check()
                .map_err(gone)?;
            let redirected = Redirected(self, client);
            let backing = Backing::of(self, client).ok_or(ProviderError::TargetGone)?;
            self.paint(backing.1, &covered, border, sentinel)?;
            self.expose(client, &covered)?;
            (backing, redirected, covered)
        };
        self.conn.flush().map_err(gone)?;
        if !self.sync() {
            return Err(ProviderError::TargetGone);
        }
        answers(client)?;
        let started = Instant::now();
        let mut last: Option<Raw> = None;
        let (raw, left, foreign) = loop {
            let (raw, foreign) = {
                let _grab = ServerGrab::new(self)?;
                self.still(client, binding)?;
                if self.shape_of(client)? != shape {
                    return Err(ProviderError::TargetGone);
                }
                let raw = self.read_raw(backing.1, (border, border), full)?;
                (raw, self.foreign(client, client, binding.pid)?)
            };
            let left = unpainted(&raw, full, &covered, sentinel, layout);
            let settled = left == 0 && last.as_ref() == Some(&raw);
            if settled || started.elapsed() > PAINT_WITHIN {
                break (raw, left, foreign);
            }
            last = Some(raw);
            sleep(PAINT_PAUSE);
        };
        // An application that did not repaint what it was asked to shows nothing of its own
        // there: the window cannot be rendered.
        if left * 10 > covered.iter().map(|a| a.pixels()).sum::<u64>() {
            return Err(ProviderError::TargetGone);
        }
        let mut hidden = foreign;
        hidden.extend(
            self.bounding(client, client)?
                .into_iter()
                .fold(vec![full], without),
        );
        let raw = blacked(raw, full, &covered, sentinel, layout);
        unpack(&raw, full, layout, &hidden)
    }

    /// Fills `parts` of a redirected window's pixmap with `pixel`.
    fn paint(
        &self,
        pixmap: Pixmap,
        parts: &[Area],
        border: i32,
        pixel: u32,
    ) -> Result<(), ProviderError> {
        if parts.is_empty() {
            return Ok(());
        }
        // A part left unpainted would keep another program's pixels, so a part the server
        // cannot be told to paint refuses the picture.
        let rectangles = parts
            .iter()
            .map(|p| {
                Some(Rectangle {
                    x: i16::try_from(p.x0 + border).ok()?,
                    y: i16::try_from(p.y0 + border).ok()?,
                    width: u16::try_from(p.width()).ok()?,
                    height: u16::try_from(p.height()).ok()?,
                })
            })
            .collect::<Option<Vec<Rectangle>>>()
            .ok_or(ProviderError::TargetGone)?;
        let gc = self.conn.generate_id().map_err(gone)?;
        self.conn
            .create_gc(gc, pixmap, &CreateGCAux::new().foreground(pixel))
            .map_err(gone)?
            .check()
            .map_err(gone)?;
        let filled = self
            .conn
            .poly_fill_rectangle(pixmap, gc, &rectangles)
            .map_err(gone)
            .and_then(|c| c.check().map_err(gone));
        let _ = self.conn.free_gc(gc);
        filled
    }

    /// Asks `client` and the windows inside it to repaint `parts`.
    fn expose(&self, client: Window, parts: &[Area]) -> Result<(), ProviderError> {
        let mut windows = vec![client];
        windows.extend(self.below(client)?);
        for window in windows {
            let Some(outline) = self.outline(window, client) else {
                continue;
            };
            let (x, y) = self.offset(window, client)?;
            for part in parts.iter().filter_map(|p| p.and(outline)) {
                let (Ok(px), Ok(py), Ok(w), Ok(h)) = (
                    i16::try_from(part.x0 - x),
                    i16::try_from(part.y0 - y),
                    u16::try_from(part.width()),
                    u16::try_from(part.height()),
                ) else {
                    return Err(ProviderError::TargetGone);
                };
                self.conn
                    .clear_area(true, window, px, py, w, h)
                    .map_err(gone)?;
            }
        }
        Ok(())
    }
}

/// The pixel holding `(red, green, blue)` under `layout`, for 8 bits or more a channel.
fn pack((red, green, blue): (u8, u8, u8), layout: PixelLayout) -> u32 {
    let put = |v: u8, mask: u32| {
        if mask == 0 {
            return 0;
        }
        let max = u64::from(mask >> mask.trailing_zeros());
        let scaled = (u64::from(v) * max + 127) / 255;
        u32::try_from(scaled).unwrap_or(0) << mask.trailing_zeros()
    };
    put(red, layout.red) | put(green, layout.green) | put(blue, layout.blue)
}

/// The offsets in `raw`, the pixels of `full`, of the pixels of `part`.
fn offsets(full: Area, part: Area) -> impl Iterator<Item = usize> {
    let width = full.width() as usize;
    (part.y0..part.y1)
        .flat_map(move |y| (part.x0..part.x1).map(move |x| (y as usize * width + x as usize) * 4))
}

fn pixel_at(raw: &[u8], at: usize, layout: PixelLayout) -> u32 {
    let bytes = [raw[at], raw[at + 1], raw[at + 2], raw[at + 3]];
    let pixel = if layout.little_endian {
        u32::from_le_bytes(bytes)
    } else {
        u32::from_be_bytes(bytes)
    };
    pixel & (layout.red | layout.green | layout.blue)
}

/// How many pixels of `parts` still hold `sentinel`.
fn unpainted(raw: &[u8], full: Area, parts: &[Area], sentinel: u32, layout: PixelLayout) -> u64 {
    parts
        .iter()
        .flat_map(|p| offsets(full, *p))
        .filter(|at| pixel_at(raw, *at, layout) == sentinel)
        .count() as u64
}

/// `raw` with every pixel of `parts` that still holds `sentinel` black.
fn blacked(mut raw: Raw, full: Area, parts: &[Area], sentinel: u32, layout: PixelLayout) -> Raw {
    for at in parts.iter().flat_map(|p| offsets(full, *p)) {
        if pixel_at(&raw, at, layout) == sentinel {
            raw[at..at + 4].fill(0);
        }
    }
    raw
}

/// The image of `raw`, the pixels of `full`, with `hidden` black.
fn unpack(
    raw: &[u8],
    full: Area,
    layout: PixelLayout,
    hidden: &[Area],
) -> Result<Rgb, ProviderError> {
    let (width, height) = (full.width(), full.height());
    let mut image = Rgb::black(width, height);
    image
        .put_packed(0, height, width as usize * 4, raw, layout)
        .ok_or(ProviderError::TargetGone)?;
    for area in hidden.iter().filter_map(|a| a.and(full)) {
        image.blank(area.x0.into(), area.y0.into(), area.width(), area.height());
    }
    Ok(image)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LAYOUT: PixelLayout = PixelLayout {
        red: 0x00ff_0000,
        green: 0x0000_ff00,
        blue: 0x0000_00ff,
        little_endian: true,
    };

    #[test]
    fn what_is_cut_out_of_a_window_is_exactly_what_is_left_out() {
        let full = Area::new(0, 0, 10, 10);
        let cut = Area::new(3, 2, 4, 20);
        let left = without(vec![full], cut);
        assert_eq!(left.iter().map(|a| a.pixels()).sum::<u64>(), 100 - 4 * 8);
        for (i, a) in left.iter().enumerate() {
            assert!(a.and(cut).is_none(), "{a:?}");
            assert!(left.iter().skip(i + 1).all(|b| a.and(*b).is_none()));
        }
        assert_eq!(without(vec![full], Area::new(20, 0, 1, 1)), [full]);
        assert!(without(vec![full], Area::new(-1, -1, 12, 12)).is_empty());
    }

    #[test]
    fn what_was_not_repainted_is_counted_and_made_black() {
        let full = Area::new(0, 0, 4, 1);
        let sentinel = pack(SENTINEL, LAYOUT);
        assert_eq!(sentinel, 0x00fe_01fd);
        // Two pixels still hold the sentinel, one of them with the alpha byte set.
        let raw: Raw = [sentinel, 0x0011_2233, sentinel | 0xff00_0000, sentinel]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect();
        let covered = [Area::new(0, 0, 3, 1)];
        assert_eq!(unpainted(&raw, full, &covered, sentinel, LAYOUT), 2);
        let image = unpack(
            &blacked(raw, full, &covered, sentinel, LAYOUT),
            full,
            LAYOUT,
            &[Area::new(1, 0, 1, 1)],
        )
        .unwrap();
        // The pixel outside what was painted keeps the application's own colour.
        assert_eq!(image.data, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0xfe, 0x01, 0xfd]);
    }
}
