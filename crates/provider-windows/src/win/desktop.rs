//! Whether input can reach the person's own desktop: the desktop that receives input, the
//! session's lock state and the screen saver.

use crate::backend::Desktop;
use crate::state::desktop_state;
use windows::core::PWSTR;
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::RemoteDesktop::{
    WTSActive, WTSFreeMemory, WTSQuerySessionInformationW, WTSSessionInfoEx, WTSINFOEXW,
    WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK, WTS_SESSIONSTATE_UNLOCK,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS,
    DESKTOP_READOBJECTS, UOI_NAME,
};
use windows::Win32::UI::WindowsAndMessaging::{
    SystemParametersInfoW, SPI_GETSCREENSAVERRUNNING, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
};

/// The name of the desktop that receives input; `None` when it cannot be opened, as while
/// Windows shows a secure desktop.
fn input_desktop() -> Option<String> {
    // SAFETY: asks only to read the desktop's objects; the handle is closed below.
    let desktop =
        unsafe { OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) }.ok()?;
    let mut name = [0u16; 128];
    // SAFETY: the buffer is writable for the length in bytes passed.
    let read = unsafe {
        GetUserObjectInformationW(
            HANDLE(desktop.0),
            UOI_NAME,
            Some(name.as_mut_ptr().cast()),
            std::mem::size_of_val(&name) as u32,
            None,
        )
    };
    // SAFETY: the desktop opened above, closed once.
    let _ = unsafe { CloseDesktop(desktop) };
    read.ok()?;
    let end = name.iter().position(|&c| c == 0)?;
    Some(String::from_utf16_lossy(&name[..end]))
}

/// Whether this session is locked, and whether it is active; `None` for what Windows does
/// not say.
fn session() -> (Option<bool>, Option<bool>) {
    let mut buffer = PWSTR::null();
    let mut bytes = 0u32;
    // SAFETY: the current server (no handle) and session; on success the call sets
    // `buffer` to a block of `bytes` bytes that WTSFreeMemory frees.
    let queried = unsafe {
        WTSQuerySessionInformationW(
            None,
            WTS_CURRENT_SESSION,
            WTSSessionInfoEx,
            &mut buffer,
            &mut bytes,
        )
    };
    if queried.is_err() || buffer.is_null() {
        return (None, None);
    }
    let mut result = (None, None);
    if bytes as usize >= std::mem::size_of::<WTSINFOEXW>() {
        // SAFETY: the block holds a WTSINFOEXW for this information class, and is at least
        // its size; it is read unaligned and copied out.
        let info = unsafe { buffer.0.cast::<WTSINFOEXW>().read_unaligned() };
        if info.Level == 1 {
            // SAFETY: level 1 is the union's only member.
            let level = unsafe { info.Data.WTSInfoExLevel1 };
            let locked = match u32::try_from(level.SessionFlags) {
                Ok(WTS_SESSIONSTATE_LOCK) => Some(true),
                Ok(WTS_SESSIONSTATE_UNLOCK) => Some(false),
                _ => None,
            };
            result = (locked, Some(level.SessionState == WTSActive));
        }
    }
    // SAFETY: the block the query returned, freed once.
    unsafe { WTSFreeMemory(buffer.0.cast()) };
    result
}

fn screen_saver_running() -> bool {
    let mut running = windows::core::BOOL(0);
    // SAFETY: for SPI_GETSCREENSAVERRUNNING the pointer is a writable BOOL.
    let asked = unsafe {
        SystemParametersInfoW(
            SPI_GETSCREENSAVERRUNNING,
            0,
            Some((std::ptr::addr_of_mut!(running)).cast()),
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
        )
    };
    asked.is_err() || running.as_bool()
}

pub(super) fn state() -> Desktop {
    if screen_saver_running() {
        return Desktop::Locked;
    }
    let (locked, active) = session();
    desktop_state(input_desktop().as_deref(), locked, active)
}

pub(super) fn report() -> String {
    let (locked, active) = session();
    format!(
        "input desktop {:?}, locked {locked:?}, active {active:?}, screen saver {}",
        input_desktop(),
        screen_saver_running()
    )
}
