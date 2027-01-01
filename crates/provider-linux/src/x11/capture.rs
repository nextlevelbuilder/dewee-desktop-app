//! Captures with `GetImage` on the root window. A window capture shows only that window:
//! whatever covers it is painted black, so no other app's pixels are shown. A picture of one
//! window under a background grant is read from the window's own pixmap instead
//! (`picture`).

use super::Conn;
use crate::backend::{CaptureRequest, CaptureSource};
use crate::image::{PixelLayout, Rgb};
use dewee_desktop_control::{Bounds, ProviderError};
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{ConnectionExt as _, ImageFormat as XImageFormat, ImageOrder};

/// The most bytes asked of the server in one `GetImage`.
const STRIP_BYTES: usize = 4 << 20;

impl Conn {
    /// How the root window's pixels are packed: 32 bits each, with its visual's masks.
    fn layout(&self) -> Result<PixelLayout, ProviderError> {
        let setup = self.conn.setup();
        let screen = &setup.roots[self.screen];
        let bpp = setup
            .pixmap_formats
            .iter()
            .find(|f| f.depth == screen.root_depth)
            .map(|f| f.bits_per_pixel);
        let visual = screen
            .allowed_depths
            .iter()
            .flat_map(|d| &d.visuals)
            .find(|v| v.visual_id == screen.root_visual);
        match (bpp, visual) {
            (Some(32), Some(v)) => Ok(PixelLayout {
                red: v.red_mask,
                green: v.green_mask,
                blue: v.blue_mask,
                little_endian: setup.image_byte_order == ImageOrder::LSB_FIRST,
            }),
            // Only 24- and 32-bit true colour screens are read.
            _ => Err(ProviderError::UnsupportedEnvironment),
        }
    }

    /// The pixels of `area` on the root window, black where it lies off the screen.
    fn grab(&self, area: Bounds) -> Result<Rgb, ProviderError> {
        let screen = &self.conn.setup().roots[self.screen];
        let mut out = Rgb::black(area.width, area.height);
        // The part of `area` on the root window; `GetImage` refuses anything outside it.
        let x0 = area.x.max(0);
        let y0 = area.y.max(0);
        let x1 = (area.x + i64::from(area.width)).min(i64::from(screen.width_in_pixels));
        let y1 = (area.y + i64::from(area.height)).min(i64::from(screen.height_in_pixels));
        if x1 <= x0 || y1 <= y0 {
            return Ok(out);
        }
        let layout = self.layout()?;
        let (w, h) = ((x1 - x0) as u16, (y1 - y0) as u16);
        let rows_per = (STRIP_BYTES / (usize::from(w) * 4)).clamp(1, usize::from(u16::MAX)) as u16;
        let mut part = Rgb::black(u32::from(w), u32::from(h));
        let mut top = 0u16;
        while top < h {
            let rows = rows_per.min(h - top);
            let reply = self
                .conn
                .get_image(
                    XImageFormat::Z_PIXMAP,
                    self.root,
                    x0 as i16,
                    (y0 + i64::from(top)) as i16,
                    w,
                    rows,
                    !0,
                )
                .map_err(|_| ProviderError::TargetGone)?
                .reply()
                .map_err(|_| ProviderError::TargetGone)?;
            let stride = reply.data.len() / usize::from(rows);
            part.put_packed(u32::from(top), u32::from(rows), stride, &reply.data, layout)
                .ok_or(ProviderError::TargetGone)?;
            top += rows;
        }
        out.paste(&part, (x0 - area.x) as u32, (y0 - area.y) as u32);
        Ok(out)
    }

    /// Captures and encodes `request`. The server is grabbed from working out what covers
    /// a window until its pixels are read, so no window can move over it in between; the
    /// grab is always released, also on failure.
    pub fn capture(&self, request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
        let image = {
            let _grab = ServerGrab::new(self)?;
            self.read_pixels(request)?
        };
        image
            .scaled(request.width, request.height)
            .encode(request.format, request.quality)
    }

    fn read_pixels(&self, request: &CaptureRequest) -> Result<Rgb, ProviderError> {
        let r = request.rect;
        let (origin, covering) = match &request.source {
            CaptureSource::Screen(_) => ((0, 0), Vec::new()),
            CaptureSource::Display(id) => {
                let d = self
                    .displays()
                    .into_iter()
                    .find(|d| d.id.as_str() == id.to_string())
                    .ok_or(ProviderError::TargetGone)?;
                ((d.bounds.x, d.bounds.y), Vec::new())
            }
            CaptureSource::Window(xid) => {
                let b = self.bounds(*xid).ok_or(ProviderError::TargetGone)?;
                let covering = self.covering(*xid).ok_or(ProviderError::TargetGone)?;
                ((b.x, b.y), covering)
            }
        };
        let area = Bounds {
            x: origin.0 + r.x.round() as i64,
            y: origin.1 + r.y.round() as i64,
            width: r.width.round() as u32,
            height: r.height.round() as u32,
        };
        if area.width == 0 || area.height == 0 {
            return Err(ProviderError::TargetGone);
        }
        let mut image = self.grab(area)?;
        for c in covering {
            image.blank(c.x - area.x, c.y - area.y, c.width, c.height);
        }
        Ok(image)
    }
}

/// The server held by this connection alone while it lives.
pub(super) struct ServerGrab<'a>(&'a Conn);

impl<'a> ServerGrab<'a> {
    pub(super) fn new(conn: &'a Conn) -> Result<Self, ProviderError> {
        conn.conn
            .grab_server()
            .map_err(|_| ProviderError::TargetGone)?;
        Ok(Self(conn))
    }
}

impl Drop for ServerGrab<'_> {
    fn drop(&mut self) {
        let _ = self.0.conn.ungrab_server();
        let _ = self.0.conn.flush();
    }
}
