//! Processes: their names, start times and integrity levels, and starting an app without
//! ever asking for elevation.

use crate::program::may_start;
use dewee_desktop_control::{AppId, ProviderError};
use dewee_provider_shared::is_unbundled;
use std::collections::HashMap;
use std::ffi::c_void;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use windows::core::{Owned, PCWSTR, PWSTR};
use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_SUCCESS, FILETIME, HANDLE};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenElevationType,
    TokenElevationTypeFull, TokenIntegrityLevel, TOKEN_DUPLICATE, TOKEN_ELEVATION_TYPE,
    TOKEN_INFORMATION_CLASS, TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
use windows::Win32::System::Registry::{
    RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ,
};
use windows::Win32::System::SystemInformation::{GetSystemDirectoryW, GetWindowsDirectoryW};
use windows::Win32::System::Threading::{
    CreateProcessW, GetCurrentProcess, GetProcessTimes, OpenProcess, OpenProcessToken,
    CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_CONSOLE, CREATE_NEW_PROCESS_GROUP,
    CREATE_UNICODE_ENVIRONMENT, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
    STARTUPINFOW,
};

/// Every process's id, parent and executable file name, lower-cased. The snapshot names
/// processes this one may not open, such as those of UAC prompts.
pub(super) fn snapshot() -> HashMap<i32, (i32, String)> {
    let mut all = HashMap::new();
    // SAFETY: a snapshot of the process list; the handle is owned and closed on drop.
    let Ok(handle) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
        return all;
    };
    // SAFETY: a handle this function owns.
    let handle = unsafe { Owned::new(handle) };
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    // SAFETY: `entry` is writable and its dwSize is set.
    let mut more = unsafe { Process32FirstW(*handle, &mut entry) };
    while more.is_ok() {
        let end = entry
            .szExeFile
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(entry.szExeFile.len());
        let name = String::from_utf16_lossy(&entry.szExeFile[..end]).to_lowercase();
        if let (Ok(pid), Ok(parent)) = (
            i32::try_from(entry.th32ProcessID),
            i32::try_from(entry.th32ParentProcessID),
        ) {
            all.insert(pid, (parent, name));
        }
        // SAFETY: as for Process32FirstW.
        more = unsafe { Process32NextW(*handle, &mut entry) };
    }
    all
}

/// The Windows version (`10.0`) and build, where the registry says. The version APIs
/// answer an older one to a program without a matching manifest.
pub(super) fn os_version() -> (Option<String>, Option<String>) {
    let key = wide("SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion");
    let number = |name: &str| {
        let name = wide(name);
        let mut value = 0u32;
        let mut bytes = std::mem::size_of::<u32>() as u32;
        // SAFETY: both strings are NUL-terminated and the value is writable for `bytes`
        // bytes; RRF_RT_REG_DWORD allows only a number.
        let status = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                PCWSTR(key.as_ptr()),
                PCWSTR(name.as_ptr()),
                RRF_RT_REG_DWORD,
                None,
                Some((std::ptr::addr_of_mut!(value)).cast()),
                Some(&mut bytes),
            )
        };
        (status == ERROR_SUCCESS).then_some(value)
    };
    let text = |name: &str| {
        let name = wide(name);
        let mut value = [0u16; 32];
        let mut bytes = std::mem::size_of_val(&value) as u32;
        // SAFETY: as above, with a buffer of `bytes` bytes for a string.
        let status = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                PCWSTR(key.as_ptr()),
                PCWSTR(name.as_ptr()),
                RRF_RT_REG_SZ,
                None,
                Some(value.as_mut_ptr().cast()),
                Some(&mut bytes),
            )
        };
        let end = value.iter().position(|&c| c == 0)?;
        (status == ERROR_SUCCESS && end > 0).then(|| String::from_utf16_lossy(&value[..end]))
    };
    let version = number("CurrentMajorVersionNumber")
        .zip(number("CurrentMinorVersionNumber"))
        .map(|(major, minor)| format!("{major}.{minor}"));
    let build = text("CurrentBuildNumber").map(|build| match number("UBR") {
        Some(update) => format!("{build}.{update}"),
        None => build,
    });
    (version, build)
}

/// The process that started this one.
pub(super) fn parent_pid() -> Option<i32> {
    let own = i32::try_from(std::process::id()).ok()?;
    snapshot().get(&own).map(|(parent, _)| *parent)
}

fn open(pid: i32) -> Option<Owned<HANDLE>> {
    let pid = u32::try_from(pid).ok()?;
    // SAFETY: asks for the least access that reads a process's times and token; the handle
    // is owned and closed on drop.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    // SAFETY: a handle this function owns.
    Some(unsafe { Owned::new(handle) })
}

/// When process `pid` started, Unix seconds.
pub(super) fn started_secs(pid: i32) -> Option<u64> {
    let process = open(pid)?;
    let mut created = FILETIME::default();
    let (mut exited, mut kernel, mut user) = Default::default();
    // SAFETY: every out-parameter is a writable FILETIME.
    unsafe { GetProcessTimes(*process, &mut created, &mut exited, &mut kernel, &mut user) }.ok()?;
    let ticks = u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime);
    // FILETIME counts 100 ns from 1601.
    (ticks / 10_000_000).checked_sub(11_644_473_600)
}

/// Reads one fixed-size or variable token value of `process` into a buffer aligned for it.
fn token_info(process: HANDLE, class: TOKEN_INFORMATION_CLASS) -> Option<Vec<u64>> {
    let mut token = HANDLE::default();
    // SAFETY: `token` is a writable place for the handle, owned and closed below.
    unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }.ok()?;
    // SAFETY: a handle this function owns.
    let token = unsafe { Owned::new(token) };
    let mut buffer = vec![0u64; 32];
    let mut returned = 0u32;
    // SAFETY: the buffer is writable for the length in bytes passed.
    unsafe {
        GetTokenInformation(
            *token,
            class,
            Some(buffer.as_mut_ptr().cast()),
            (buffer.len() * 8) as u32,
            &mut returned,
        )
    }
    .ok()?;
    Some(buffer)
}

/// The integrity level of `process`, the last part of its mandatory label's SID.
fn integrity_of(process: HANDLE) -> Option<u32> {
    let buffer = token_info(process, TokenIntegrityLevel)?;
    // SAFETY: the buffer holds a TOKEN_MANDATORY_LABEL, is aligned for it, and the SID it
    // points to lies inside the buffer, which lives to the end of this function.
    unsafe {
        let label = &*buffer.as_ptr().cast::<TOKEN_MANDATORY_LABEL>();
        let count = GetSidSubAuthorityCount(label.Label.Sid);
        if count.is_null() || *count == 0 {
            return None;
        }
        let last = GetSidSubAuthority(label.Label.Sid, u32::from(*count) - 1);
        (!last.is_null()).then(|| *last)
    }
}

pub(super) fn own_integrity() -> Option<u32> {
    // SAFETY: the pseudo-handle of the calling process, which needs no closing.
    integrity_of(unsafe { GetCurrentProcess() })
}

/// Process `pid` runs above `own`, or that cannot be ruled out. Windows drops input sent up
/// an integrity level and says nothing, so such a window is never driven.
pub(super) fn above(pid: i32, own: Option<u32>) -> bool {
    let theirs = open(pid).and_then(|p| integrity_of(*p));
    match (theirs, own) {
        (Some(theirs), Some(own)) => theirs > own,
        _ => true,
    }
}

/// This process was elevated through UAC ("Run as administrator"), or that cannot be told.
pub(super) fn elevated_by_uac() -> bool {
    // SAFETY: the pseudo-handle of the calling process, which needs no closing.
    let Some(buffer) = token_info(unsafe { GetCurrentProcess() }, TokenElevationType) else {
        return true;
    };
    // SAFETY: the buffer holds a TOKEN_ELEVATION_TYPE and is aligned for it.
    let kind = unsafe { *buffer.as_ptr().cast::<TOKEN_ELEVATION_TYPE>() };
    kind == TokenElevationTypeFull
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

/// The default value of the app's `App Paths` key under `root`.
fn app_path(root: HKEY, name: &str) -> Option<PathBuf> {
    let key = wide(&format!(
        "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\{name}"
    ));
    let mut value = [0u16; 1024];
    let mut bytes = std::mem::size_of_val(&value) as u32;
    // SAFETY: the key name is NUL-terminated, the buffer is writable for `bytes` bytes, and
    // RRF_RT_REG_SZ allows only a string (an expandable one arrives expanded).
    let status = unsafe {
        RegGetValueW(
            root,
            PCWSTR(key.as_ptr()),
            PCWSTR::null(),
            RRF_RT_REG_SZ,
            None,
            Some(value.as_mut_ptr().cast()),
            Some(&mut bytes),
        )
    };
    if status != ERROR_SUCCESS {
        return None;
    }
    let end = value.iter().position(|&c| c == 0)?;
    let text = String::from_utf16_lossy(&value[..end]);
    Some(PathBuf::from(text.trim().trim_matches('"')))
}

fn system_folders() -> Vec<PathBuf> {
    let mut buffer = [0u16; 260];
    let mut out = Vec::new();
    // SAFETY: each call writes at most the slice's length and returns the length written.
    let system = unsafe { GetSystemDirectoryW(Some(&mut buffer)) } as usize;
    if system > 0 && system < buffer.len() {
        out.push(PathBuf::from(String::from_utf16_lossy(&buffer[..system])));
    }
    // SAFETY: as above.
    let windows = unsafe { GetWindowsDirectoryW(Some(&mut buffer)) } as usize;
    if windows > 0 && windows < buffer.len() {
        out.push(PathBuf::from(String::from_utf16_lossy(&buffer[..windows])));
    }
    out
}

/// Where the program `name` is installed: its `App Paths` entry, else the system folders.
/// The current directory and `PATH` are never searched.
fn program(name: &str) -> Option<PathBuf> {
    if !name.ends_with(".exe") {
        return None;
    }
    [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE]
        .into_iter()
        .filter_map(|root| app_path(root, name))
        .chain(system_folders().into_iter().map(|folder| folder.join(name)))
        .find(|path| path.is_absolute() && path.is_file())
}

/// The start of the file, where an executable says what kind of program it is.
fn header(path: &Path) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(4096)
        .read_to_end(&mut bytes)
        .ok()?;
    Some(bytes)
}

/// The environment Windows gives the person's own programs, built from their profile and
/// taking nothing from this process's.
struct Environment(*mut c_void);

impl Environment {
    fn of_the_person() -> Option<Self> {
        let mut token = HANDLE::default();
        // SAFETY: `token` is a writable place for the handle, owned and closed below; the
        // pseudo-handle of the calling process needs no closing.
        unsafe {
            OpenProcessToken(
                GetCurrentProcess(),
                TOKEN_QUERY | TOKEN_DUPLICATE,
                &mut token,
            )
        }
        .ok()?;
        // SAFETY: a handle this function owns.
        let token = unsafe { Owned::new(token) };
        let mut block = std::ptr::null_mut();
        // SAFETY: `block` is a writable place for the block's address, and the token is
        // open with the rights the call asks for.
        unsafe { CreateEnvironmentBlock(&mut block, Some(*token), false) }.ok()?;
        (!block.is_null()).then_some(Self(block))
    }
}

impl Drop for Environment {
    fn drop(&mut self) {
        // SAFETY: a block CreateEnvironmentBlock made, destroyed once.
        let _ = unsafe { DestroyEnvironmentBlock(self.0) };
    }
}

/// Starts the program at `path` with `arguments` after its quoted name, in `folder`, with
/// the person's own environment and none of this process's handles.
fn launch(path: &str, arguments: &str, folder: &str) -> Option<Owned<HANDLE>> {
    // Never this process's environment instead: an app an agent opened, such as a shell,
    // would show it to the agent.
    let environment = Environment::of_the_person()?;
    let program = wide(path);
    let mut command = wide(&format!("\"{path}\"{arguments}"));
    let folder = wide(folder);
    let startup = STARTUPINFOW {
        cb: std::mem::size_of::<STARTUPINFOW>() as u32,
        ..Default::default()
    };
    let mut started = PROCESS_INFORMATION::default();
    let flags = CREATE_NEW_CONSOLE | CREATE_NEW_PROCESS_GROUP | CREATE_UNICODE_ENVIRONMENT;
    let mut create = |flags| {
        // SAFETY: every string is NUL-terminated and lives through the call, the command
        // line is writable as CreateProcessW requires, the environment block is UTF-16 as
        // the flag says and lives through the call, and the structures are initialised.
        unsafe {
            CreateProcessW(
                PCWSTR(program.as_ptr()),
                Some(PWSTR(command.as_mut_ptr())),
                None,
                None,
                false,
                flags,
                Some(environment.0),
                PCWSTR(folder.as_ptr()),
                &startup,
                &mut started,
            )
        }
    };
    // The app is the person's, so it leaves the broker's job: ending the broker must not
    // close what an agent opened for them. A job that does not let it leave keeps it.
    match create(flags | CREATE_BREAKAWAY_FROM_JOB) {
        Err(e) if e.code() == ERROR_ACCESS_DENIED.to_hresult() => create(flags),
        created => created,
    }
    .ok()?;
    // SAFETY: the two handles of the new process, owned here and closed on drop.
    let (process, _thread) = unsafe { (Owned::new(started.hProcess), Owned::new(started.hThread)) };
    Some(process)
}

/// Starts the app, when [`may_start`] says it is one. `CreateProcessW` refuses a program that
/// needs elevation instead of showing a UAC prompt, and passes on none of this process's
/// handles, so the host's pipes stay the broker's alone.
pub(super) fn open_app(app: &AppId) -> Result<(), ProviderError> {
    if is_unbundled(app) {
        return Err(ProviderError::TargetGone);
    }
    let path = program(app.as_str()).ok_or(ProviderError::TargetGone)?;
    if !header(&path).is_some_and(|h| may_start(app.as_str(), &h)) {
        return Err(ProviderError::TargetGone);
    }
    let folder = path
        .parent()
        .and_then(Path::to_str)
        .ok_or(ProviderError::TargetGone)?;
    let path = path.to_str().ok_or(ProviderError::TargetGone)?;
    launch(path, "", folder)
        .map(drop)
        .ok_or(ProviderError::TargetGone)
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::WAIT_OBJECT_0;
    use windows::Win32::System::Threading::WaitForSingleObject;

    #[test]
    fn a_started_program_gets_the_persons_environment_not_this_process_s() {
        const MARKER: &str = "DEWEE_TEST_BROKER_ONLY";
        std::env::set_var(MARKER, "not for the app");
        let folder = std::env::temp_dir().join(format!("dewee-env-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let shell = system_folders()[0].join("cmd.exe");
        let folder_text = folder.to_str().unwrap();
        let process = launch(
            shell.to_str().unwrap(),
            " /d /c set > environment.txt",
            folder_text,
        )
        .expect("cmd.exe starts");
        // SAFETY: a process handle this test owns.
        let ended = unsafe { WaitForSingleObject(*process, 30_000) };
        assert_eq!(ended, WAIT_OBJECT_0);
        let written = std::fs::read(folder.join("environment.txt")).unwrap();
        let written = String::from_utf8_lossy(&written).to_ascii_uppercase();
        std::env::remove_var(MARKER);
        let _ = std::fs::remove_dir_all(&folder);
        assert!(!written.contains(MARKER), "{written}");
        // The person's own variables are there.
        for name in ["USERPROFILE=", "SYSTEMROOT=", "PATH="] {
            assert!(written.contains(name), "{name} missing: {written}");
        }
    }
}
