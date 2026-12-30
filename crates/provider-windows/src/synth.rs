//! An [`InputEvent`] as the `INPUT` records `SendInput` takes, with no OS call, so every OS
//! tests what is typed and where the pointer goes. The constants are those of the Windows
//! SDK; a test on Windows checks them against it.

use crate::backend::{InputEvent, MouseButton};
use dewee_desktop_control::{Bounds, OsPoint};

/// `KEYEVENTF_EXTENDEDKEY`.
pub(crate) const KEY_EXTENDED: u32 = 0x0001;
/// `KEYEVENTF_KEYUP`.
pub(crate) const KEY_UP: u32 = 0x0002;
/// `KEYEVENTF_UNICODE`.
pub(crate) const KEY_UNICODE: u32 = 0x0004;
/// `MOUSEEVENTF_MOVE`.
pub(crate) const MOUSE_MOVE: u32 = 0x0001;
/// `MOUSEEVENTF_LEFTDOWN`.
pub(crate) const LEFT_DOWN: u32 = 0x0002;
/// `MOUSEEVENTF_LEFTUP`.
pub(crate) const LEFT_UP: u32 = 0x0004;
/// `MOUSEEVENTF_RIGHTDOWN`.
pub(crate) const RIGHT_DOWN: u32 = 0x0008;
/// `MOUSEEVENTF_RIGHTUP`.
pub(crate) const RIGHT_UP: u32 = 0x0010;
/// `MOUSEEVENTF_MIDDLEDOWN`.
pub(crate) const MIDDLE_DOWN: u32 = 0x0020;
/// `MOUSEEVENTF_MIDDLEUP`.
pub(crate) const MIDDLE_UP: u32 = 0x0040;
/// `MOUSEEVENTF_WHEEL`.
pub(crate) const WHEEL: u32 = 0x0800;
/// `MOUSEEVENTF_HWHEEL`.
pub(crate) const HWHEEL: u32 = 0x1000;
/// `MOUSEEVENTF_VIRTUALDESK`.
pub(crate) const VIRTUAL_DESK: u32 = 0x4000;
/// `MOUSEEVENTF_ABSOLUTE`.
pub(crate) const ABSOLUTE: u32 = 0x8000;
/// `WHEEL_DELTA`, one notch.
const NOTCH: i32 = 120;

/// One `INPUT` record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Synthetic {
    /// A `KEYBDINPUT`: a virtual key, or (with `KEYEVENTF_UNICODE`) a UTF-16 unit in
    /// `scan`.
    Key {
        /// The virtual-key code, 0 for a Unicode unit.
        vk: u16,
        /// The UTF-16 unit, else 0 (the backend fills in the key's scan code).
        scan: u16,
        /// `KEYEVENTF_*`.
        flags: u32,
    },
    /// A `MOUSEINPUT`.
    Mouse {
        /// Absolute horizontal position, 0 to 65535 across the virtual screen.
        dx: i32,
        /// Absolute vertical position.
        dy: i32,
        /// The wheel delta.
        data: i32,
        /// `MOUSEEVENTF_*`.
        flags: u32,
    },
}

/// The absolute coordinates `SendInput` needs for `at`, a point of the virtual screen
/// `screen`: the smallest value Windows turns back into that pixel. Points off the screen
/// are put on its edge.
pub fn absolute(at: OsPoint, screen: Bounds) -> (i32, i32) {
    let axis = |v: f64, origin: i64, size: u32| {
        let size = i64::from(size.max(1));
        let pixel = (v.floor() as i64).saturating_sub(origin).clamp(0, size - 1);
        ((pixel * 65_536 + size - 1) / size) as i32
    };
    (
        axis(at.x, screen.x, screen.width),
        axis(at.y, screen.y, screen.height),
    )
}

/// The records for `event` on the virtual screen `screen`, in the order to send them.
/// `swapped` is the person's setting that swaps the primary and secondary buttons.
pub fn synthesize(event: &InputEvent, screen: Bounds, swapped: bool) -> Vec<Synthetic> {
    let at_point = |at: OsPoint, flags: u32| {
        let (dx, dy) = absolute(at, screen);
        Synthetic::Mouse {
            dx,
            dy,
            data: 0,
            flags: MOUSE_MOVE | ABSOLUTE | VIRTUAL_DESK | flags,
        }
    };
    let buttons = |button: MouseButton| {
        let physical = match (button, swapped) {
            (MouseButton::Left, true) => MouseButton::Right,
            (MouseButton::Right, true) => MouseButton::Left,
            (other, _) => other,
        };
        match physical {
            MouseButton::Left => (LEFT_DOWN, LEFT_UP),
            MouseButton::Right => (RIGHT_DOWN, RIGHT_UP),
            MouseButton::Middle => (MIDDLE_DOWN, MIDDLE_UP),
        }
    };
    let key = |vk: u16, extended: bool, up: bool| Synthetic::Key {
        vk,
        scan: 0,
        flags: if extended { KEY_EXTENDED } else { 0 } | if up { KEY_UP } else { 0 },
    };
    match event {
        InputEvent::MouseMove { at } => vec![at_point(*at, 0)],
        InputEvent::MouseDown { button, at } => vec![at_point(*at, buttons(*button).0)],
        InputEvent::MouseUp { button } => vec![Synthetic::Mouse {
            dx: 0,
            dy: 0,
            data: 0,
            flags: buttons(*button).1,
        }],
        InputEvent::Scroll { dx, dy } => {
            // One record a notch: some apps count records, not the size of the delta. The
            // wheel rolls away from the person for positive values, which is up.
            let wheel = |n: i32, data: i32, flags: u32| {
                std::iter::repeat(Synthetic::Mouse {
                    dx: 0,
                    dy: 0,
                    data,
                    flags,
                })
                .take(n.unsigned_abs() as usize)
            };
            wheel(*dy, -dy.signum() * NOTCH, WHEEL)
                .chain(wheel(*dx, dx.signum() * NOTCH, HWHEEL))
                .collect()
        }
        InputEvent::KeyDown { vk, extended } => vec![key(*vk, *extended, false)],
        InputEvent::KeyUp { vk, extended } => vec![key(*vk, *extended, true)],
        InputEvent::Unicode { text } => text
            .encode_utf16()
            .flat_map(|unit| {
                [0, KEY_UP].map(|up| Synthetic::Key {
                    vk: 0,
                    scan: unit,
                    flags: KEY_UNICODE | up,
                })
            })
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCREEN: Bounds = Bounds {
        x: -1920,
        y: 0,
        width: 4480,
        height: 1440,
    };

    #[test]
    fn absolute_coordinates_come_back_as_the_same_pixel() {
        for width in [1u32, 1024, 1920, 2560, 3840, 4480, 7680] {
            let screen = Bounds {
                x: -100,
                y: 0,
                width,
                height: 1,
            };
            for pixel in 0..i64::from(width) {
                let at = OsPoint {
                    x: (screen.x + pixel) as f64 + 0.5,
                    y: 0.0,
                };
                let (dx, _) = absolute(at, screen);
                assert!((0..=65_535).contains(&dx));
                // What Windows does with it.
                assert_eq!((i64::from(dx) * i64::from(width)) >> 16, pixel, "{width}");
            }
        }
        let far = OsPoint { x: 1e9, y: -1e9 };
        assert_eq!(
            absolute(far, SCREEN),
            absolute(OsPoint { x: 2559.0, y: 0.0 }, SCREEN)
        );
    }

    #[test]
    fn vietnamese_and_emoji_are_typed_unit_by_unit_as_given() {
        // Precomposed, decomposed and outside the basic plane, none normalised.
        for text in ["Tiếng Việt", "Tie\u{302}\u{301}ng", "\u{1F600}đ"] {
            let sent = synthesize(&InputEvent::Unicode { text: text.into() }, SCREEN, false);
            let units: Vec<u16> = text.encode_utf16().collect();
            assert_eq!(sent.len(), units.len() * 2);
            for (pair, unit) in sent.chunks(2).zip(units) {
                assert_eq!(
                    pair,
                    [KEY_UNICODE, KEY_UNICODE | KEY_UP].map(|flags| Synthetic::Key {
                        vk: 0,
                        scan: unit,
                        flags
                    })
                );
            }
        }
    }

    #[test]
    fn a_swapped_mouse_still_clicks_the_primary_button() {
        let flags = |event: InputEvent, swapped| match synthesize(&event, SCREEN, swapped)[..] {
            [Synthetic::Mouse { flags, .. }] => flags,
            _ => panic!("one record"),
        };
        let up = |button| InputEvent::MouseUp { button };
        assert_eq!(flags(up(MouseButton::Left), false), LEFT_UP);
        assert_eq!(flags(up(MouseButton::Left), true), RIGHT_UP);
        assert_eq!(flags(up(MouseButton::Right), true), LEFT_UP);
        assert_eq!(flags(up(MouseButton::Middle), true), MIDDLE_UP);
    }

    #[test]
    fn a_press_carries_its_point_and_a_release_does_not_move() {
        let at = OsPoint { x: 0.0, y: 10.0 };
        let button = MouseButton::Left;
        let down = synthesize(&InputEvent::MouseDown { button, at }, SCREEN, false);
        let (dx, dy) = absolute(at, SCREEN);
        assert_eq!(
            down,
            [Synthetic::Mouse {
                dx,
                dy,
                data: 0,
                flags: MOUSE_MOVE | ABSOLUTE | VIRTUAL_DESK | LEFT_DOWN
            }]
        );
        let up = synthesize(&InputEvent::MouseUp { button }, SCREEN, false);
        assert_eq!(
            up,
            [Synthetic::Mouse {
                dx: 0,
                dy: 0,
                data: 0,
                flags: LEFT_UP
            }]
        );
    }

    #[test]
    fn scrolling_down_and_right_turns_the_wheels_a_notch_at_a_time() {
        let sent = synthesize(&InputEvent::Scroll { dx: 1, dy: 2 }, SCREEN, false);
        let got: Vec<(i32, u32)> = sent
            .iter()
            .map(|s| match s {
                Synthetic::Mouse { data, flags, .. } => (*data, *flags),
                Synthetic::Key { .. } => panic!("a key"),
            })
            .collect();
        assert_eq!(got, [(-120, WHEEL), (-120, WHEEL), (120, HWHEEL)]);
        let up_left = synthesize(&InputEvent::Scroll { dx: -1, dy: -1 }, SCREEN, false);
        assert_eq!(up_left.len(), 2);
    }
}
