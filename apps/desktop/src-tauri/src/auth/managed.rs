//! The server an organization presets for this device, read by the native host from a
//! location only an administrator can write: the machine policy registry key on Windows,
//! the app's forced (managed) preferences on macOS, and a root-owned file on Linux. It
//! never comes from the WebView, a URL, a deep link or a file the person picks.
//!
//! The same four keys are read on every system (docs/DESKTOP-SIGN-IN.md, "Managed server"):
//! `ServerOrigin`, `ServerCertificatePin`, `AllowUserCertificateTrust` and `LockServer`.
//! A policy that is present but cannot be used fails closed: the device is locked with no
//! server it may use, and the problems go to the local log (`append_to_log`), so a typo can
//! never turn a lock off silently. `ManagedConfig::view` is what the sign-in screen
//! shows: the preset, the lock, or the administrator's message.

use std::collections::BTreeMap;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;

use super::issuer::Issuer;

/// The server's https origin.
pub const SERVER_ORIGIN: &str = "ServerOrigin";
/// 1 to 3 pins of a CA's key, separated by `;`. Each is `sha256/` and the base64 of the
/// SHA-256 of the CA's whole DER `SubjectPublicKeyInfo`; any one of them matching is enough.
pub const SERVER_CERTIFICATE_PIN: &str = "ServerCertificatePin";
/// Whether a person may set a narrowing pin for a server in the app (default: yes). A pin
/// only narrows what the system already trusts; nothing adds trust.
pub const ALLOW_USER_CERTIFICATE_TRUST: &str = "AllowUserCertificateTrust";
/// Whether the preset server is the only one this device signs in to (default: no).
pub const LOCK_SERVER: &str = "LockServer";
const KEYS: [&str; 4] = [
    SERVER_ORIGIN,
    SERVER_CERTIFICATE_PIN,
    ALLOW_USER_CERTIFICATE_TRUST,
    LOCK_SERVER,
];

/// A value as the OS source stores it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PolicyValue {
    Text(String),
    Number(i64),
    /// Windows stores flags as numbers (`REG_DWORD`).
    #[cfg_attr(target_os = "windows", allow(dead_code))]
    Flag(bool),
}

/// The SHA-256 of a CA's whole DER `SubjectPublicKeyInfo`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CertificatePin(pub [u8; 32]);

impl std::fmt::Display for CertificatePin {
    /// The pin as policies and the pin file write it: `sha256/` and the base64 hash.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "sha256/{}", STANDARD.encode(self.0))
    }
}

/// Most pins one value may hold: the current CA key and the keys it rotates to.
pub const MAX_PINS: usize = 3;
/// The app's log file, in its log folder (`PathResolver::app_log_dir`).
pub const LOG_FILE: &str = "desktop.log";
/// Most bytes kept in the log file before it starts again.
const MAX_LOG_BYTES: u64 = 64 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ManagedPolicy {
    /// The server's origin, as `Issuer::as_str` writes it.
    pub server: Option<String>,
    /// Empty, or 1 to `MAX_PINS` distinct pins.
    pub certificate_pins: Vec<CertificatePin>,
    pub allow_user_certificate_trust: bool,
    pub lock_server: bool,
}

/// Where a policy was read from, for the local log and the administrator's message.
pub type Source = &'static str;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ManagedConfig {
    /// No managed policy on this device.
    Absent,
    Set {
        source: Source,
        policy: ManagedPolicy,
    },
    /// A policy is present but cannot be used. It fails closed: no server is allowed.
    Invalid {
        source: Source,
        problems: Vec<String>,
    },
}

impl ManagedConfig {
    /// The configuration for what a source read: nothing, values, or why it could not be read.
    pub fn from_read(
        source: Source,
        read: Result<Option<BTreeMap<String, PolicyValue>>, String>,
    ) -> Self {
        match read {
            Ok(None) => Self::Absent,
            Ok(Some(values)) => match parse(&values) {
                Ok(Some(policy)) => Self::Set { source, policy },
                Ok(None) => Self::Absent,
                Err(problems) => Self::Invalid { source, problems },
            },
            Err(problem) => Self::Invalid {
                source,
                problems: vec![problem],
            },
        }
    }

    /// Whether this device may use `issuer`: sign in, switch to or restore an account
    /// there. A locked preset allows only its server, and a policy that cannot be used
    /// allows none.
    pub fn allows(&self, issuer: &Issuer) -> bool {
        match self {
            Self::Invalid { .. } => false,
            Self::Set {
                policy:
                    ManagedPolicy {
                        server: Some(server),
                        lock_server: true,
                        ..
                    },
                ..
            } => issuer.as_str() == server,
            _ => true,
        }
    }

    /// Whether this policy can refuse a server: a locked preset, or one that cannot be used.
    pub fn restricts(&self) -> bool {
        match self {
            Self::Absent => false,
            Self::Set { policy, .. } => policy.lock_server,
            Self::Invalid { .. } => true,
        }
    }

    /// What the WebView is told: the preset server and the lock, or why the policy cannot
    /// be used. It never holds a pin.
    pub fn view(&self) -> PolicyView {
        match self {
            Self::Absent => PolicyView::Absent,
            Self::Set { policy, .. } => PolicyView::Set {
                server: policy.server.as_deref().and_then(ServerPreset::new),
                locked: policy.lock_server,
            },
            Self::Invalid { source, problems } => PolicyView::Invalid {
                source: source.to_string(),
                problems: problems.clone(),
            },
        }
    }

    /// One line for the local log: which source supplied what, with no secret in it.
    pub fn describe(&self) -> String {
        match self {
            Self::Absent => "no managed server policy".into(),
            Self::Set { source, policy } => format!(
                "managed server policy from {source}: server {}, locked {}, certificate pins {}, user certificate trust {}",
                policy.server.as_deref().unwrap_or("none"),
                policy.lock_server,
                policy.certificate_pins.len(),
                if policy.allow_user_certificate_trust { "allowed" } else { "off" },
            ),
            Self::Invalid { source, problems } => format!(
                "managed server policy from {source} cannot be used, so no server is allowed: {}",
                problems.join("; ")
            ),
        }
    }
}

/// The managed policy as the sign-in screen shows it (`auth_managed_server`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum PolicyView {
    Absent,
    Set {
        server: Option<ServerPreset>,
        locked: bool,
    },
    /// Fails closed: no server is allowed. `problems` name settings, never their values'
    /// secrets (a pin is never repeated).
    Invalid {
        source: String,
        problems: Vec<String>,
    },
}

/// The preset server, with what the screen needs to select it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerPreset {
    /// The origin, as accounts store it.
    pub origin: String,
    /// The host and any port, as the person reads it.
    pub host: String,
    /// Whether it is this build's Dewee Cloud, so the screen selects Dewee Cloud.
    pub cloud: bool,
}

impl ServerPreset {
    fn new(origin: &str) -> Option<Self> {
        let issuer = Issuer::parse(origin).ok()?;
        let host = display_host(issuer.as_str().strip_prefix("https://")?);
        Some(Self {
            origin: issuer.as_str().to_string(),
            host,
            cloud: issuer.is_cloud(),
        })
    }
}

/// `host[:port]` as the person reads it: an internationalized name in Unicode rather than
/// punycode. A name that does not convert, and an IP address, stay as they are.
fn display_host(host_port: &str) -> String {
    // A bracketed IPv6 address has colons of its own; only a name can be punycode.
    if host_port.starts_with('[') {
        return host_port.to_string();
    }
    let (host, port) = match host_port.rsplit_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (host_port, None),
    };
    let (unicode, result) = idna::domain_to_unicode(host);
    let host = if result.is_ok() {
        unicode
    } else {
        host.to_string()
    };
    match port {
        Some(port) => format!("{host}:{port}"),
        None => host,
    }
}

/// The policy the values describe, `None` for no values, or every problem found.
pub fn parse(values: &BTreeMap<String, PolicyValue>) -> Result<Option<ManagedPolicy>, Vec<String>> {
    if values.is_empty() {
        return Ok(None);
    }
    let mut problems = Vec::new();
    for key in values.keys() {
        if !KEYS.contains(&key.as_str()) {
            problems.push(format!("unknown setting {key:?}"));
        }
    }
    let server = match values.get(SERVER_ORIGIN) {
        None => None,
        Some(PolicyValue::Text(raw)) => match server_origin(raw) {
            Ok(origin) => Some(origin),
            Err(problem) => {
                problems.push(format!("{SERVER_ORIGIN}: {problem}"));
                None
            }
        },
        Some(_) => {
            problems.push(format!("{SERVER_ORIGIN}: must be text"));
            None
        }
    };
    let certificate_pins = match values.get(SERVER_CERTIFICATE_PIN) {
        None => Vec::new(),
        Some(PolicyValue::Text(raw)) => certificate_pins(raw).unwrap_or_else(|problem| {
            problems.push(format!("{SERVER_CERTIFICATE_PIN}: {problem}"));
            Vec::new()
        }),
        Some(_) => {
            problems.push(format!("{SERVER_CERTIFICATE_PIN}: must be text"));
            Vec::new()
        }
    };
    let mut flag = |key: &str, default: bool| match values.get(key) {
        None => default,
        Some(PolicyValue::Flag(value)) => *value,
        Some(PolicyValue::Number(0)) => false,
        Some(PolicyValue::Number(1)) => true,
        Some(_) => {
            problems.push(format!("{key}: must be true or false (1 or 0)"));
            default
        }
    };
    let allow_user_certificate_trust = flag(ALLOW_USER_CERTIFICATE_TRUST, true);
    let lock_server = flag(LOCK_SERVER, false);
    let server_named = values.contains_key(SERVER_ORIGIN);
    if lock_server && !server_named {
        problems.push(format!("{LOCK_SERVER}: needs {SERVER_ORIGIN}"));
    }
    if values.contains_key(SERVER_CERTIFICATE_PIN) && !server_named {
        problems.push(format!("{SERVER_CERTIFICATE_PIN}: needs {SERVER_ORIGIN}"));
    }
    if !problems.is_empty() {
        return Err(problems);
    }
    Ok(Some(ManagedPolicy {
        server,
        certificate_pins,
        allow_user_certificate_trust,
        lock_server,
    }))
}

/// An https origin with nothing after the host and port, in the form accounts store it:
/// the host lowercased (a Unicode name in its ASCII form), the default port dropped.
fn server_origin(raw: &str) -> Result<String, String> {
    if raw != raw.trim() {
        return Err("has spaces around it".into());
    }
    Ok(Issuer::parse(raw)?.as_str().to_string())
}

/// 1 to `MAX_PINS` distinct pins separated by `;`, each `sha256/<base64 of 32 bytes>`.
pub(crate) fn certificate_pins(raw: &str) -> Result<Vec<CertificatePin>, String> {
    let mut pins = Vec::new();
    for entry in raw.split(';').map(str::trim) {
        if entry.is_empty() {
            return Err("an empty pin (each of 1 to 3 pins is separated by ;)".into());
        }
        // A base64 hash may itself start with `/`, so a well-formed pin is decoded first and
        // curl's form is only reported for a value that is not one.
        let hash = entry
            .strip_prefix("sha256/")
            .and_then(|b64| STANDARD.decode(b64).ok())
            .and_then(|hash| <[u8; 32]>::try_from(hash).ok());
        let Some(hash) = hash else {
            return Err(if entry.starts_with("sha256//") {
                "starts with sha256// (curl's form); a pin here is sha256/ with one slash and the hash of a CA's key".into()
            } else {
                "each pin must be sha256/ and the base64 of a 32-byte hash".into()
            });
        };
        let pin = CertificatePin(hash);
        if pins.contains(&pin) {
            return Err("names the same pin twice".into());
        }
        pins.push(pin);
    }
    if pins.len() > MAX_PINS {
        return Err(format!("holds {} pins; at most {MAX_PINS}", pins.len()));
    }
    Ok(pins)
}

/// The setting a registry value name refers to: registry names ignore case, so
/// `serverorigin` is `ServerOrigin`. A name that matches no setting is kept as it is.
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn canonical_name(name: &str) -> String {
    KEYS.iter()
        .find(|key| key.eq_ignore_ascii_case(name))
        .map_or_else(|| name.to_string(), |key| key.to_string())
}

/// Adds one line to the app's local log file, which a release build keeps (a Windows
/// release has no console, and an app opened from the Finder keeps no stderr). The line
/// is made one line, and the file starts again once it passes `MAX_LOG_BYTES`. A failed
/// write is returned for the caller to ignore: logging never stops the app.
pub fn append_to_log(file: &std::path::Path, line: &str) -> Result<(), String> {
    use std::io::Write;
    let line: String = line
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let full = std::fs::metadata(file).is_ok_and(|m| m.len() > MAX_LOG_BYTES);
    let mut out = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(!full)
        .truncate(full)
        .open(file)
        .map_err(|e| e.to_string())?;
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    writeln!(out, "{seconds} {line}").map_err(|e| e.to_string())
}

/// The managed policy on this device. `app_id` is the app's identifier, which names its
/// managed preferences on macOS.
pub fn read(app_id: &str) -> ManagedConfig {
    #[cfg(target_os = "windows")]
    {
        let _ = app_id;
        ManagedConfig::from_read(windows::SOURCE, windows::read())
    }
    #[cfg(target_os = "macos")]
    {
        ManagedConfig::from_read(macos::SOURCE, macos::read(app_id))
    }
    #[cfg(target_os = "linux")]
    {
        let _ = app_id;
        ManagedConfig::from_read(
            linux::SOURCE,
            linux::read(std::path::Path::new(linux::SOURCE)),
        )
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = app_id;
        ManagedConfig::Absent
    }
}

#[cfg(any(target_os = "linux", test))]
mod linux {
    use std::collections::BTreeMap;
    use std::path::Path;

    use super::PolicyValue;

    /// Owned by root and writable only by root, as are `/etc/dewee` and `/etc`.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    pub const SOURCE: &str = "/etc/dewee/desktop-policy.json";
    /// Whether a file or directory with this owner and mode could be changed by someone
    /// other than the administrator: an owner other than root, or write access for group
    /// or others.
    pub fn writable_by_others(owner_uid: u32, mode: u32) -> bool {
        owner_uid != 0 || mode & 0o022 != 0
    }

    /// Far more than four settings need. At most one byte more than this is read, and a
    /// larger file is refused.
    const MAX_BYTES: u64 = 64 * 1024;

    /// Owner and mode bits of a path, without following a final symlink.
    pub trait Inspect {
        /// `None` when nothing is there; `(is_symlink, is_file, owner, mode)` otherwise.
        fn inspect(&self, path: &Path) -> Result<Option<(bool, bool, u32, u32)>, String>;
        /// At most `limit` bytes from the start of the file.
        fn read(&self, path: &Path, limit: u64) -> Result<Vec<u8>, String>;
    }

    #[cfg(target_os = "linux")]
    pub struct System;

    #[cfg(target_os = "linux")]
    impl Inspect for System {
        fn inspect(&self, path: &Path) -> Result<Option<(bool, bool, u32, u32)>, String> {
            use std::os::unix::fs::MetadataExt;
            match std::fs::symlink_metadata(path) {
                Ok(m) => Ok(Some((
                    m.file_type().is_symlink(),
                    m.is_file(),
                    m.uid(),
                    m.mode(),
                ))),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(format!("{} cannot be read: {e}", path.display())),
            }
        }

        fn read(&self, path: &Path, limit: u64) -> Result<Vec<u8>, String> {
            use std::io::Read;
            let mut bytes = Vec::new();
            std::fs::File::open(path)
                .and_then(|file| file.take(limit).read_to_end(&mut bytes))
                .map_err(|e| format!("{} cannot be read: {e}", path.display()))?;
            Ok(bytes)
        }
    }

    #[cfg(target_os = "linux")]
    pub fn read(path: &Path) -> Result<Option<BTreeMap<String, PolicyValue>>, String> {
        read_with(&System, path)
    }

    /// The file's settings, or why they cannot be trusted or read. A file a person other
    /// than root could have written, or put there, is refused.
    pub fn read_with(
        fs: &impl Inspect,
        path: &Path,
    ) -> Result<Option<BTreeMap<String, PolicyValue>>, String> {
        let Some((symlink, file, owner, mode)) = fs.inspect(path)? else {
            return Ok(None);
        };
        if symlink || !file {
            return Err(format!("{} is not a regular file", path.display()));
        }
        let mut checked = Some(path);
        while let Some(at) = checked {
            let (owner, mode) = if at == path {
                (owner, mode)
            } else {
                match fs.inspect(at)? {
                    Some((false, _, owner, mode)) => (owner, mode),
                    _ => return Err(format!("{} is not a plain directory", at.display())),
                }
            };
            if writable_by_others(owner, mode) {
                return Err(format!(
                    "{} can be changed by someone other than root (owner {owner}, mode {:o})",
                    at.display(),
                    mode & 0o7777
                ));
            }
            checked = at.parent().filter(|p| !p.as_os_str().is_empty());
        }
        let bytes = fs.read(path, MAX_BYTES + 1)?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(format!(
                "{} is larger than {MAX_BYTES} bytes",
                path.display()
            ));
        }
        parse_json(&bytes).map(Some)
    }

    /// A JSON object of settings: text, whole numbers and true or false.
    pub fn parse_json(bytes: &[u8]) -> Result<BTreeMap<String, PolicyValue>, String> {
        let value: serde_json::Value =
            serde_json::from_slice(bytes).map_err(|e| format!("not valid JSON: {e}"))?;
        let serde_json::Value::Object(object) = value else {
            return Err("not a JSON object".into());
        };
        object
            .into_iter()
            .map(|(key, value)| {
                let value = match value {
                    serde_json::Value::String(text) => PolicyValue::Text(text),
                    serde_json::Value::Bool(flag) => PolicyValue::Flag(flag),
                    serde_json::Value::Number(n) => PolicyValue::Number(
                        n.as_i64()
                            .ok_or_else(|| format!("{key:?}: not a whole number"))?,
                    ),
                    _ => return Err(format!("{key:?}: must be text, a number or true or false")),
                };
                Ok((key, value))
            })
            .collect()
    }
}

#[cfg(target_os = "windows")]
mod windows {
    //! The machine policy key, through the registry functions in advapi32. Only
    //! administrators can write under `HKLM\SOFTWARE\Policies` by default; the per-user
    //! policy key (`HKCU`) is never read, since a person can write it. Value names ignore
    //! case, as the registry does. Only `REG_SZ` and `REG_DWORD` values are accepted; any
    //! other type (`REG_EXPAND_SZ`, `REG_MULTI_SZ`) makes the policy unusable.

    use std::collections::BTreeMap;
    use std::ffi::c_void;

    use super::{canonical_name, PolicyValue};

    pub const SOURCE: &str = r"HKLM\SOFTWARE\Policies\Dewee\Desktop";
    const SUBKEY: &str = r"SOFTWARE\Policies\Dewee\Desktop";

    type Hkey = *mut c_void;
    const HKEY_LOCAL_MACHINE: Hkey = 0x8000_0002_u32 as i32 as isize as Hkey;
    const KEY_READ: u32 = 0x2_0019;
    /// The 64-bit view, which group policy writes, also from a 32-bit build.
    const KEY_WOW64_64KEY: u32 = 0x0100;
    const ERROR_SUCCESS: i32 = 0;
    const ERROR_FILE_NOT_FOUND: i32 = 2;
    const ERROR_MORE_DATA: i32 = 234;
    const ERROR_NO_MORE_ITEMS: i32 = 259;
    const REG_SZ: u32 = 1;
    const REG_DWORD: u32 = 4;

    #[link(name = "advapi32")]
    extern "system" {
        fn RegOpenKeyExW(
            key: Hkey,
            subkey: *const u16,
            options: u32,
            sam: u32,
            result: *mut Hkey,
        ) -> i32;
        fn RegEnumValueW(
            key: Hkey,
            index: u32,
            name: *mut u16,
            name_len: *mut u32,
            reserved: *mut u32,
            kind: *mut u32,
            data: *mut u8,
            data_len: *mut u32,
        ) -> i32;
        fn RegCloseKey(key: Hkey) -> i32;
    }

    /// Closes the key however the read ends.
    struct Key(Hkey);

    impl Drop for Key {
        fn drop(&mut self) {
            // SAFETY: the handle came from a successful RegOpenKeyExW and is closed once.
            unsafe { RegCloseKey(self.0) };
        }
    }

    pub fn read() -> Result<Option<BTreeMap<String, PolicyValue>>, String> {
        let subkey: Vec<u16> = SUBKEY.encode_utf16().chain([0]).collect();
        let mut handle: Hkey = std::ptr::null_mut();
        // SAFETY: `subkey` is NUL-terminated UTF-16 that outlives the call, and `handle`
        // is a valid place for the opened key.
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_LOCAL_MACHINE,
                subkey.as_ptr(),
                0,
                KEY_READ | KEY_WOW64_64KEY,
                &mut handle,
            )
        };
        match status {
            ERROR_SUCCESS => {}
            ERROR_FILE_NOT_FOUND => return Ok(None),
            code => return Err(format!("{SOURCE} cannot be opened (error {code})")),
        }
        let key = Key(handle);
        let mut values = BTreeMap::new();
        for index in 0.. {
            // Value names are at most 16,383 characters; the data here is a short string.
            let mut name = vec![0u16; 16_384];
            let mut name_len = name.len() as u32;
            let mut data = vec![0u8; 4096];
            let mut data_len = data.len() as u32;
            let mut kind = 0u32;
            // SAFETY: every buffer is valid for the length passed with it, and the
            // lengths are updated in place by the call.
            let status = unsafe {
                RegEnumValueW(
                    key.0,
                    index,
                    name.as_mut_ptr(),
                    &mut name_len,
                    std::ptr::null_mut(),
                    &mut kind,
                    data.as_mut_ptr(),
                    &mut data_len,
                )
            };
            match status {
                ERROR_SUCCESS => {}
                ERROR_NO_MORE_ITEMS => break,
                ERROR_MORE_DATA => return Err(format!("a value under {SOURCE} is too long")),
                code => return Err(format!("{SOURCE} cannot be read (error {code})")),
            }
            let name = String::from_utf16(&name[..name_len as usize])
                .map_err(|_| format!("a value name under {SOURCE} is not valid text"))?;
            let value = match kind {
                REG_SZ => {
                    let units: Vec<u16> = data[..data_len as usize]
                        .chunks_exact(2)
                        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                        .take_while(|&unit| unit != 0)
                        .collect();
                    PolicyValue::Text(
                        String::from_utf16(&units)
                            .map_err(|_| format!("{name:?}: not valid text"))?,
                    )
                }
                REG_DWORD if data_len == 4 => PolicyValue::Number(
                    u32::from_le_bytes([data[0], data[1], data[2], data[3]]).into(),
                ),
                _ => return Err(format!("{name:?}: must be REG_SZ or REG_DWORD")),
            };
            values.insert(canonical_name(&name), value);
        }
        Ok(Some(values))
    }
}

#[cfg(target_os = "macos")]
mod macos {
    //! The app's forced preferences: values a configuration profile (MDM) sets, which
    //! CoreFoundation reports as forced. A value the person set with `defaults` is not
    //! forced and is never read.
    //!
    //! CoreFoundation answers only for keys it is asked about, so a misspelt key would go
    //! unseen. The managed preferences files a profile leaves are therefore also listed:
    //! for this device (`/Library/Managed Preferences/<app>.plist`) and for this account
    //! (`/Library/Managed Preferences/<account>/<app>.plist`). A key there that is not one
    //! of the settings is reported, so the policy cannot be used and fails closed. Values are read only through
    //! the forced lookup; a known key in a file that CoreFoundation does not report as forced
    //! is not read.

    use std::collections::BTreeMap;
    use std::ffi::{c_char, c_void, CStr};

    use super::{PolicyValue, KEYS};

    const MANAGED: &str = "/Library/Managed Preferences";

    pub const SOURCE: &str = "managed preferences (configuration profile)";

    type CFTypeRef = *const c_void;
    type CFStringRef = *const c_void;
    const UTF8: u32 = 0x0800_0100;
    const SINT64: isize = 4;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithBytes(
            alloc: CFTypeRef,
            bytes: *const u8,
            len: isize,
            encoding: u32,
            external: u8,
        ) -> CFStringRef;
        fn CFPreferencesAppValueIsForced(key: CFStringRef, app: CFStringRef) -> u8;
        fn CFPreferencesCopyAppValue(key: CFStringRef, app: CFStringRef) -> CFTypeRef;
        fn CFGetTypeID(value: CFTypeRef) -> usize;
        fn CFStringGetTypeID() -> usize;
        fn CFBooleanGetTypeID() -> usize;
        fn CFNumberGetTypeID() -> usize;
        fn CFStringGetLength(value: CFStringRef) -> isize;
        fn CFStringGetMaximumSizeForEncoding(len: isize, encoding: u32) -> isize;
        fn CFStringGetCString(
            value: CFStringRef,
            buffer: *mut u8,
            size: isize,
            encoding: u32,
        ) -> u8;
        fn CFBooleanGetValue(value: CFTypeRef) -> u8;
        fn CFNumberGetValue(value: CFTypeRef, kind: isize, out: *mut c_void) -> u8;
        fn CFDataCreate(alloc: CFTypeRef, bytes: *const u8, len: isize) -> CFTypeRef;
        fn CFPropertyListCreateWithData(
            alloc: CFTypeRef,
            data: CFTypeRef,
            options: usize,
            format: *mut isize,
            error: *mut CFTypeRef,
        ) -> CFTypeRef;
        fn CFDictionaryGetTypeID() -> usize;
        fn CFDictionaryGetCount(dict: CFTypeRef) -> isize;
        fn CFDictionaryGetKeysAndValues(
            dict: CFTypeRef,
            keys: *mut CFTypeRef,
            values: *mut CFTypeRef,
        );
        fn CFRelease(value: CFTypeRef);
    }

    extern "C" {
        fn geteuid() -> u32;
        /// Returns a `struct passwd *`; its first field is `char *pw_name`.
        fn getpwuid(uid: u32) -> *const *const c_char;
    }

    /// This process's account name, for its own managed preferences folder.
    fn account_name() -> Option<String> {
        // SAFETY: getpwuid returns null or a pointer to a static `struct passwd`, whose first
        // field is the NUL-terminated account name; it is copied before any other call.
        unsafe {
            let entry = getpwuid(geteuid());
            if entry.is_null() || (*entry).is_null() {
                return None;
            }
            CStr::from_ptr(*entry).to_str().ok().map(str::to_string)
        }
    }

    /// The keys of one managed preferences file: `None` when there is no file.
    fn file_keys(path: &str) -> Result<Option<Vec<String>>, String> {
        let bytes = match std::fs::read(path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("{path} cannot be read: {e}")),
        };
        let unreadable = || format!("{path} is not a valid property list");
        // SAFETY: the bytes outlive the CFData call, which copies them; every object
        // created here is owned and released by `Owned`; the dictionary is checked to be one
        // before it is read, and the key buffer holds exactly `count` entries.
        unsafe {
            let data = Owned(CFDataCreate(
                std::ptr::null(),
                bytes.as_ptr(),
                isize::try_from(bytes.len()).map_err(|_| unreadable())?,
            ));
            if data.0.is_null() {
                return Err(unreadable());
            }
            let list = Owned(CFPropertyListCreateWithData(
                std::ptr::null(),
                data.0,
                0,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            ));
            if list.0.is_null() || CFGetTypeID(list.0) != CFDictionaryGetTypeID() {
                return Err(unreadable());
            }
            let count = usize::try_from(CFDictionaryGetCount(list.0)).map_err(|_| unreadable())?;
            let mut keys: Vec<CFTypeRef> = vec![std::ptr::null(); count];
            CFDictionaryGetKeysAndValues(list.0, keys.as_mut_ptr(), std::ptr::null_mut());
            keys.into_iter()
                .map(|key| match to_value(key) {
                    Some(PolicyValue::Text(name)) => Ok(name),
                    _ => Err(format!("{path} has a key that is not text")),
                })
                .collect::<Result<Vec<_>, _>>()
                .map(Some)
        }
    }

    /// An owned CoreFoundation object, released once.
    struct Owned(CFTypeRef);

    impl Drop for Owned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: the object came from a Create or Copy call, so this reference is ours.
                unsafe { CFRelease(self.0) };
            }
        }
    }

    fn cf_string(text: &str) -> Owned {
        // SAFETY: the bytes are valid UTF-8 for the length given; CF copies them.
        Owned(unsafe {
            CFStringCreateWithBytes(
                std::ptr::null(),
                text.as_ptr(),
                text.len() as isize,
                UTF8,
                0,
            )
        })
    }

    fn to_value(value: CFTypeRef) -> Option<PolicyValue> {
        // SAFETY: `value` is a live CF object owned by the caller; each accessor matches
        // the type id checked first, and every buffer is sized for what it receives.
        unsafe {
            let kind = CFGetTypeID(value);
            if kind == CFStringGetTypeID() {
                let size = CFStringGetMaximumSizeForEncoding(CFStringGetLength(value), UTF8) + 1;
                let mut buffer = vec![0u8; usize::try_from(size).ok()?];
                if CFStringGetCString(value, buffer.as_mut_ptr(), size, UTF8) == 0 {
                    return None;
                }
                let end = buffer.iter().position(|&b| b == 0)?;
                String::from_utf8(buffer[..end].to_vec())
                    .ok()
                    .map(PolicyValue::Text)
            } else if kind == CFBooleanGetTypeID() {
                Some(PolicyValue::Flag(CFBooleanGetValue(value) != 0))
            } else if kind == CFNumberGetTypeID() {
                let mut number = 0i64;
                (CFNumberGetValue(value, SINT64, (&mut number as *mut i64).cast()) != 0)
                    .then_some(PolicyValue::Number(number))
            } else {
                None
            }
        }
    }

    pub fn read(app_id: &str) -> Result<Option<BTreeMap<String, PolicyValue>>, String> {
        let app = cf_string(app_id);
        if app.0.is_null() {
            return Err("the app identifier is not valid text".into());
        }
        let mut values = BTreeMap::new();
        for key in KEYS {
            let name = cf_string(key);
            // SAFETY: both strings are live CF objects for the duration of these calls.
            let forced = unsafe { CFPreferencesAppValueIsForced(name.0, app.0) } != 0;
            if !forced {
                continue;
            }
            // SAFETY: as above; the copy is owned and released by `Owned`.
            let value = Owned(unsafe { CFPreferencesCopyAppValue(name.0, app.0) });
            if value.0.is_null() {
                continue;
            }
            let value = to_value(value.0)
                .ok_or_else(|| format!("{key}: must be text, a number or a boolean"))?;
            values.insert(key.to_string(), value);
        }
        let mut files = vec![format!("{MANAGED}/{app_id}.plist")];
        if let Some(account) = account_name() {
            files.push(format!("{MANAGED}/{account}/{app_id}.plist"));
        }
        for file in files {
            for key in file_keys(&file)?.unwrap_or_default() {
                if !KEYS.contains(&key.as_str()) {
                    // Recorded with no value, so the policy reports it as unknown.
                    values.insert(key, PolicyValue::Text(String::new()));
                }
            }
        }
        Ok((!values.is_empty()).then_some(values))
    }
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, HashMap};
    use std::path::{Path, PathBuf};

    use super::linux::{parse_json, read_with, writable_by_others, Inspect};
    use super::*;

    const ORIGIN: &str = "https://chat.example.com";
    const PIN: &str = "sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    /// 32 bytes of 1, the next key in a rotation.
    const NEXT_PIN: &str = "sha256/AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";

    fn values(pairs: &[(&str, PolicyValue)]) -> BTreeMap<String, PolicyValue> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect()
    }
    fn text(value: &str) -> PolicyValue {
        PolicyValue::Text(value.into())
    }
    fn issuer(origin: &str) -> Issuer {
        Issuer::parse(origin).unwrap()
    }

    #[test]
    fn an_internationalized_preset_is_shown_in_unicode_and_stored_in_punycode() {
        let preset = ServerPreset::new("https://Bücher.example:8443").unwrap();
        assert_eq!(preset.origin, "https://xn--bcher-kva.example:8443");
        assert_eq!(preset.host, "bücher.example:8443");
        let preset = ServerPreset::new("https://xn--bcher-kva.example").unwrap();
        assert_eq!(preset.host, "bücher.example");
        // Plain names and addresses are unchanged.
        assert_eq!(display_host("chat.example.com"), "chat.example.com");
        assert_eq!(display_host("10.0.0.5:8443"), "10.0.0.5:8443");
        assert_eq!(display_host("[::1]:8443"), "[::1]:8443");
    }

    #[test]
    fn the_screen_sees_the_preset_and_lock_but_never_a_pin() {
        let locked = ManagedConfig::from_read(
            "test",
            Ok(Some(values(&[
                (SERVER_ORIGIN, text("https://Chat.Example.com:8443")),
                (SERVER_CERTIFICATE_PIN, text(&format!("{PIN};{NEXT_PIN}"))),
                (LOCK_SERVER, PolicyValue::Flag(true)),
            ]))),
        );
        assert!(locked.restricts());
        let view = locked.view();
        assert_eq!(
            view,
            PolicyView::Set {
                server: Some(ServerPreset {
                    origin: "https://chat.example.com:8443".into(),
                    host: "chat.example.com:8443".into(),
                    cloud: false,
                }),
                locked: true,
            }
        );
        let json = serde_json::to_string(&view).unwrap();
        assert_eq!(
            json,
            r#"{"state":"set","server":{"origin":"https://chat.example.com:8443","host":"chat.example.com:8443","cloud":false},"locked":true}"#
        );
        for pin in [PIN, NEXT_PIN] {
            let hash = pin.trim_start_matches("sha256/");
            assert!(!json.contains(hash), "no pin in {json}");
        }

        let unlocked =
            ManagedConfig::from_read("test", Ok(Some(values(&[(SERVER_ORIGIN, text(ORIGIN))]))));
        assert!(!unlocked.restricts());
        assert!(matches!(
            unlocked.view(),
            PolicyView::Set {
                server: Some(_),
                locked: false
            }
        ));

        // This build's Dewee Cloud is selected as Dewee Cloud.
        let cloud = ManagedConfig::from_read(
            "test",
            Ok(Some(values(&[(
                SERVER_ORIGIN,
                text(crate::auth::issuer::CLOUD_ISSUER),
            )]))),
        );
        assert!(matches!(
            cloud.view(),
            PolicyView::Set {
                server: Some(ServerPreset { cloud: true, .. }),
                ..
            }
        ));

        assert!(!ManagedConfig::Absent.restricts());
        assert_eq!(
            serde_json::to_string(&ManagedConfig::Absent.view()).unwrap(),
            r#"{"state":"absent"}"#
        );
    }

    #[test]
    fn the_screen_sees_why_a_policy_cannot_be_used() {
        let invalid = ManagedConfig::from_read(
            "HKLM\\SOFTWARE\\Policies\\Dewee\\Desktop",
            Ok(Some(values(&[
                (SERVER_ORIGIN, text(ORIGIN)),
                (SERVER_CERTIFICATE_PIN, text(&format!("{PIN};{PIN}"))),
                ("LockSever", PolicyValue::Number(1)),
            ]))),
        );
        assert!(invalid.restricts());
        let json = serde_json::to_string(&invalid.view()).unwrap();
        // No lone brace in a pattern: tests/capabilities.rs finds test modules by braces.
        assert!(json.contains(r#""state":"invalid""#), "{json}");
        assert!(json.contains(r#""source":"HKLM\\SOFTWARE"#), "{json}");
        assert!(json.contains(r#"unknown setting \"LockSever\""#), "{json}");
        assert!(json.contains("names the same pin twice"), "{json}");
        assert!(
            !json.contains(PIN.trim_start_matches("sha256/")),
            "no pin in {json}"
        );
    }

    #[test]
    fn reads_every_setting() {
        let policy = parse(&values(&[
            (SERVER_ORIGIN, text(ORIGIN)),
            (SERVER_CERTIFICATE_PIN, text(PIN)),
            (ALLOW_USER_CERTIFICATE_TRUST, PolicyValue::Number(0)),
            (LOCK_SERVER, PolicyValue::Flag(true)),
        ]))
        .unwrap()
        .unwrap();
        assert_eq!(
            policy,
            ManagedPolicy {
                server: Some(ORIGIN.into()),
                certificate_pins: vec![CertificatePin([0; 32])],
                allow_user_certificate_trust: false,
                lock_server: true,
            }
        );
        // A host in capitals, the default port or a Unicode name is the same origin.
        for same in ["https://Chat.Example.COM", "https://chat.example.com:443"] {
            let policy = parse(&values(&[(SERVER_ORIGIN, text(same))]));
            assert_eq!(
                policy.unwrap().unwrap().server.as_deref(),
                Some(ORIGIN),
                "{same}"
            );
        }
        let unicode = parse(&values(&[(SERVER_ORIGIN, text("https://bücher.example"))]));
        assert_eq!(
            unicode.unwrap().unwrap().server.as_deref(),
            Some("https://xn--bcher-kva.example")
        );
        // A trailing slash names the same origin.
        let slash = parse(&values(&[(
            SERVER_ORIGIN,
            text("https://chat.example.com/"),
        )]));
        assert_eq!(slash.unwrap().unwrap().server.as_deref(), Some(ORIGIN));
    }

    #[test]
    fn defaults_leave_trust_on_and_the_server_unlocked() {
        let policy = parse(&values(&[(SERVER_ORIGIN, text(ORIGIN))]))
            .unwrap()
            .unwrap();
        assert!(policy.allow_user_certificate_trust);
        assert!(!policy.lock_server);
        assert!(policy.certificate_pins.is_empty());
        assert_eq!(parse(&BTreeMap::new()), Ok(None));
    }

    #[test]
    fn a_value_that_cannot_be_used_fails_closed_and_says_why() {
        for (bad, says) in [
            (
                values(&[(SERVER_ORIGIN, text("http://chat.example.com"))]),
                "https",
            ),
            (
                values(&[(SERVER_ORIGIN, text("https://chat.example.com/app"))]),
                "origin",
            ),
            (
                values(&[(SERVER_ORIGIN, text(" https://chat.example.com"))]),
                "spaces",
            ),
            (
                values(&[(SERVER_ORIGIN, text("https://user@chat.example.com"))]),
                "invalid",
            ),
            (
                values(&[(SERVER_ORIGIN, PolicyValue::Number(1))]),
                "must be text",
            ),
            (
                values(&[
                    (SERVER_ORIGIN, text(ORIGIN)),
                    (SERVER_CERTIFICATE_PIN, text("sha1/AAAA")),
                ]),
                "sha256",
            ),
            (
                values(&[
                    (SERVER_ORIGIN, text(ORIGIN)),
                    (SERVER_CERTIFICATE_PIN, text("sha256/AAAA")),
                ]),
                "32-byte",
            ),
            (
                values(&[
                    (SERVER_ORIGIN, text(ORIGIN)),
                    (LOCK_SERVER, PolicyValue::Number(2)),
                ]),
                "true or false",
            ),
            (
                values(&[(SERVER_ORIGIN, text(ORIGIN)), (LOCK_SERVER, text("yes"))]),
                "true or false",
            ),
            (
                values(&[(LOCK_SERVER, PolicyValue::Flag(true))]),
                "needs ServerOrigin",
            ),
            (
                values(&[(SERVER_CERTIFICATE_PIN, text(PIN))]),
                "needs ServerOrigin",
            ),
            (
                values(&[(SERVER_ORIGIN, text(ORIGIN)), ("ServerOrign", text(ORIGIN))]),
                "unknown setting",
            ),
            (
                values(&[
                    (SERVER_ORIGIN, text(ORIGIN)),
                    (
                        SERVER_CERTIFICATE_PIN,
                        text(&PIN.replace("sha256/", "sha256//")),
                    ),
                ]),
                "curl's form",
            ),
            (
                values(&[
                    (SERVER_ORIGIN, text(ORIGIN)),
                    (SERVER_CERTIFICATE_PIN, text(&format!("{PIN};{PIN}"))),
                ]),
                "same pin twice",
            ),
            (
                values(&[
                    (SERVER_ORIGIN, text(ORIGIN)),
                    (SERVER_CERTIFICATE_PIN, text(&format!("{PIN};"))),
                ]),
                "empty pin",
            ),
            (
                values(&[
                    (SERVER_ORIGIN, text(ORIGIN)),
                    (SERVER_CERTIFICATE_PIN, text("")),
                ]),
                "empty pin",
            ),
            (
                values(&[
                    (SERVER_ORIGIN, text(ORIGIN)),
                    (
                        SERVER_CERTIFICATE_PIN,
                        text(&format!(
                            "{PIN};{NEXT_PIN};{};{}",
                            "sha256/AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=",
                            "sha256/AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM="
                        )),
                    ),
                ]),
                "at most 3",
            ),
        ] {
            let problems = parse(&bad).unwrap_err();
            assert!(
                problems.iter().any(|p| p.contains(says)),
                "{bad:?}: {problems:?}"
            );
            let config = ManagedConfig::from_read("test", Ok(Some(bad)));
            assert!(
                matches!(config, ManagedConfig::Invalid { .. }),
                "{config:?}"
            );
            // A policy that cannot be used fails closed: no server, not even its own.
            assert!(!config.allows(&issuer("https://other.example.com")));
            assert!(!config.allows(&issuer(ORIGIN)));
        }
    }

    #[test]
    fn a_pin_set_holds_one_to_three_distinct_pins_in_order() {
        let read = |pins: &str| {
            parse(&values(&[
                (SERVER_ORIGIN, text(ORIGIN)),
                (SERVER_CERTIFICATE_PIN, text(pins)),
            ]))
            .map(|policy| policy.unwrap().certificate_pins)
        };
        assert_eq!(read(PIN), Ok(vec![CertificatePin([0; 32])]));
        // A hash whose base64 starts with `/` reads as a pin, not as curl's form.
        let slash = format!("sha256/{}", STANDARD.encode([0xff; 32]));
        assert_eq!(read(&slash), Ok(vec![CertificatePin([0xff; 32])]));
        assert_eq!(
            read(&format!(" {PIN} ; {NEXT_PIN} ")),
            Ok(vec![CertificatePin([0; 32]), CertificatePin([1; 32])])
        );
        let three = format!("{PIN};{NEXT_PIN};sha256/AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=");
        assert_eq!(read(&three).unwrap().len(), MAX_PINS);
    }

    #[test]
    fn registry_names_ignore_case() {
        assert_eq!(canonical_name("serverorigin"), SERVER_ORIGIN);
        assert_eq!(canonical_name("LOCKSERVER"), LOCK_SERVER);
        assert_eq!(canonical_name("LockSever"), "LockSever");
    }

    #[test]
    fn the_log_file_keeps_one_line_per_entry_and_starts_again_when_full() {
        let dir = std::env::temp_dir().join(format!(
            "dewee-managed-log-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let file = dir.join("logs").join("desktop.log");
        append_to_log(&file, "first").unwrap();
        append_to_log(&file, "second\nline").unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2, "{text}");
        assert!(
            lines[0].ends_with(" first") && lines[1].ends_with(" second line"),
            "{text}"
        );
        std::fs::write(&file, vec![b'x'; MAX_LOG_BYTES as usize + 1]).unwrap();
        append_to_log(&file, "after").unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        assert_eq!(text.lines().count(), 1, "the full file starts again");
        assert!(text.trim_end().ends_with(" after"));
        // A folder that cannot be made is an error to ignore, not a panic.
        let blocked = dir.join("a-file");
        std::fs::write(&blocked, b"").unwrap();
        assert!(append_to_log(&blocked.join("desktop.log"), "x").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_locked_preset_allows_only_its_server() {
        let locked = ManagedConfig::from_read(
            "test",
            Ok(Some(values(&[
                (SERVER_ORIGIN, text(ORIGIN)),
                (LOCK_SERVER, PolicyValue::Number(1)),
            ]))),
        );
        assert!(locked.allows(&issuer(ORIGIN)));
        assert!(locked.allows(&issuer("https://chat.example.com/")));
        assert!(!locked.allows(&issuer("https://other.example.com")));
        assert!(!locked.allows(&issuer("https://chat.example.com:8443")));
        assert!(!locked.allows(&issuer(super::super::issuer::CLOUD_ISSUER)));
        // Unlocked, the preset is only where sign-in starts.
        let unlocked =
            ManagedConfig::from_read("test", Ok(Some(values(&[(SERVER_ORIGIN, text(ORIGIN))]))));
        assert!(unlocked.allows(&issuer("https://other.example.com")));
        assert!(ManagedConfig::Absent.allows(&issuer("https://other.example.com")));
        let unusable = ManagedConfig::Invalid {
            source: "test",
            problems: vec!["unknown setting".into()],
        };
        assert!(!unusable.allows(&issuer(ORIGIN)));
        assert!(!unusable.allows(&issuer(super::super::issuer::CLOUD_ISSUER)));
    }

    #[test]
    fn an_unreadable_source_is_reported_and_fails_closed() {
        let config = ManagedConfig::from_read("test", Err("cannot be opened".into()));
        assert_eq!(
            config,
            ManagedConfig::Invalid {
                source: "test",
                problems: vec!["cannot be opened".into()]
            }
        );
        assert!(config
            .describe()
            .contains("cannot be used, so no server is allowed: cannot be opened"));
        assert!(!config.allows(&issuer("https://other.example.com")));
        assert_eq!(
            ManagedConfig::from_read("test", Ok(None)),
            ManagedConfig::Absent
        );
    }

    #[test]
    fn the_log_line_names_the_source_and_holds_no_pin() {
        let config = ManagedConfig::from_read(
            "a source",
            Ok(Some(values(&[
                (SERVER_ORIGIN, text(ORIGIN)),
                (SERVER_CERTIFICATE_PIN, text(PIN)),
            ]))),
        );
        let line = config.describe();
        assert!(
            line.contains("from a source")
                && line.contains(ORIGIN)
                && line.contains("certificate pins 1"),
            "{line}"
        );
        assert!(!line.contains("AAAA"), "{line}");
    }

    #[test]
    fn only_root_may_be_able_to_write_a_policy() {
        assert!(!writable_by_others(0, 0o100644));
        assert!(!writable_by_others(0, 0o40755));
        assert!(writable_by_others(1000, 0o100644), "owned by a person");
        assert!(writable_by_others(0, 0o100664), "group-writable");
        assert!(writable_by_others(0, 0o100646), "writable by anyone");
        assert!(
            writable_by_others(0, 0o40777),
            "a directory anyone can write"
        );
    }

    /// A file system of paths with owner and mode.
    struct Fake {
        entries: HashMap<PathBuf, (bool, bool, u32, u32)>,
        body: Vec<u8>,
        /// The most bytes the reader asked for.
        asked: std::cell::Cell<u64>,
    }

    impl Fake {
        fn new(body: &str) -> Self {
            let mut entries = HashMap::new();
            entries.insert(PathBuf::from("/"), (false, false, 0, 0o40755));
            entries.insert(PathBuf::from("/etc"), (false, false, 0, 0o40755));
            entries.insert(PathBuf::from("/etc/dewee"), (false, false, 0, 0o40755));
            entries.insert(PathBuf::from(FILE), (false, true, 0, 0o100644));
            Self {
                entries,
                body: body.as_bytes().to_vec(),
                asked: std::cell::Cell::new(0),
            }
        }
        fn with(mut self, path: &str, entry: (bool, bool, u32, u32)) -> Self {
            self.entries.insert(PathBuf::from(path), entry);
            self
        }
    }

    impl Inspect for Fake {
        fn inspect(&self, path: &Path) -> Result<Option<(bool, bool, u32, u32)>, String> {
            Ok(self.entries.get(path).copied())
        }
        fn read(&self, _: &Path, limit: u64) -> Result<Vec<u8>, String> {
            self.asked.set(limit);
            Ok(self.body.iter().copied().take(limit as usize).collect())
        }
    }

    const FILE: &str = "/etc/dewee/desktop-policy.json";
    const GOOD: &str = r#"{"ServerOrigin": "https://chat.example.com", "LockServer": true}"#;

    #[test]
    fn the_linux_file_is_read_when_only_root_can_change_it() {
        let read = read_with(&Fake::new(GOOD), Path::new(FILE))
            .unwrap()
            .unwrap();
        assert_eq!(read.get(SERVER_ORIGIN), Some(&text(ORIGIN)));
        assert_eq!(read.get(LOCK_SERVER), Some(&PolicyValue::Flag(true)));
        let config = ManagedConfig::from_read(FILE, Ok(Some(read)));
        assert!(!config.allows(&issuer("https://other.example.com")));
        // No file, no policy.
        let mut none = Fake::new(GOOD);
        none.entries.remove(Path::new(FILE));
        assert_eq!(read_with(&none, Path::new(FILE)), Ok(None));
    }

    #[test]
    fn a_linux_file_a_person_could_have_written_is_refused() {
        for (fs, says) in [
            (
                Fake::new(GOOD).with(FILE, (false, true, 1000, 0o100644)),
                "owner 1000",
            ),
            (
                Fake::new(GOOD).with(FILE, (false, true, 0, 0o100666)),
                "mode 666",
            ),
            (
                Fake::new(GOOD).with("/etc/dewee", (false, false, 1000, 0o40755)),
                "/etc/dewee can be changed",
            ),
            (
                Fake::new(GOOD).with("/etc/dewee", (false, false, 0, 0o40777)),
                "/etc/dewee can be changed",
            ),
            (
                Fake::new(GOOD).with("/etc", (false, false, 0, 0o40775)),
                "/etc can be changed",
            ),
            (
                Fake::new(GOOD).with(FILE, (true, false, 0, 0o120777)),
                "not a regular file",
            ),
            (
                Fake::new(GOOD).with("/etc/dewee", (true, false, 0, 0o120777)),
                "not a plain directory",
            ),
        ] {
            let error = read_with(&fs, Path::new(FILE)).unwrap_err();
            assert!(error.contains(says), "{error}");
        }
    }

    #[test]
    fn the_linux_file_must_be_a_small_json_object() {
        assert!(read_with(&Fake::new("not json"), Path::new(FILE))
            .unwrap_err()
            .contains("not valid JSON"));
        assert!(parse_json(b"[1]")
            .unwrap_err()
            .contains("not a JSON object"));
        assert!(parse_json(br#"{"LockServer": 1.5}"#)
            .unwrap_err()
            .contains("whole number"));
        assert!(parse_json(br#"{"LockServer": null}"#)
            .unwrap_err()
            .contains("must be text"));
        let big = format!(r#"{{"ServerOrigin": "{}"}}"#, "a".repeat(70 * 1024));
        let fs = Fake::new(&big);
        assert!(read_with(&fs, Path::new(FILE))
            .unwrap_err()
            .contains("larger than"));
        // Only one byte past the limit is read, whatever the file's size.
        assert_eq!(fs.asked.get(), 64 * 1024 + 1);
    }

    // The policy a CI runner wrote, read through this system's real reader. These run only
    // there (`.github/workflows/ci.yml`), one by exact name after the runner writes what the
    // test expects. The app never reads the environment, so the expectation is the test's
    // name, not a variable.

    #[test]
    #[ignore = "needs a CI runner with the policy written where only an administrator can"]
    fn this_machine_has_the_ci_policy() {
        let config = read("sh.dewee.desktop");
        println!("VM evidence (set): {}", config.describe());
        let ManagedConfig::Set { policy, .. } = &config else {
            panic!("no usable policy: {config:?}");
        };
        assert_eq!(
            policy.server.as_deref(),
            Some("https://ci-preset.example.com")
        );
        assert!(policy.lock_server);
        assert!(!policy.allow_user_certificate_trust);
        // Two pins, as in a CA key rotation.
        assert_eq!(
            policy.certificate_pins,
            vec![CertificatePin([0; 32]), CertificatePin([1; 32])]
        );
        assert!(config.allows(&issuer("https://ci-preset.example.com")));
        assert!(!config.allows(&issuer("https://other.example.com")));
    }

    #[test]
    #[ignore = "needs a CI runner with a policy written only where a person can"]
    fn this_machine_has_no_policy() {
        let config = read("sh.dewee.desktop");
        println!("VM evidence (absent): {}", config.describe());
        assert_eq!(config, ManagedConfig::Absent);
    }

    #[test]
    #[ignore = "needs a CI runner with a policy file a person could change"]
    fn this_machine_refuses_its_policy() {
        let config = read("sh.dewee.desktop");
        println!("VM evidence (refused): {}", config.describe());
        let ManagedConfig::Invalid { problems, .. } = &config else {
            panic!("a policy a person could change was used: {config:?}");
        };
        assert!(
            problems.iter().any(|p| p.contains("can be changed")),
            "{problems:?}"
        );
        assert!(!config.allows(&issuer("https://ci-preset.example.com")));
        assert!(!config.allows(&issuer("https://other.example.com")));
    }

    #[test]
    #[ignore = "needs a CI runner with a misspelt setting written where only an administrator can"]
    fn this_machine_reports_an_unknown_setting() {
        let config = read("sh.dewee.desktop");
        println!("VM evidence (unknown setting): {}", config.describe());
        let ManagedConfig::Invalid { problems, .. } = &config else {
            panic!("a misspelt setting was not reported: {config:?}");
        };
        assert!(
            problems
                .iter()
                .any(|p| p.contains("unknown setting \"LockSever\"")),
            "{problems:?}"
        );
        assert!(!config.allows(&issuer("https://ci-preset.example.com")));
    }
}
