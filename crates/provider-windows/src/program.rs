//! Which programs `apps.open` may start. Nothing here calls the OS.

/// The command shells: console programs, but ones the person works in.
const SHELLS: &[&str] = &["cmd.exe", "powershell.exe", "pwsh.exe"];

/// The optional header's subsystem value of a program with windows of its own.
const GUI: u16 = 2;

/// The subsystem of the executable whose first bytes are `header`, `None` when they are not
/// those of one.
fn subsystem(header: &[u8]) -> Option<u16> {
    let word = |at: usize| {
        let bytes = header.get(at..at.checked_add(2)?)?;
        Some(u16::from_le_bytes([bytes[0], bytes[1]]))
    };
    if header.get(..2)? != b"MZ" {
        return None;
    }
    let pe = usize::from(word(0x3C)?) | usize::from(word(0x3E)?) << 16;
    if header.get(pe..pe.checked_add(4)?)? != b"PE\0\0" {
        return None;
    }
    // The signature, the 20-byte file header, then 68 bytes into the optional header, in
    // 32-bit and 64-bit programs alike.
    word(pe.checked_add(4 + 20 + 68)?)
}

/// True when the program `name`, whose file starts with `header`, may be started as an app:
/// one that opens windows of its own, or a command shell. Other console programs act at
/// once with no window to work in (`logoff.exe` signs the person out).
pub fn may_start(name: &str, header: &[u8]) -> bool {
    match subsystem(header) {
        Some(GUI) => true,
        Some(_) => SHELLS.iter().any(|shell| shell.eq_ignore_ascii_case(name)),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn executable(subsystem: u16) -> Vec<u8> {
        let mut bytes = vec![0; 0x200];
        bytes[..2].copy_from_slice(b"MZ");
        bytes[0x3C] = 0x80;
        bytes[0x80..0x84].copy_from_slice(b"PE\0\0");
        bytes[0x80 + 92..0x80 + 94].copy_from_slice(&subsystem.to_le_bytes());
        bytes
    }

    #[test]
    fn only_programs_with_windows_and_the_shells_are_apps() {
        assert!(may_start("notepad.exe", &executable(GUI)));
        assert!(!may_start("logoff.exe", &executable(3)));
        assert!(!may_start("shutdown.exe", &executable(3)));
        assert!(may_start("cmd.exe", &executable(3)));
        assert!(may_start("PowerShell.exe", &executable(3)));
    }

    #[test]
    fn what_is_not_an_executable_is_not_an_app() {
        assert!(!may_start("cmd.exe", b""));
        assert!(!may_start("cmd.exe", b"#!/bin/sh"));
        assert!(!may_start("notepad.exe", &executable(GUI)[..0x90]));
        let mut far = executable(GUI);
        far[0x3C..0x40].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(!may_start("notepad.exe", &far));
    }
}
