//! The clipboard's Unicode text. Writing needs a window that owns the clipboard, so each
//! write makes a message-only one.

use dewee_desktop_control::ProviderError;
use std::time::Duration;
use windows::core::w;
use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    SetClipboardData,
};
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE,
};
use windows::Win32::System::Ole::CF_UNICODETEXT;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DestroyWindow, HWND_MESSAGE, WINDOW_EX_STYLE, WINDOW_STYLE,
};

/// The most text read, in UTF-16 units. The contract refuses anything this long anyway, so
/// a longer clipboard is cut here instead of copied whole.
const MAX_UNITS: usize = 1 << 20;

/// The clipboard, open until dropped.
struct Open;

impl Open {
    fn new(owner: Option<HWND>) -> Result<Self, ProviderError> {
        // Another program may hold it for a moment.
        for _ in 0..20 {
            // SAFETY: `owner` is a window of this thread, or none.
            if unsafe { OpenClipboard(owner) }.is_ok() {
                return Ok(Self);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        Err(ProviderError::TargetGone)
    }
}

impl Drop for Open {
    fn drop(&mut self) {
        // SAFETY: opened by `new` on this thread.
        let _ = unsafe { CloseClipboard() };
    }
}

pub(super) fn read() -> Result<Option<String>, ProviderError> {
    let format = u32::from(CF_UNICODETEXT.0);
    let _open = Open::new(None)?;
    // SAFETY: a query on a format number.
    if unsafe { IsClipboardFormatAvailable(format) }.is_err() {
        return Ok(None);
    }
    // SAFETY: the clipboard is open; the handle stays the clipboard's.
    let data = unsafe { GetClipboardData(format) }.map_err(|_| ProviderError::TargetGone)?;
    let memory = HGLOBAL(data.0);
    // SAFETY: CF_UNICODETEXT data is a global memory block.
    let pointer = unsafe { GlobalLock(memory) };
    if pointer.is_null() {
        return Err(ProviderError::TargetGone);
    }
    // SAFETY: the size of the locked block.
    let units = (unsafe { GlobalSize(memory) } / 2).min(MAX_UNITS);
    // SAFETY: the block holds at least `units` u16 values and stays locked for this borrow.
    let text = unsafe { std::slice::from_raw_parts(pointer.cast::<u16>(), units) };
    // Up to the terminating NUL; the block may be larger than the text.
    let end = text.iter().position(|&c| c == 0).unwrap_or(text.len());
    let text = String::from_utf16_lossy(&text[..end]);
    // SAFETY: locked above. The call reports an error once the count reaches zero, which is
    // the normal case.
    let _ = unsafe { GlobalUnlock(memory) };
    Ok(Some(text))
}

/// A global block holding `text` as NUL-terminated UTF-16.
fn block(text: &str) -> Result<HGLOBAL, ProviderError> {
    let units: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
    // SAFETY: a moveable block of the text's size in bytes.
    let memory = unsafe { GlobalAlloc(GMEM_MOVEABLE, units.len() * 2) }
        .map_err(|_| ProviderError::TargetGone)?;
    // SAFETY: the block just allocated.
    let pointer = unsafe { GlobalLock(memory) };
    if pointer.is_null() {
        // SAFETY: still this function's block.
        let _ = unsafe { GlobalFree(Some(memory)) };
        return Err(ProviderError::TargetGone);
    }
    // SAFETY: the block holds `units.len()` u16 values and does not overlap the Vec.
    unsafe { std::ptr::copy_nonoverlapping(units.as_ptr(), pointer.cast::<u16>(), units.len()) };
    // SAFETY: locked above.
    let _ = unsafe { GlobalUnlock(memory) };
    Ok(memory)
}

pub(super) fn write(text: &str) -> Result<(), ProviderError> {
    // SAFETY: a message-only window of the system's "STATIC" class, destroyed below.
    let owner = unsafe {
        CreateWindowExW(
            WINDOW_EX_STYLE(0),
            w!("STATIC"),
            w!(""),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            Some(HWND_MESSAGE),
            None,
            None,
            None,
        )
    }
    .map_err(|_| ProviderError::TargetGone)?;
    let result = put(owner, text);
    // SAFETY: the window this function created on this thread.
    let _ = unsafe { DestroyWindow(owner) };
    result
}

fn put(owner: HWND, text: &str) -> Result<(), ProviderError> {
    let memory = block(text)?;
    let stored = Open::new(Some(owner)).and_then(|_open| {
        // SAFETY: the clipboard is open with `owner`.
        unsafe { EmptyClipboard() }.map_err(|_| ProviderError::TargetGone)?;
        // SAFETY: `memory` is a moveable block of NUL-terminated UTF-16; on success the
        // system owns it.
        unsafe { SetClipboardData(u32::from(CF_UNICODETEXT.0), Some(HANDLE(memory.0))) }
            .map(|_| ())
            // The old content is already gone.
            .map_err(|_| ProviderError::FailedAfterStart)
    });
    if stored.is_err() {
        // SAFETY: the clipboard did not take the block, so it is still this function's.
        let _ = unsafe { GlobalFree(Some(memory)) };
    }
    stored
}
