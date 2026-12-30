//! Input events through `SendInput`, each record tagged with the backend's own value.

use crate::backend::InputEvent;
use crate::synth::{synthesize, Synthetic, KEY_UNICODE};
use dewee_desktop_control::{Bounds, ProviderError};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    MapVirtualKeyW, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
    KEYBD_EVENT_FLAGS, MAPVK_VK_TO_VSC, MOUSEINPUT, MOUSE_EVENT_FLAGS, VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_SWAPBUTTON, SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN,
};

fn virtual_screen() -> Bounds {
    // SAFETY: GetSystemMetrics takes an index and has no precondition.
    let metric = |index| unsafe { GetSystemMetrics(index) };
    Bounds {
        x: i64::from(metric(SM_XVIRTUALSCREEN)),
        y: i64::from(metric(SM_YVIRTUALSCREEN)),
        width: u32::try_from(metric(SM_CXVIRTUALSCREEN)).unwrap_or(1),
        height: u32::try_from(metric(SM_CYVIRTUALSCREEN)).unwrap_or(1),
    }
}

fn record(synthetic: Synthetic, tag: usize) -> INPUT {
    match synthetic {
        Synthetic::Key { vk, scan, flags } => {
            let scan = if flags & KEY_UNICODE != 0 {
                scan
            } else {
                // SAFETY: a table lookup with no precondition.
                let code = unsafe { MapVirtualKeyW(u32::from(vk), MAPVK_VK_TO_VSC) };
                u16::try_from(code).unwrap_or(0)
            };
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(vk),
                        wScan: scan,
                        dwFlags: KEYBD_EVENT_FLAGS(flags),
                        time: 0,
                        dwExtraInfo: tag,
                    },
                },
            }
        }
        Synthetic::Mouse {
            dx,
            dy,
            data,
            flags,
        } => INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx,
                    dy,
                    // A negative wheel delta is passed as its two's complement.
                    mouseData: data as u32,
                    dwFlags: MOUSE_EVENT_FLAGS(flags),
                    time: 0,
                    dwExtraInfo: tag,
                },
            },
        },
    }
}

/// Sends one event with `tag` as its extra information, all its records in one call, so no
/// other input lands between them.
pub(super) fn send(event: &InputEvent, tag: usize) -> Result<(), ProviderError> {
    // SAFETY: as in `virtual_screen`.
    let swapped = unsafe { GetSystemMetrics(SM_SWAPBUTTON) } != 0;
    let records: Vec<INPUT> = synthesize(event, virtual_screen(), swapped)
        .into_iter()
        .map(|s| record(s, tag))
        .collect();
    if records.is_empty() {
        return Ok(());
    }
    let size =
        i32::try_from(std::mem::size_of::<INPUT>()).map_err(|_| ProviderError::TargetGone)?;
    // SAFETY: `records` is a slice of initialised INPUT records and `size` is the size of
    // one.
    let sent = unsafe { SendInput(&records, size) };
    match sent as usize {
        n if n == records.len() => Ok(()),
        // Blocked by another thread: nothing was inserted.
        0 => Err(ProviderError::TargetGone),
        _ => Err(ProviderError::FailedAfterStart),
    }
}

#[cfg(test)]
mod tests {
    use crate::synth as s;
    use windows::Win32::UI::Input::KeyboardAndMouse as k;

    #[test]
    fn the_portable_flags_are_those_of_the_sdk() {
        assert_eq!(s::KEY_EXTENDED, k::KEYEVENTF_EXTENDEDKEY.0);
        assert_eq!(s::KEY_UP, k::KEYEVENTF_KEYUP.0);
        assert_eq!(s::KEY_UNICODE, k::KEYEVENTF_UNICODE.0);
        assert_eq!(s::MOUSE_MOVE, k::MOUSEEVENTF_MOVE.0);
        assert_eq!(s::LEFT_DOWN, k::MOUSEEVENTF_LEFTDOWN.0);
        assert_eq!(s::LEFT_UP, k::MOUSEEVENTF_LEFTUP.0);
        assert_eq!(s::RIGHT_DOWN, k::MOUSEEVENTF_RIGHTDOWN.0);
        assert_eq!(s::RIGHT_UP, k::MOUSEEVENTF_RIGHTUP.0);
        assert_eq!(s::MIDDLE_DOWN, k::MOUSEEVENTF_MIDDLEDOWN.0);
        assert_eq!(s::MIDDLE_UP, k::MOUSEEVENTF_MIDDLEUP.0);
        assert_eq!(s::WHEEL, k::MOUSEEVENTF_WHEEL.0);
        assert_eq!(s::HWHEEL, k::MOUSEEVENTF_HWHEEL.0);
        assert_eq!(s::VIRTUAL_DESK, k::MOUSEEVENTF_VIRTUALDESK.0);
        assert_eq!(s::ABSOLUTE, k::MOUSEEVENTF_ABSOLUTE.0);
    }
}
