//! The oldest PipeWire the provider runs with, checked when it starts.
//!
//! The broker is built against PipeWire 1.0 headers, and its capture was only proven
//! against PipeWire 1.0 or later. An older libpipewire still loads (the binary needs
//! no newer glibc than such a system has), so the version is checked at run time
//! instead: the library the process actually loaded, before any portal dialog, and the
//! PipeWire service, once connected. Below 1.0 the provider does not start.
//!
//! The library's version is read from the file the process mapped, not by calling into
//! it: PipeWire names its library `libpipewire-0.3.so.0.<N>.0`, where `N` is
//! `major * 1000 + minor * 100 + micro` (0.3.48 is `348`, 1.0.5 is `1005`).

use std::fmt;

/// The oldest PipeWire version, library or service, the provider runs with.
pub const MINIMUM: Version = Version {
    major: 1,
    minor: 0,
    micro: 0,
};

/// The library's file name, up to the version that follows it.
const LIBRARY_STEM: &str = "libpipewire-0.3.so.0.";

/// A PipeWire release number.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version {
    /// The major release.
    pub major: u32,
    /// The minor release.
    pub minor: u32,
    /// The micro release.
    pub micro: u32,
}

impl fmt::Display for Version {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.micro)
    }
}

/// Reads a version as the PipeWire service reports it: `major.minor.micro`, three
/// decimal numbers and nothing else.
pub fn parse(text: &str) -> Option<Version> {
    let mut parts = text.split('.');
    let mut next = || -> Option<u32> {
        let part = parts.next()?;
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        part.parse().ok()
    };
    let version = Version {
        major: next()?,
        minor: next()?,
        micro: next()?,
    };
    parts.next().is_none().then_some(version)
}

/// Reads the version from a path or file name of the PipeWire library, such as
/// `/usr/lib/x86_64-linux-gnu/libpipewire-0.3.so.0.1005.0`.
pub fn from_library_file(path: &str) -> Option<Version> {
    let name = path.rsplit('/').next()?;
    let rest = name.strip_prefix(LIBRARY_STEM)?;
    let number = rest.strip_suffix(".0")?;
    if number.is_empty() || !number.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n: u32 = number.parse().ok()?;
    Some(Version {
        major: n / 1000,
        minor: n % 1000 / 100,
        micro: n % 100,
    })
}

/// Finds the PipeWire library in a process's memory map (the text of
/// `/proc/<pid>/maps`) and reads its version. Fails when the library is not mapped,
/// is mapped from more than one file, or its file name does not give a version.
pub fn from_memory_map(maps: &str) -> Result<Version, String> {
    let mut found: Option<(&str, Option<Version>)> = None;
    for line in maps.lines() {
        // The path is the sixth field; it may contain spaces, and ends in " (deleted)"
        // when the file was replaced after it was mapped.
        let Some(path) = line.splitn(6, ' ').nth(5).map(str::trim_start) else {
            continue;
        };
        let path = path.strip_suffix(" (deleted)").unwrap_or(path);
        let name = path.rsplit('/').next().unwrap_or(path);
        if !name.starts_with(LIBRARY_STEM) {
            continue;
        }
        match found {
            Some((seen, _)) if seen == path => {}
            Some((seen, _)) => {
                return Err(format!(
                    "the PipeWire library is loaded from two files: {seen} and {path}"
                ))
            }
            None => found = Some((path, from_library_file(path))),
        }
    }
    match found {
        Some((_, Some(version))) => Ok(version),
        Some((path, None)) => Err(format!(
            "the PipeWire library's version cannot be read from its file name: {path}"
        )),
        None => Err("the PipeWire library is not loaded".into()),
    }
}

/// Refuses a version below [`MINIMUM`]. `what` names the part checked, such as "the
/// PipeWire library", for the message.
pub fn require(what: &str, version: Version) -> Result<(), String> {
    if version >= MINIMUM {
        Ok(())
    } else {
        Err(format!(
            "{what} is version {version}; {MINIMUM} or later is needed"
        ))
    }
}

/// What the PipeWire service said about its version in the round trip after the
/// provider connected to it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServiceVersion {
    /// It reported this version.
    Ok(Version),
    /// It reported a version that is not `major.minor.micro`.
    Unreadable,
    /// It answered the round trip without reporting a version.
    NotReported,
    /// It did not answer the round trip in time.
    TimedOut,
}

impl ServiceVersion {
    /// Classifies one round trip: `reported` is the version text from the service's
    /// info, if it sent any, and `answered` whether it answered before the time ran out.
    pub fn from_round_trip(reported: Option<&str>, answered: bool) -> Self {
        match (reported, answered) {
            (Some(text), _) => parse(text).map_or(Self::Unreadable, Self::Ok),
            (None, true) => Self::NotReported,
            (None, false) => Self::TimedOut,
        }
    }

    /// Accepts only a reported version of [`MINIMUM`] or later; anything else says why
    /// the service is refused.
    pub fn require(self) -> Result<(), String> {
        const WHAT: &str = "the PipeWire service";
        match self {
            Self::Ok(version) => require(WHAT, version),
            Self::Unreadable => Err(format!("{WHAT} reports an unreadable version")),
            Self::NotReported => Err(format!("{WHAT} answered without reporting its version")),
            Self::TimedOut => Err(format!("{WHAT} did not answer in time")),
        }
    }
}

/// Checks the PipeWire library this process loaded.
#[cfg(target_os = "linux")]
pub fn require_loaded_library() -> Result<(), String> {
    let maps = std::fs::read_to_string("/proc/self/maps")
        .map_err(|e| format!("the process's memory map cannot be read: {e}"))?;
    require("the PipeWire library", from_memory_map(&maps)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn v(major: u32, minor: u32, micro: u32) -> Version {
        Version {
            major,
            minor,
            micro,
        }
    }

    #[test]
    fn service_versions_are_read_strictly() {
        assert_eq!(parse("1.0.5"), Some(v(1, 0, 5)));
        assert_eq!(parse("1.2.7"), Some(v(1, 2, 7)));
        assert_eq!(parse("0.3.48"), Some(v(0, 3, 48)));
        for bad in [
            "", "1", "1.0", "1.0.5.1", "1..5", "1.0.x", "v1.0.5", "1.0.5 ", "-1.0.5",
        ] {
            assert_eq!(parse(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn library_file_names_give_the_version() {
        assert_eq!(
            from_library_file("/usr/lib/x86_64-linux-gnu/libpipewire-0.3.so.0.348.0"),
            Some(v(0, 3, 48))
        );
        assert_eq!(
            from_library_file("/usr/lib/x86_64-linux-gnu/libpipewire-0.3.so.0.1005.0"),
            Some(v(1, 0, 5))
        );
        assert_eq!(
            from_library_file("libpipewire-0.3.so.0.1207.0"),
            Some(v(1, 2, 7))
        );
        for bad in [
            "/usr/lib/libpipewire-0.3.so.0",
            "/usr/lib/libpipewire-0.3.so.0.1005",
            "/usr/lib/libpipewire-0.3.so.0..0",
            "/usr/lib/libpipewire-0.3.so.0.10x5.0",
            "/usr/lib/libspa-0.2.so.0.1005.0",
        ] {
            assert_eq!(from_library_file(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn only_one_point_zero_or_later_is_accepted() {
        assert!(require("the PipeWire library", v(0, 3, 48)).is_err());
        assert!(require("the PipeWire library", v(0, 3, 99)).is_err());
        assert!(require("the PipeWire library", v(1, 0, 0)).is_ok());
        assert!(require("the PipeWire library", v(1, 2, 7)).is_ok());
        assert!(require("the PipeWire library", v(2, 0, 0)).is_ok());
        let refused = require("the PipeWire service", v(0, 3, 48)).unwrap_err();
        assert_eq!(
            refused,
            "the PipeWire service is version 0.3.48; 1.0.0 or later is needed"
        );
    }

    #[test]
    fn a_round_trip_is_classified_by_what_the_service_sent() {
        use ServiceVersion as S;
        assert_eq!(S::from_round_trip(Some("1.0.5"), true), S::Ok(v(1, 0, 5)));
        // Info that came before the time ran out still counts.
        assert_eq!(S::from_round_trip(Some("1.2.7"), false), S::Ok(v(1, 2, 7)));
        assert_eq!(S::from_round_trip(Some("0.3.48"), true), S::Ok(v(0, 3, 48)));
        assert_eq!(S::from_round_trip(Some(""), true), S::Unreadable);
        assert_eq!(S::from_round_trip(Some("garbage"), true), S::Unreadable);
        assert_eq!(S::from_round_trip(None, true), S::NotReported);
        assert_eq!(S::from_round_trip(None, false), S::TimedOut);
    }

    #[test]
    fn a_service_is_accepted_only_with_a_reported_current_version() {
        use ServiceVersion as S;
        assert!(S::Ok(v(1, 0, 0)).require().is_ok());
        assert!(S::Ok(v(1, 2, 7)).require().is_ok());
        assert_eq!(
            S::Ok(v(0, 3, 48)).require(),
            Err("the PipeWire service is version 0.3.48; 1.0.0 or later is needed".into())
        );
        assert_eq!(
            S::Unreadable.require(),
            Err("the PipeWire service reports an unreadable version".into())
        );
        assert_eq!(
            S::NotReported.require(),
            Err("the PipeWire service answered without reporting its version".into())
        );
        assert_eq!(
            S::TimedOut.require(),
            Err("the PipeWire service did not answer in time".into())
        );
    }

    const MAP_LINE: &str =
        "7f2a4c000000-7f2a4c020000 r--p 00000000 08:01 1234567                    ";

    #[test]
    fn the_mapped_library_gives_the_version() {
        let maps = format!(
            "55d0c0000000-55d0c0001000 r--p 00000000 08:01 42 /usr/bin/dewee-device-broker\n\
             {MAP_LINE}/usr/lib/x86_64-linux-gnu/libpipewire-0.3.so.0.1005.0\n\
             {MAP_LINE}/usr/lib/x86_64-linux-gnu/libpipewire-0.3.so.0.1005.0\n\
             7ffd00000000-7ffd00021000 rw-p 00000000 00:00 0                          [stack]\n"
        );
        assert_eq!(from_memory_map(&maps), Ok(v(1, 0, 5)));
        let old = format!("{MAP_LINE}/usr/lib/x86_64-linux-gnu/libpipewire-0.3.so.0.348.0\n");
        assert_eq!(from_memory_map(&old), Ok(v(0, 3, 48)));
    }

    #[test]
    fn a_replaced_library_file_still_gives_the_version() {
        let maps =
            format!("{MAP_LINE}/usr/lib/x86_64-linux-gnu/libpipewire-0.3.so.0.348.0 (deleted)\n");
        assert_eq!(from_memory_map(&maps), Ok(v(0, 3, 48)));
    }

    #[test]
    fn a_missing_unreadable_or_doubled_library_is_refused() {
        assert_eq!(
            from_memory_map("7ffd00000000-7ffd00021000 rw-p 00000000 00:00 0 [stack]\n"),
            Err("the PipeWire library is not loaded".into())
        );
        assert!(from_memory_map("").is_err());
        let unreadable = format!("{MAP_LINE}/opt/pw/libpipewire-0.3.so.0.custom.0\n");
        assert!(from_memory_map(&unreadable)
            .unwrap_err()
            .contains("cannot be read from its file name"));
        let doubled = format!(
            "{MAP_LINE}/usr/lib/libpipewire-0.3.so.0.348.0\n\
             {MAP_LINE}/opt/pw/libpipewire-0.3.so.0.1005.0\n"
        );
        assert!(from_memory_map(&doubled).unwrap_err().contains("two files"));
    }

    /// The rule the file names follow, checked against the library this test binary
    /// loaded, so a PipeWire that names its library differently fails here first.
    #[cfg(all(target_os = "linux", feature = "wayland-capture"))]
    #[test]
    fn the_library_this_process_loaded_has_a_readable_version() {
        let maps = std::fs::read_to_string("/proc/self/maps").unwrap();
        let version = from_memory_map(&maps).unwrap();
        assert!(
            version
                >= Version {
                    major: 0,
                    minor: 3,
                    micro: 0
                },
            "{version}"
        );
    }
}
