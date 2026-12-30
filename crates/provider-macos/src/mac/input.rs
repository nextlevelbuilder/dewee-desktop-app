//! Input events as CGEvents from the backend's private event source.

use crate::backend::{Flags, InputEvent, MouseButton};
use dewee_desktop_control::{OsPoint, ProviderError};
use objc2_core_foundation::{CFRetained, CGPoint};
use objc2_core_graphics::{
    CGEvent, CGEventField, CGEventFlags, CGEventSource, CGEventTapLocation, CGEventType,
    CGMouseButton, CGScrollEventUnit,
};

fn point(at: OsPoint) -> CGPoint {
    CGPoint::new(at.x, at.y)
}

/// The event types of a press and a release of `button`, and the button CoreGraphics
/// names.
fn button_types(button: MouseButton) -> (CGEventType, CGEventType, CGMouseButton) {
    match button {
        MouseButton::Left => (
            CGEventType::LeftMouseDown,
            CGEventType::LeftMouseUp,
            CGMouseButton::Left,
        ),
        MouseButton::Right => (
            CGEventType::RightMouseDown,
            CGEventType::RightMouseUp,
            CGMouseButton::Right,
        ),
        MouseButton::Middle => (
            CGEventType::OtherMouseDown,
            CGEventType::OtherMouseUp,
            CGMouseButton::Center,
        ),
    }
}

fn mouse(
    source: &CGEventSource,
    kind: CGEventType,
    at: OsPoint,
    button: CGMouseButton,
) -> Option<CFRetained<CGEvent>> {
    CGEvent::new_mouse_event(Some(source), kind, point(at), button)
}

fn key(source: &CGEventSource, code: u16, down: bool, flags: Flags) -> Option<CFRetained<CGEvent>> {
    let event = CGEvent::new_keyboard_event(Some(source), code, down)?;
    CGEvent::set_flags(Some(&event), CGEventFlags(flags.0));
    Some(event)
}

/// A key press, or release, that types `text` whatever the keyboard layout, with no
/// modifier, even one the person holds.
fn unicode(source: &CGEventSource, text: &[u16], down: bool) -> Option<CFRetained<CGEvent>> {
    let event = key(source, 0, down, Flags::default())?;
    // SAFETY: `text` is a live slice of UTF-16 units for the call, and the length passed
    // is its length; CoreGraphics copies the units into the event.
    unsafe { CGEvent::keyboard_set_unicode_string(Some(&event), text.len() as _, text.as_ptr()) };
    Some(event)
}

/// The CGEvents that make up `event`, in order.
fn events(source: &CGEventSource, event: &InputEvent) -> Option<Vec<CFRetained<CGEvent>>> {
    Some(match event {
        InputEvent::MouseMove { at } => {
            vec![mouse(
                source,
                CGEventType::MouseMoved,
                *at,
                CGMouseButton::Left,
            )?]
        }
        InputEvent::MouseDrag { at } => {
            vec![mouse(
                source,
                CGEventType::LeftMouseDragged,
                *at,
                CGMouseButton::Left,
            )?]
        }
        InputEvent::MouseDown {
            button,
            at,
            clicks,
            flags,
        }
        | InputEvent::MouseUp {
            button,
            at,
            clicks,
            flags,
        } => {
            let (down, up, cg_button) = button_types(*button);
            let kind = if matches!(event, InputEvent::MouseDown { .. }) {
                down
            } else {
                up
            };
            let e = mouse(source, kind, *at, cg_button)?;
            CGEvent::set_integer_value_field(
                Some(&e),
                CGEventField::MouseEventClickState,
                i64::from(*clicks),
            );
            CGEvent::set_flags(Some(&e), CGEventFlags(flags.0));
            vec![e]
        }
        // CoreGraphics scrolls up and left for positive values; the contract scrolls down
        // and right.
        InputEvent::Scroll { at, dx, dy } => {
            let e = CGEvent::new_scroll_wheel_event2(
                Some(source),
                CGScrollEventUnit::Line,
                2,
                dy.checked_neg()?,
                dx.checked_neg()?,
                0,
            )?;
            CGEvent::set_location(Some(&e), point(*at));
            vec![e]
        }
        InputEvent::KeyDown { code, flags } => vec![key(source, *code, true, *flags)?],
        InputEvent::KeyUp { code, flags } => vec![key(source, *code, false, *flags)?],
        InputEvent::Unicode { text } => {
            let units: Vec<u16> = text.encode_utf16().collect();
            vec![
                unicode(source, &units, true)?,
                unicode(source, &units, false)?,
            ]
        }
    })
}

/// Posts `event` from `source`: to process `to` only, or to the login session.
pub(super) fn post(
    source: &CGEventSource,
    event: &InputEvent,
    to: Option<i32>,
) -> Result<(), ProviderError> {
    // Nothing is posted unless every part of the event could be made.
    let events = events(source, event).ok_or(ProviderError::FailedAfterStart)?;
    for e in &events {
        match to {
            Some(pid) => CGEvent::post_to_pid(pid, Some(e)),
            None => CGEvent::post(CGEventTapLocation::SessionEventTap, Some(e)),
        }
    }
    Ok(())
}
