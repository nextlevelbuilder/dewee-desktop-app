//! Captures with ScreenCaptureKit, composed and encoded with CoreGraphics and AppKit.

use crate::backend::{CaptureRequest, CaptureSource, OsRect};
use block2::RcBlock;
use dewee_desktop_control::{ImageFormat, Permission, ProviderError};
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{available, AnyThread};
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImageCompressionFactor};
use objc2_core_foundation::{CFRetained, CGPoint, CGRect, CGSize};
use objc2_core_graphics::{
    CGBitmapContextCreate, CGBitmapContextCreateImage, CGBitmapContextGetBytesPerRow,
    CGBitmapContextGetData, CGBitmapContextGetHeight, CGBitmapContextGetWidth, CGColorSpace,
    CGContext, CGImage, CGImageAlphaInfo, CGPreflightScreenCaptureAccess,
};
use objc2_foundation::{NSArray, NSDictionary, NSError, NSNumber};
use objc2_screen_capture_kit::{
    SCContentFilter, SCScreenshotManager, SCShareableContent, SCStreamConfiguration,
    SCStreamErrorCode,
};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc;
use std::time::Duration;

/// Longest wait for ScreenCaptureKit to answer one capture.
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(10);

/// What one ScreenCaptureKit screenshot shows.
#[derive(Debug, Clone, Copy)]
enum Shot {
    Display(u32),
    Window(u32),
    /// One window without its child windows or shadow, for a picture under a background
    /// grant.
    Alone(u32),
}

fn cg_rect(r: OsRect) -> CGRect {
    CGRect::new(CGPoint::new(r.x, r.y), CGSize::new(r.width, r.height))
}

/// The failure an `NSError` from ScreenCaptureKit stands for. Capture only observes, so a
/// failure is never an effect and never `outcome_unknown`: a declined capture is a missing
/// permission, and every other error or timeout is `target_unavailable`, since the frozen
/// contract has no effect-free `provider_failed` variant besides an oversized image.
fn sck_error(error: *mut NSError) -> ProviderError {
    // SAFETY: ScreenCaptureKit passes a valid NSError or null, alive for the handler call
    // this runs in.
    let code = unsafe { error.as_ref() }.map(|e| e.code());
    if code == Some(SCStreamErrorCode::UserDeclined.0) {
        ProviderError::OsPermissionMissing(Permission::ScreenRecording)
    } else {
        ProviderError::TargetGone
    }
}

/// One screenshot of `shot`: the part `rect` (in points, relative to the display or
/// window), as an image `width` by `height` pixels, without the cursor.
fn screenshot(
    shot: Shot,
    rect: OsRect,
    width: usize,
    height: usize,
) -> Result<CFRetained<CGImage>, ProviderError> {
    let (tx, rx) = mpsc::channel::<Result<CFRetained<CGImage>, ProviderError>>();
    let on_content = RcBlock::new(
        move |content: *mut SCShareableContent, error: *mut NSError| {
            // A panic must not unwind into ScreenCaptureKit.
            let _ = catch_unwind(AssertUnwindSafe(|| {
                // SAFETY: ScreenCaptureKit passes valid content or null, alive for this call.
                let Some(content) = (unsafe { content.as_ref() }) else {
                    let _ = tx.send(Err(sck_error(error)));
                    return;
                };
                // SAFETY: the content's display and window lists are immutable snapshots, and
                // reading an id has no precondition.
                let filter = unsafe {
                    match shot {
                        Shot::Display(id) => content
                            .displays()
                            .iter()
                            .find(|d| d.displayID() == id)
                            .map(|d| {
                                SCContentFilter::initWithDisplay_excludingWindows(
                                    SCContentFilter::alloc(),
                                    &d,
                                    &NSArray::new(),
                                )
                            }),
                        Shot::Window(id) | Shot::Alone(id) => content
                            .windows()
                            .iter()
                            .find(|w| w.windowID() == id)
                            .map(|w| {
                                SCContentFilter::initWithDesktopIndependentWindow(
                                    SCContentFilter::alloc(),
                                    &w,
                                )
                            }),
                    }
                };
                let Some(filter) = filter else {
                    let _ = tx.send(Err(ProviderError::TargetGone));
                    return;
                };
                let done = tx.clone();
                let on_image = RcBlock::new(move |image: *mut CGImage, error: *mut NSError| {
                    // A panic must not unwind into ScreenCaptureKit.
                    let _ = catch_unwind(AssertUnwindSafe(|| {
                        let image = std::ptr::NonNull::new(image).map(|image| {
                            // SAFETY: ScreenCaptureKit passes a valid CGImage for this call; it is
                            // retained here to outlive it.
                            unsafe { CFRetained::retain(image) }
                        });
                        let _ = done.send(image.ok_or_else(|| sck_error(error)));
                    }));
                });
                // SAFETY: the configuration is new and owned here; the sizes and the source
                // rectangle are plain values; the filter and configuration outlive the call,
                // which copies what it needs, and the handler block is retained by it.
                unsafe {
                    let config = SCStreamConfiguration::new();
                    config.setWidth(width);
                    config.setHeight(height);
                    config.setSourceRect(cg_rect(rect));
                    config.setShowsCursor(false);
                    // A sheet or panel attached to the window is another window, and may be
                    // another program's.
                    if matches!(shot, Shot::Alone(_)) && available!(macos = 14.2) {
                        config.setIncludeChildWindows(false);
                        config.setIgnoreShadowsSingleWindow(true);
                    }
                    SCScreenshotManager::captureImageWithFilter_configuration_completionHandler(
                        &filter,
                        &config,
                        Some(&on_image),
                    );
                }
            }));
        },
    );
    // SAFETY: the handler block matches the signature ScreenCaptureKit calls and is
    // retained by it until called.
    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
            false,
            true,
            &on_content,
        );
    }
    rx.recv_timeout(CAPTURE_TIMEOUT)
        .map_err(|_| ProviderError::TargetGone)?
}

/// An RGBA canvas the captures are drawn into, so the image is exactly the planned size.
struct Canvas {
    context: CFRetained<CGContext>,
    height: f64,
}

impl Canvas {
    fn new(width: u32, height: u32) -> Result<Self, ProviderError> {
        let space = CGColorSpace::new_device_rgb().ok_or(ProviderError::CaptureTooLarge)?;
        // SAFETY: a null data pointer makes CoreGraphics allocate and own the pixels; the
        // bytes-per-row of 0 lets it choose; 8 bits per component with premultiplied RGBA
        // is a supported bitmap format.
        let context = unsafe {
            CGBitmapContextCreate(
                std::ptr::null_mut(),
                width as usize,
                height as usize,
                8,
                0,
                Some(&space),
                CGImageAlphaInfo::PremultipliedLast.0,
            )
        }
        .ok_or(ProviderError::CaptureTooLarge)?;
        Ok(Self {
            context,
            height: f64::from(height),
        })
    }

    /// Draws `image` with its top-left corner at pixel (`x`, `y`) from the top.
    fn draw(&self, image: &CGImage, x: f64, y: f64, width: f64, height: f64) {
        // CoreGraphics counts y from the bottom.
        let rect = CGRect::new(
            CGPoint::new(x, self.height - y - height),
            CGSize::new(width, height),
        );
        CGContext::draw_image(Some(&self.context), rect, Some(image));
    }

    /// Every pixel is the same, as a window that drew nothing is.
    fn is_uniform(&self) -> bool {
        let data = CGBitmapContextGetData(Some(&self.context)).cast::<u8>();
        let row = CGBitmapContextGetBytesPerRow(Some(&self.context));
        let width = CGBitmapContextGetWidth(Some(&self.context));
        let height = CGBitmapContextGetHeight(Some(&self.context));
        if data.is_null() || row < width * 4 {
            return true;
        }
        // SAFETY: the context owns `height` rows of `row` bytes at `data`, alive while
        // `self` is, and nothing draws into it during this borrow.
        let bytes = unsafe { std::slice::from_raw_parts(data, row * height) };
        let first = bytes.get(..4);
        bytes
            .chunks_exact(row)
            .all(|line| line[..width * 4].chunks_exact(4).all(|p| Some(p) == first))
    }

    fn image(&self) -> Result<CFRetained<CGImage>, ProviderError> {
        CGBitmapContextCreateImage(Some(&self.context)).ok_or(ProviderError::CaptureTooLarge)
    }
}

fn encode(image: &CGImage, format: ImageFormat, quality: u8) -> Result<Vec<u8>, ProviderError> {
    let rep = NSBitmapImageRep::initWithCGImage(NSBitmapImageRep::alloc(), image);
    let (kind, properties): (_, Retained<NSDictionary<_, AnyObject>>) = match format {
        ImageFormat::Png => (NSBitmapImageFileType::PNG, NSDictionary::new()),
        ImageFormat::Jpeg => {
            let factor = NSNumber::new_f64(f64::from(quality.clamp(1, 100)) / 100.0);
            // SAFETY: NSImageCompressionFactor is an immutable AppKit string constant,
            // initialised when AppKit loads.
            let key = unsafe { NSImageCompressionFactor };
            let value: &AnyObject = &factor;
            (
                NSBitmapImageFileType::JPEG,
                NSDictionary::from_slices(&[key], &[value]),
            )
        }
    };
    // SAFETY: the properties hold only NSImageCompressionFactor, with the NSNumber AppKit
    // documents for it.
    let data = unsafe { rep.representationUsingType_properties(kind, &properties) }
        .ok_or(ProviderError::CaptureTooLarge)?;
    Ok(data.to_vec())
}

/// The picture of the one window `request` names, from its own content: desktop
/// independent, so nothing over it appears, and without its child windows. A picture of one
/// colour is refused. Never prompts for Screen Recording.
pub(super) fn picture(request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
    if !CGPreflightScreenCaptureAccess() {
        return Err(ProviderError::OsPermissionMissing(
            Permission::ScreenRecording,
        ));
    }
    if !available!(macos = 14.2) {
        return Err(ProviderError::UnsupportedEnvironment);
    }
    let CaptureSource::Window(id) = request.source else {
        return Err(ProviderError::TargetGone);
    };
    let (w, h) = (request.width, request.height);
    let canvas = Canvas::new(w, h)?;
    let image = screenshot(Shot::Alone(id), request.rect, w as usize, h as usize)?;
    canvas.draw(&image, 0.0, 0.0, f64::from(w), f64::from(h));
    if canvas.is_uniform() {
        return Err(ProviderError::TargetGone);
    }
    let image = canvas.image()?;
    encode(&image, request.format, request.quality)
}

/// Captures and encodes `request`. Never prompts for Screen Recording: without it, the
/// capture fails as a missing permission.
pub(super) fn capture(request: &CaptureRequest) -> Result<Vec<u8>, ProviderError> {
    if !CGPreflightScreenCaptureAccess() {
        return Err(ProviderError::OsPermissionMissing(
            Permission::ScreenRecording,
        ));
    }
    if !available!(macos = 14.0) {
        return Err(ProviderError::UnsupportedEnvironment);
    }
    let (w, h) = (request.width, request.height);
    let canvas = Canvas::new(w, h)?;
    let full = |shot| {
        let image = screenshot(shot, request.rect, w as usize, h as usize)?;
        canvas.draw(&image, 0.0, 0.0, f64::from(w), f64::from(h));
        Ok::<_, ProviderError>(())
    };
    match &request.source {
        CaptureSource::Display(id) => full(Shot::Display(*id))?,
        CaptureSource::Window(id) => full(Shot::Window(*id))?,
        CaptureSource::Screen(displays) => {
            // Pixels per point of the composed image.
            let k = f64::from(w) / request.rect.width;
            let r = request.rect;
            for (id, b) in displays {
                let x0 = r.x.max(b.x);
                let y0 = r.y.max(b.y);
                let x1 = (r.x + r.width).min(b.x + b.width);
                let y1 = (r.y + r.height).min(b.y + b.height);
                if x1 <= x0 || y1 <= y0 {
                    continue;
                }
                let part = OsRect {
                    x: x0 - b.x,
                    y: y0 - b.y,
                    width: x1 - x0,
                    height: y1 - y0,
                };
                let pw = ((x1 - x0) * k).round().max(1.0);
                let ph = ((y1 - y0) * k).round().max(1.0);
                let image = screenshot(Shot::Display(*id), part, pw as usize, ph as usize)?;
                canvas.draw(&image, (x0 - r.x) * k, (y0 - r.y) * k, pw, ph);
            }
        }
    }
    let image = canvas.image()?;
    encode(&image, request.format, request.quality)
}
