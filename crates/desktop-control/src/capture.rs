//! Captures and the coordinate registry: pointer coordinates are in the pixels of a
//! capture, and the broker maps them to OS points through the transform it recorded when
//! that capture was taken.

use crate::action::{CaptureId, DisplayId, PixelPoint};
use dewee_device_protocol::{FailureCode, ResourceRef};
use std::collections::VecDeque;
use std::fmt::Write as _;

/// How long a capture's coordinates stay usable: a capture older than this is stale.
pub const CAPTURE_TTL_MS: u64 = 120_000;

/// Most captures the registry remembers; recording one more forgets the oldest.
pub const MAX_CAPTURES: usize = 64;

/// A point in global OS input coordinates (points on macOS, the input API's units
/// elsewhere).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct OsPoint {
    /// Horizontal.
    pub x: f64,
    /// Vertical.
    pub y: f64,
}

/// How the pixels of one capture map to OS coordinates. The provider reports it with the
/// image; one capture is one image with one linear transform.
#[derive(Debug, Clone, PartialEq)]
pub struct CaptureTransform {
    /// The display the capture shows, when it shows one display or a window on it.
    pub display: Option<DisplayId>,
    /// OS coordinates of the image's top-left pixel.
    pub origin_x: f64,
    /// OS coordinates of the image's top-left pixel.
    pub origin_y: f64,
    /// Image pixels per OS point, after any region crop and `max_width` downscale (2.0 for
    /// a full-resolution capture of a typical Retina display).
    pub scale: f64,
    /// Image width in pixels.
    pub width: u32,
    /// Image height in pixels.
    pub height: u32,
}

impl CaptureTransform {
    /// Maps a pixel of the image to OS coordinates, or `None` when it lies outside the
    /// image or the scale is not a positive finite number.
    pub fn to_os(&self, p: PixelPoint) -> Option<OsPoint> {
        if !(self.scale.is_finite() && self.scale > 0.0) {
            return None;
        }
        let inside =
            (0..i64::from(self.width)).contains(&p.x) && (0..i64::from(self.height)).contains(&p.y);
        if !inside {
            return None;
        }
        Some(OsPoint {
            x: self.origin_x + p.x as f64 / self.scale,
            y: self.origin_y + p.y as f64 / self.scale,
        })
    }
}

#[derive(Debug)]
struct Entry {
    id: CaptureId,
    /// The granted resource the capture was taken under.
    resource: ResourceRef,
    transform: CaptureTransform,
    taken_at_ms: u64,
    display_generation: u64,
}

/// Why a pointer action's coordinates could not be mapped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MapError {
    /// The capture is unknown, older than [`CAPTURE_TTL_MS`], or was taken before the
    /// display configuration changed.
    Stale,
    /// A point lies outside the capture's image.
    OutsideImage,
    /// The capture was taken under a different resource than the one the command acts on.
    OtherResource,
}

impl MapError {
    /// The contract failure code: `capture_stale`, `invalid_command` for a point outside
    /// a live capture, or `wrong_resource` for a capture of another resource.
    pub fn code(self) -> FailureCode {
        match self {
            Self::Stale => FailureCode::CaptureStale,
            Self::OutsideImage => FailureCode::InvalidCommand,
            Self::OtherResource => FailureCode::WrongResource,
        }
    }
}

/// The captures a session has taken, with the resource, transform, time and
/// display-configuration generation of each. A capture's coordinates are usable only by a
/// command on the resource it was taken under, while it is younger than [`CAPTURE_TTL_MS`]
/// and the display configuration has not changed since it was taken.
#[derive(Debug, Default)]
pub struct CaptureRegistry {
    entries: VecDeque<Entry>,
}

impl CaptureRegistry {
    /// An empty registry.
    pub fn new() -> Self {
        Self::default()
    }

    /// Records a capture of `resource` taken at `taken_at_ms` under `display_generation`,
    /// and returns its new id: `cap-` and 128 bits from the OS's secure random source, as
    /// 32 lowercase hex digits, so no one can guess another capture's id. Expired captures
    /// are forgotten, and the oldest one when the registry is full. `None`, recording
    /// nothing, when the random source fails.
    pub fn record(
        &mut self,
        resource: ResourceRef,
        transform: CaptureTransform,
        taken_at_ms: u64,
        display_generation: u64,
    ) -> Option<CaptureId> {
        let id = new_capture_id()?;
        self.entries
            .retain(|e| taken_at_ms.saturating_sub(e.taken_at_ms) <= CAPTURE_TTL_MS);
        while self.entries.len() >= MAX_CAPTURES {
            self.entries.pop_front();
        }
        self.entries.push_back(Entry {
            id: id.clone(),
            resource,
            transform,
            taken_at_ms,
            display_generation,
        });
        Some(id)
    }

    /// Maps `points` of capture `id` to OS coordinates for a command on `resource` at
    /// `now_ms`, under the current `display_generation`.
    pub fn map(
        &self,
        id: &CaptureId,
        resource: &ResourceRef,
        points: &[PixelPoint],
        now_ms: u64,
        display_generation: u64,
    ) -> Result<Vec<OsPoint>, MapError> {
        let e = self
            .entries
            .iter()
            .find(|e| &e.id == id)
            .ok_or(MapError::Stale)?;
        if now_ms.saturating_sub(e.taken_at_ms) > CAPTURE_TTL_MS
            || e.display_generation != display_generation
        {
            return Err(MapError::Stale);
        }
        if &e.resource != resource {
            return Err(MapError::OtherResource);
        }
        points
            .iter()
            .map(|p| e.transform.to_os(*p).ok_or(MapError::OutsideImage))
            .collect()
    }

    /// How many captures are remembered.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// True when no capture is remembered.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// `cap-` and 128 random bits as lowercase hex, or `None` when the random source fails.
fn new_capture_id() -> Option<CaptureId> {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).ok()?;
    let mut id = String::with_capacity(36);
    id.push_str("cap-");
    for b in bytes {
        // Writing to a String cannot fail.
        let _ = write!(id, "{b:02x}");
    }
    CaptureId::new(id).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: u64 = 1_000_000;

    fn transform(display: &str, ox: f64, oy: f64, scale: f64, w: u32, h: u32) -> CaptureTransform {
        CaptureTransform {
            display: Some(DisplayId::new(display).unwrap()),
            origin_x: ox,
            origin_y: oy,
            scale,
            width: w,
            height: h,
        }
    }

    fn res() -> ResourceRef {
        ResourceRef::new("desktop:dev-1").unwrap()
    }

    fn at(x: i64, y: i64) -> PixelPoint {
        PixelPoint { x, y }
    }

    fn one(
        r: &CaptureRegistry,
        id: &CaptureId,
        p: PixelPoint,
        now: u64,
        gen: u64,
    ) -> Result<OsPoint, MapError> {
        r.map(id, &res(), &[p], now, gen).map(|v| v[0])
    }

    #[test]
    fn hidpi_pixels_map_to_points() {
        let mut r = CaptureRegistry::new();
        let id = r
            .record(res(), transform("1", 0.0, 0.0, 2.0, 2880, 1800), T0, 0)
            .unwrap();
        assert_eq!(
            one(&r, &id, at(200, 100), T0, 0),
            Ok(OsPoint { x: 100.0, y: 50.0 })
        );
        assert_eq!(
            one(&r, &id, at(2879, 1799), T0, 0),
            Ok(OsPoint {
                x: 1439.5,
                y: 899.5
            })
        );
    }

    #[test]
    fn each_capture_maps_on_its_own_display() {
        let mut r = CaptureRegistry::new();
        let main = r
            .record(res(), transform("1", 0.0, 0.0, 2.0, 2880, 1800), T0, 0)
            .unwrap();
        let side = r
            .record(
                res(),
                transform("2", 1440.0, -200.0, 1.0, 2560, 1440),
                T0,
                0,
            )
            .unwrap();
        assert_ne!(main, side);
        assert_eq!(
            one(&r, &main, at(10, 10), T0, 0),
            Ok(OsPoint { x: 5.0, y: 5.0 })
        );
        assert_eq!(
            one(&r, &side, at(10, 10), T0, 0),
            Ok(OsPoint {
                x: 1450.0,
                y: -190.0
            })
        );
    }

    #[test]
    fn a_region_capture_is_offset_and_a_downscaled_one_is_scaled() {
        let mut r = CaptureRegistry::new();
        // Region (200, 120) of a 2x display at the origin: its pixel 0 is point (100, 60).
        let zoom = r
            .record(res(), transform("1", 100.0, 60.0, 2.0, 400, 300), T0, 0)
            .unwrap();
        assert_eq!(
            one(&r, &zoom, at(0, 0), T0, 0),
            Ok(OsPoint { x: 100.0, y: 60.0 })
        );
        assert_eq!(
            one(&r, &zoom, at(400, 0), T0, 0),
            Err(MapError::OutsideImage)
        );
        // A 2880-pixel display captured at most 1440 wide: one pixel per point.
        let small = r
            .record(res(), transform("1", 0.0, 0.0, 1.0, 1440, 900), T0, 0)
            .unwrap();
        assert_eq!(
            one(&r, &small, at(100, 100), T0, 0),
            Ok(OsPoint { x: 100.0, y: 100.0 })
        );
    }

    #[test]
    fn a_capture_expires_after_120_seconds() {
        let mut r = CaptureRegistry::new();
        let id = r
            .record(res(), transform("1", 0.0, 0.0, 1.0, 10, 10), T0, 0)
            .unwrap();
        assert!(one(&r, &id, at(1, 1), T0 + CAPTURE_TTL_MS, 0).is_ok());
        assert_eq!(
            one(&r, &id, at(1, 1), T0 + CAPTURE_TTL_MS + 1, 0),
            Err(MapError::Stale)
        );
        assert_eq!(MapError::Stale.code(), FailureCode::CaptureStale);
        assert_eq!(MapError::OutsideImage.code(), FailureCode::InvalidCommand);
    }

    #[test]
    fn a_capture_maps_only_for_the_resource_it_was_taken_under() {
        let mut r = CaptureRegistry::new();
        let id = r
            .record(res(), transform("1", 0.0, 0.0, 1.0, 10, 10), T0, 0)
            .unwrap();
        let app = ResourceRef::new("app:com.example.other").unwrap();
        assert_eq!(
            r.map(&id, &app, &[at(1, 1)], T0, 0),
            Err(MapError::OtherResource)
        );
        assert_eq!(MapError::OtherResource.code(), FailureCode::WrongResource);
        assert!(one(&r, &id, at(1, 1), T0, 0).is_ok());
    }

    #[test]
    fn a_display_change_makes_earlier_captures_stale() {
        let mut r = CaptureRegistry::new();
        let id = r
            .record(res(), transform("1", 0.0, 0.0, 1.0, 10, 10), T0, 4)
            .unwrap();
        assert!(one(&r, &id, at(1, 1), T0, 4).is_ok());
        assert_eq!(one(&r, &id, at(1, 1), T0, 5), Err(MapError::Stale));
    }

    #[test]
    fn an_unknown_capture_is_stale() {
        let r = CaptureRegistry::new();
        let id = CaptureId::new("cap-0193a5b0-0001").unwrap();
        assert_eq!(one(&r, &id, at(1, 1), T0, 0), Err(MapError::Stale));
    }

    #[test]
    fn every_point_of_a_drag_must_lie_in_the_image() {
        let mut r = CaptureRegistry::new();
        let id = r
            .record(res(), transform("1", 0.0, 0.0, 1.0, 10, 10), T0, 0)
            .unwrap();
        assert_eq!(
            r.map(&id, &res(), &[at(1, 1), at(10, 1)], T0, 0),
            Err(MapError::OutsideImage)
        );
        assert_eq!(
            r.map(&id, &res(), &[at(1, 1), at(-1, 1)], T0, 0),
            Err(MapError::OutsideImage)
        );
    }

    #[test]
    fn the_registry_is_bounded_and_forgets_expired_captures() {
        let mut r = CaptureRegistry::new();
        let first = r
            .record(res(), transform("1", 0.0, 0.0, 1.0, 10, 10), T0, 0)
            .unwrap();
        for _ in 0..MAX_CAPTURES {
            r.record(res(), transform("1", 0.0, 0.0, 1.0, 10, 10), T0, 0)
                .unwrap();
        }
        assert_eq!(r.len(), MAX_CAPTURES);
        assert_eq!(one(&r, &first, at(1, 1), T0, 0), Err(MapError::Stale));
        r.record(
            res(),
            transform("1", 0.0, 0.0, 1.0, 10, 10),
            T0 + CAPTURE_TTL_MS + 1,
            0,
        )
        .unwrap();
        assert_eq!(r.len(), 1);
    }

    #[test]
    fn an_invalid_scale_never_maps() {
        for scale in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            let t = transform("1", 0.0, 0.0, scale, 10, 10);
            assert_eq!(t.to_os(at(1, 1)), None);
        }
    }
}
