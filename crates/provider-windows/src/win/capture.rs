//! Screen and window pixels through GDI: `BitBlt` for a display or the whole screen,
//! `PrintWindow` for one window, which draws it even while other windows cover it.

use super::shell;
use crate::backend::CaptureRequest;
use crate::image::Rgb;
use dewee_desktop_control::{DisplayInfo, ProviderError};
use dewee_provider_shared::CaptureSource;
use std::ffi::c_void;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, GetDC,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS,
    HBITMAP, HDC, HGDIOBJ, SRCCOPY,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowDisplayAffinity, GetWindowRect, IsHungAppWindow, IsWindowVisible,
    PW_RENDERFULLCONTENT, WDA_NONE,
};

/// The largest image read, in pixels: two 8K displays side by side.
const MAX_PIXELS: u64 = 15360 * 4320;

/// A memory bitmap of top-down BGRX rows, with a device context to draw into it.
struct Canvas {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
    bits: *const u8,
    width: u32,
    height: u32,
}

impl Canvas {
    fn new(width: u32, height: u32) -> Result<Self, ProviderError> {
        if width == 0 || height == 0 {
            return Err(ProviderError::TargetGone);
        }
        if u64::from(width) * u64::from(height) > MAX_PIXELS {
            return Err(ProviderError::CaptureTooLarge);
        }
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width as i32,
                // Negative: the first row is the top one.
                biHeight: -(height as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        // SAFETY: a memory DC compatible with the screen.
        let dc = unsafe { CreateCompatibleDC(None) };
        if dc.is_invalid() {
            return Err(ProviderError::TargetGone);
        }
        let mut bits: *mut c_void = std::ptr::null_mut();
        // SAFETY: `info` describes a 32-bit top-down bitmap and `bits` receives its pixels,
        // which live until the bitmap is deleted.
        let made = unsafe { CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0) };
        let bitmap = match made {
            Ok(bitmap) if !bits.is_null() => bitmap,
            _ => {
                // SAFETY: the DC created above.
                let _ = unsafe { DeleteDC(dc) };
                return Err(ProviderError::TargetGone);
            }
        };
        // SAFETY: both were just created; the previous object is restored before deletion.
        let previous = unsafe { SelectObject(dc, HGDIOBJ(bitmap.0)) };
        Ok(Self {
            dc,
            bitmap,
            previous,
            bits: bits.cast_const().cast(),
            width,
            height,
        })
    }

    fn image(&self) -> Result<Rgb, ProviderError> {
        // SAFETY: flushes this thread's pending GDI drawing before the bits are read.
        let _ = unsafe { GdiFlush() };
        let length = self.width as usize * self.height as usize * 4;
        // SAFETY: a 32-bit DIB of width by height has exactly `length` bytes at `bits`,
        // alive while `self` is, and nothing draws into it during this borrow.
        let bytes = unsafe { std::slice::from_raw_parts(self.bits, length) };
        Rgb::from_bgrx(self.width, self.height, bytes).ok_or(ProviderError::TargetGone)
    }
}

impl Drop for Canvas {
    fn drop(&mut self) {
        // SAFETY: restores the DC's own object, then deletes what `new` created, once.
        unsafe {
            SelectObject(self.dc, self.previous);
            let _ = DeleteObject(HGDIOBJ(self.bitmap.0));
            let _ = DeleteDC(self.dc);
        }
    }
}

fn screen(x: i32, y: i32, width: u32, height: u32) -> Result<Rgb, ProviderError> {
    let canvas = Canvas::new(width, height)?;
    // SAFETY: the DC of the whole virtual screen, released below.
    let source = unsafe { GetDC(None) };
    if source.is_invalid() {
        return Err(ProviderError::TargetGone);
    }
    // SAFETY: both device contexts are valid, and GDI clips to them.
    let copied = unsafe {
        BitBlt(
            canvas.dc,
            0,
            0,
            width as i32,
            height as i32,
            Some(source),
            x,
            y,
            SRCCOPY | CAPTUREBLT,
        )
    };
    // SAFETY: the DC taken above.
    unsafe { ReleaseDC(None, source) };
    copied.map_err(|_| ProviderError::TargetGone)?;
    canvas.image()
}

/// The window's own drawing, cut to its visible frame.
fn window(handle: HWND) -> Result<Rgb, ProviderError> {
    let mut outer = RECT::default();
    // SAFETY: `outer` is writable.
    unsafe { GetWindowRect(handle, &mut outer) }.map_err(|_| ProviderError::TargetGone)?;
    let frame = shell::frame_of(handle).ok_or(ProviderError::TargetGone)?;
    let size = |a: i32, b: i32| u32::try_from(b.saturating_sub(a)).unwrap_or(0);
    let canvas = Canvas::new(size(outer.left, outer.right), size(outer.top, outer.bottom))?;
    // SAFETY: the DC holds a bitmap of the window's size; a window that is gone makes the
    // call fail.
    let drawn = unsafe { PrintWindow(handle, canvas.dc, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)) };
    if !drawn.as_bool() {
        return Err(ProviderError::TargetGone);
    }
    // `PrintWindow` draws from the outer rectangle, which includes invisible borders.
    Ok(canvas.image()?.crop(
        i64::from(frame.left) - i64::from(outer.left),
        i64::from(frame.top) - i64::from(outer.top),
        size(frame.left, frame.right),
        size(frame.top, frame.bottom),
    ))
}

/// The window's own drawing for a picture under a background grant: cut to its visible
/// frame, with what another program drew inside it black. `own` says whether a window
/// inside it is its application's.
pub(super) fn picture(handle: HWND, own: impl Fn(HWND) -> bool) -> Result<Rgb, ProviderError> {
    // SAFETY: a query that accepts any handle value.
    if unsafe { IsHungAppWindow(handle) }.as_bool() {
        return Err(ProviderError::TargetGone);
    }
    let mut affinity = 0u32;
    // An application that keeps its window out of captures is left out of this one too.
    // SAFETY: `affinity` is writable; a window that is gone makes the call fail.
    if unsafe { GetWindowDisplayAffinity(handle, &mut affinity) }.is_err() || affinity != WDA_NONE.0
    {
        return Err(ProviderError::TargetGone);
    }
    // Read before and after the drawing, so a child that moved, hid or went while it was
    // drawn is still black where it was.
    let mut foreign = foreign_children(handle, &own)?;
    let mut image = window(handle)?;
    let frame = shell::frame_of(handle).ok_or(ProviderError::TargetGone)?;
    foreign.extend(foreign_children(handle, &own)?);
    for r in foreign {
        image.blank(
            i64::from(r.left) - i64::from(frame.left),
            i64::from(r.top) - i64::from(frame.top),
            u32::try_from(r.right.saturating_sub(r.left)).unwrap_or(0),
            u32::try_from(r.bottom.saturating_sub(r.top)).unwrap_or(0),
        );
    }
    if image.is_uniform() {
        return Err(ProviderError::TargetGone);
    }
    Ok(image)
}

/// Where the visible windows inside `handle` that are not its application's are now.
fn foreign_children(handle: HWND, own: &impl Fn(HWND) -> bool) -> Result<Vec<RECT>, ProviderError> {
    let mut found = Vec::new();
    for child in shell::children(handle) {
        // SAFETY: a query that accepts any handle value.
        if !unsafe { IsWindowVisible(child) }.as_bool() || own(child) {
            continue;
        }
        let mut r = RECT::default();
        // SAFETY: `r` is writable; a window that is gone makes the call fail.
        unsafe { GetWindowRect(child, &mut r) }.map_err(|_| ProviderError::TargetGone)?;
        found.push(r);
    }
    Ok(found)
}

pub(super) fn capture(
    request: &CaptureRequest,
    displays: &[DisplayInfo],
) -> Result<Vec<u8>, ProviderError> {
    // The requested part, in whole pixels: relative to the display or window, or global for
    // the whole screen.
    let r = request.rect;
    let (x, y) = (r.x.round() as i64, r.y.round() as i64);
    let (w, h) = (r.width.round() as u32, r.height.round() as u32);
    let narrow = |v: i64| i32::try_from(v).map_err(|_| ProviderError::TargetGone);
    let image = match request.source {
        CaptureSource::Window(id) => window(shell::handle(id))?.crop(x, y, w, h),
        CaptureSource::Display(id) => {
            let id = id.to_string();
            let bounds = displays
                .iter()
                .find(|d| d.id.as_str() == id)
                .ok_or(ProviderError::TargetGone)?
                .bounds;
            screen(narrow(bounds.x + x)?, narrow(bounds.y + y)?, w, h)?
        }
        // The screen's device context spans every display.
        CaptureSource::Screen(_) => screen(narrow(x)?, narrow(y)?, w, h)?,
    };
    image
        .scaled(request.width, request.height)
        .encode(request.format, request.quality)
}
