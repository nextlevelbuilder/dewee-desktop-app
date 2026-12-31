//! Starting the broker: which binary, on which system, and its pipes.
//!
//! The broker is a sidecar next to the app's own executable, named per channel. Nothing is
//! started on a system without Computer Use, on macOS older than 12.3, or when the binary is
//! not there (development builds, builds made before the sidecar was packaged, and the
//! Windows stable and public-beta builds, which carry none).

use std::path::{Path, PathBuf};
use std::process::Stdio;

use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, BufReader};

use super::view::{Platform, Unavailable};
use super::wire::MAX_LINE_BYTES;

/// The suffix of the beta app's identifier (`tauri.beta.conf.json`).
const BETA_SUFFIX: &str = ".beta";
/// The stable channel's broker.
pub const STABLE_SIDECAR: &str = "dewee-device-broker";
/// The beta channel's broker.
pub const BETA_SIDECAR: &str = "dewee-device-broker-beta";

/// The broker's name for this app's channel: beta's for the beta app, else stable's.
pub fn sidecar_name(identifier: &str) -> &'static str {
    if identifier.ends_with(BETA_SUFFIX) {
        BETA_SIDECAR
    } else {
        STABLE_SIDECAR
    }
}

/// Where the bundler puts a sidecar: beside the app's executable, under its plain name
/// (`.exe` on Windows).
pub fn sidecar_path(exe: &Path, identifier: &str) -> Option<PathBuf> {
    let dir = exe.parent()?;
    let mut name = sidecar_name(identifier).to_string();
    if cfg!(windows) {
        name.push_str(".exe");
    }
    Some(dir.join(name))
}

/// The system the host runs on, as far as Computer Use cares.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Os {
    /// macOS, with its version when it could be read.
    Mac(Option<(u32, u32)>),
    Linux,
    Windows,
    Other,
}

impl Os {
    /// This computer.
    pub fn current() -> Self {
        if cfg!(target_os = "macos") {
            Os::Mac(macos_version())
        } else if cfg!(target_os = "linux") {
            Os::Linux
        } else if cfg!(windows) {
            Os::Windows
        } else {
            Os::Other
        }
    }

    /// The system, as the view names it.
    pub fn platform(self) -> Platform {
        match self {
            Os::Mac(_) => Platform::Macos,
            Os::Linux => Platform::Linux,
            Os::Windows => Platform::Windows,
            Os::Other => Platform::Other,
        }
    }

    /// The platform `hello` names, or why the broker is not started here. An unreadable
    /// macOS version is left to the broker, which refuses what it cannot run.
    pub fn hello_platform(self) -> Result<&'static str, Unavailable> {
        match self {
            Os::Mac(Some(version)) if version < (12, 3) => Err(Unavailable::MacosTooOld),
            Os::Mac(_) => Ok("macos"),
            Os::Linux => Ok("linux"),
            Os::Windows => Ok("windows"),
            Os::Other => Err(Unavailable::UnsupportedPlatform),
        }
    }
}

/// The macOS version, from the system's own version file.
fn macos_version() -> Option<(u32, u32)> {
    let plist = std::fs::read_to_string("/System/Library/CoreServices/SystemVersion.plist").ok()?;
    parse_product_version(&plist)
}

/// `ProductVersion` from `SystemVersion.plist`: major and minor.
pub fn parse_product_version(plist: &str) -> Option<(u32, u32)> {
    let after = plist.split("<key>ProductVersion</key>").nth(1)?;
    let value = after.trim_start().strip_prefix("<string>")?;
    let value = &value[..value.find("</string>")?];
    let mut parts = value.trim().split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next().map_or(Some(0), |m| m.parse().ok())?;
    Some((major, minor))
}

/// The broker's stdout.
pub type Output = Box<dyn AsyncBufRead + Send + Unpin>;
/// The broker's stdin.
pub type Input = Box<dyn AsyncWrite + Send + Unpin>;

/// A started broker's process, which the host can end.
pub trait Process: Send {
    /// Ends the process now. Its stdout then ends.
    fn kill(&mut self);
}

/// A started broker: its pipes and its process.
pub struct Launched {
    pub output: Output,
    pub input: Input,
    pub process: Box<dyn Process>,
}

/// Why the broker did not start.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LaunchError {
    /// The binary is not there.
    Missing,
    /// The system could not start it.
    Failed,
}

/// Starts a broker.
pub trait Launcher: Send + Sync {
    fn launch(&self) -> Result<Launched, LaunchError>;
}

/// Starts the broker binary at `program`, with private pipes. Its stderr carries the
/// broker's own fixed diagnostics, which go to the host's log.
pub struct SidecarLauncher {
    pub program: PathBuf,
    pub args: Vec<String>,
}

struct Child {
    process: tokio::process::Child,
    /// Windows: the broker's job, so ending it ends whatever it started too.
    #[cfg(windows)]
    job: super::job_windows::Job,
}

impl Process for Child {
    fn kill(&mut self) {
        #[cfg(windows)]
        self.job.end();
        let _ = self.process.start_kill();
    }
}

impl Child {
    /// The started broker, in a job of its own on Windows. One that cannot be put in a job
    /// is not run: the host could not end all of it.
    fn new(process: tokio::process::Child) -> Result<Self, LaunchError> {
        #[cfg(windows)]
        let job = match process
            .raw_handle()
            .ok_or_else(|| std::io::Error::other("it already ended"))
            .and_then(super::job_windows::Job::around)
        {
            Ok(job) => job,
            Err(e) => {
                eprintln!("Computer Use: the broker's job could not be made: {e}");
                // Dropping it ends it.
                return Err(LaunchError::Failed);
            }
        };
        Ok(Self {
            #[cfg(windows)]
            job,
            process,
        })
    }
}

/// `CREATE_NO_WINDOW` of `CreateProcess`.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// The longest broker diagnostic line kept in the log.
const MAX_LOG_LINE: usize = 512;

impl Launcher for SidecarLauncher {
    fn launch(&self) -> Result<Launched, LaunchError> {
        if !self.program.is_file() {
            return Err(LaunchError::Missing);
        }
        let mut command = tokio::process::Command::new(&self.program);
        command
            .args(&self.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        // A console program started by a windowed app would otherwise open a console.
        #[cfg(windows)]
        command.creation_flags(CREATE_NO_WINDOW);
        let child = command.spawn().map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => LaunchError::Missing,
            _ => LaunchError::Failed,
        })?;
        let mut child = Child::new(child)?;
        let process = &mut child.process;
        let (Some(stdin), Some(stdout), Some(stderr)) = (
            process.stdin.take(),
            process.stdout.take(),
            process.stderr.take(),
        ) else {
            child.kill();
            return Err(LaunchError::Failed);
        };
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let mut end = line.len().min(MAX_LOG_LINE);
                while !line.is_char_boundary(end) {
                    end -= 1;
                }
                eprintln!("Computer Use broker: {}", &line[..end]);
            }
        });
        Ok(Launched {
            output: Box::new(BufReader::new(stdout)),
            input: Box::new(stdin),
            process: Box::new(child),
        })
    }
}

/// What reading a broker line gave.
#[derive(Debug, PartialEq, Eq)]
pub enum Read {
    Line(Vec<u8>),
    /// A line over the limit: the broker is not following the contract.
    TooLong,
    /// The broker's stdout ended: it exited, or closed it.
    End,
}

/// Reads one line of at most [`MAX_LINE_BYTES`], never buffering more than its limit.
pub async fn read_line(output: &mut Output) -> Read {
    let mut line = Vec::new();
    let cap = (MAX_LINE_BYTES + 3) as u64;
    let read = match (&mut *output).take(cap).read_until(b'\n', &mut line).await {
        Ok(0) | Err(_) => return Read::End,
        Ok(n) => n,
    };
    let ended = line.last() == Some(&b'\n');
    if ended {
        line.pop();
        if line.last() == Some(&b'\r') {
            line.pop();
        }
    }
    if line.len() > MAX_LINE_BYTES || (!ended && read as u64 == cap) {
        return Read::TooLong;
    }
    Read::Line(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A stand-in broker that starts a process of its own only once it has read a line, as
    /// the broker starts none before `hello`; both hold its stdout.
    #[cfg(windows)]
    async fn tree() -> Launched {
        use tokio::io::AsyncWriteExt;
        let launcher = SidecarLauncher {
            program: PathBuf::from(r"C:\Windows\System32\cmd.exe"),
            args: ["/d", "/c", "set /p go=& ping -n 60 127.0.0.1"]
                .map(str::to_owned)
                .to_vec(),
        };
        let mut launched = launcher.launch().expect("cmd.exe starts");
        launched.input.write_all(b"go\r\n").await.expect("a line");
        launched.input.flush().await.expect("a line");
        // The second process is running once it says whom it pings.
        loop {
            match read_line(&mut launched.output).await {
                Read::Line(line) if String::from_utf8_lossy(&line).contains("127.0.0.1") => break,
                Read::Line(_) => {}
                other => panic!("no ping: {other:?}"),
            }
        }
        launched
    }

    /// Reads until every process holding the other end has gone.
    #[cfg(windows)]
    async fn ends(output: &mut Output) {
        let all_gone = async { while matches!(read_line(output).await, Read::Line(_)) {} };
        tokio::time::timeout(std::time::Duration::from_secs(10), all_gone)
            .await
            .expect("a process of the broker's tree is still running");
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn killing_the_broker_ends_everything_it_started() {
        let mut launched = tree().await;
        launched.process.kill();
        ends(&mut launched.output).await;
    }

    /// The host letting go of the broker, its own end included, leaves nothing running.
    #[cfg(windows)]
    #[tokio::test]
    async fn dropping_the_broker_leaves_nothing_running() {
        let Launched {
            mut output,
            input,
            process,
        } = tree().await;
        drop(process);
        ends(&mut output).await;
        drop(input);
    }

    #[test]
    fn names_the_broker_of_each_channel() {
        assert_eq!(sidecar_name("sh.dewee.desktop"), "dewee-device-broker");
        assert_eq!(
            sidecar_name("sh.dewee.desktop.beta"),
            "dewee-device-broker-beta"
        );
        assert_eq!(sidecar_name("example.fork.desktop"), "dewee-device-broker");
        let exe = Path::new("/Applications/Dewee Beta.app/Contents/MacOS/dewee-desktop");
        let path = sidecar_path(exe, "sh.dewee.desktop.beta").unwrap();
        assert_eq!(path.parent(), exe.parent());
        assert!(path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("dewee-device-broker-beta"));
    }

    #[test]
    fn starts_on_macos_12_3_and_later_linux_and_windows() {
        assert_eq!(Os::Mac(Some((12, 3))).hello_platform(), Ok("macos"));
        assert_eq!(Os::Mac(Some((14, 0))).hello_platform(), Ok("macos"));
        assert_eq!(
            Os::Mac(Some((12, 2))).hello_platform(),
            Err(Unavailable::MacosTooOld)
        );
        assert_eq!(
            Os::Mac(Some((11, 7))).hello_platform(),
            Err(Unavailable::MacosTooOld)
        );
        assert_eq!(Os::Mac(None).hello_platform(), Ok("macos"));
        assert_eq!(Os::Linux.hello_platform(), Ok("linux"));
        assert_eq!(Os::Windows.hello_platform(), Ok("windows"));
        assert_eq!(
            Os::Other.hello_platform(),
            Err(Unavailable::UnsupportedPlatform)
        );
    }

    #[test]
    fn reads_the_macos_version() {
        let plist = "<dict>\n\t<key>ProductName</key>\n\t<string>macOS</string>\n\t<key>ProductVersion</key>\n\t<string>12.2.1</string>\n</dict>";
        assert_eq!(parse_product_version(plist), Some((12, 2)));
        let major_only = "<key>ProductVersion</key><string>13</string>";
        assert_eq!(parse_product_version(major_only), Some((13, 0)));
        assert_eq!(parse_product_version("<key>ProductName</key>"), None);
        assert_eq!(
            parse_product_version("<key>ProductVersion</key><string>x.y</string>"),
            None
        );
    }

    #[test]
    fn a_missing_binary_is_missing() {
        let launcher = SidecarLauncher {
            program: std::env::temp_dir().join("dewee-no-such-broker-binary"),
            args: Vec::new(),
        };
        assert!(matches!(launcher.launch(), Err(LaunchError::Missing)));
    }

    #[tokio::test]
    async fn lines_are_bounded() {
        let mut out: Output = Box::new(BufReader::new(std::io::Cursor::new(
            b"{\"type\":\"ready\"}\r\nlast".to_vec(),
        )));
        assert_eq!(
            read_line(&mut out).await,
            Read::Line(b"{\"type\":\"ready\"}".to_vec())
        );
        assert_eq!(read_line(&mut out).await, Read::Line(b"last".to_vec()));
        assert_eq!(read_line(&mut out).await, Read::End);
        let mut long: Output = Box::new(BufReader::new(std::io::Cursor::new(vec![
            b'a';
            MAX_LINE_BYTES
                * 2
        ])));
        assert_eq!(read_line(&mut long).await, Read::TooLong);
    }
}
