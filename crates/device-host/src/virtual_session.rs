//! The headless virtual session (Linux): a second desktop on this machine, on an X server of
//! its own (`Xvfb`) with a D-Bus session bus of its own, that an agent can be granted
//! without reaching the person's screen, pointer, keyboard or clipboard.
//!
//! The host starts the broker binary with [`KEEPER_FLAG`]. That process, the keeper, stays
//! in the person's session: it reads the install key for this second installation from
//! their secure store, starts the X server, the bus and, when one is installed, a window
//! manager, then runs the broker again with [`BROKER_FLAG`] in an environment built from
//! nothing, so neither the broker nor anything it opens is handed the person's display, bus,
//! home folder or runtime folder. It relays the host's lines, and when the broker ends it
//! ends every process of the session and removes its folders. The broker does the same
//! sweep itself when it ends, so a keeper that was killed leaves nothing behind.
//!
//! This separates what Computer Use can see and touch. It is not a security sandbox: the
//! session's programs run as the person, so they can read the person's files, and a program
//! that goes looking for the person's display can reach it, as any program of theirs can.

use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use rustix::process::Pid;
use x11rb::connection::Connection as _;
use x11rb::protocol::xproto::{AtomEnum, ConnectionExt as _};
use x11rb::reexports::x11rb_protocol::parse_display::parse_display;
use x11rb::rust_connection::{DefaultStream, RustConnection};
use zeroize::Zeroizing;

use self::processes::reap_adopted;
pub use self::processes::{sweep, sweep_own};
use crate::host::{Exit, SecretStoreFactory};
use crate::install_key::{InstallKey, SecretStore, SecretStoreError, INSTALL_KEY_ENTRY};
use crate::ipc::{
    parse_host_message, read_line, write_message, BrokerMessage, ErrorCode, Hello, HostMessage,
};

mod processes;

/// Starts the keeper of a virtual session.
pub const KEEPER_FLAG: &str = "--virtual-session";
/// Starts the broker inside a virtual session. Only the keeper passes it.
pub const BROKER_FLAG: &str = "--virtual-broker";
/// The environment variable every process of a virtual session carries, with the session's
/// random name, so all of them can be found and ended.
pub const MARKER_VAR: &str = "DEWEE_VIRTUAL_SESSION";
/// The secure-store entry of the virtual installation's key: a second identity beside the
/// person's desktop, so a grant for one never covers the other.
pub const VIRTUAL_INSTALL_KEY_ENTRY: &str = "computer-use-virtual-install-key";

/// The virtual screen's size.
const SCREEN: &str = "1280x800x24";
/// Where the session's programs are looked for. Snap and per-user folders are left out:
/// what they start joins the person's own session.
const PROGRAM_PATH: &str = "/usr/local/bin:/usr/bin:/bin:/usr/local/games:/usr/games";
/// Window managers tried in order, with the flag that keeps them off the session manager.
/// Without one the session still works; windows have no frames.
const WINDOW_MANAGERS: [(&str, &[&str]); 5] = [
    ("openbox", &["--sm-disable"]),
    ("xfwm4", &["--sm-client-disable"]),
    ("fluxbox", &[]),
    ("icewm", &[]),
    ("matchbox-window-manager", &[]),
];
/// How long the broker has to end after the X server or the bus did.
const BROKER_EXITS_WITHIN: Duration = Duration::from_millis(1500);
/// How long the X server and the bus have to say they are ready.
const START_WITHIN: Duration = Duration::from_secs(20);
/// How long the window manager has to take the screen over before the session starts anyway.
const WINDOW_MANAGER_WITHIN: Duration = Duration::from_secs(10);

/// What the keeper needs besides the host's lines.
pub struct KeeperOptions {
    /// Whether this is a beta build compiled against a non-production issuer.
    pub staging_build: bool,
    /// The person's secure store for a build name.
    pub secrets: SecretStoreFactory,
    /// The broker binary, run again inside the session.
    pub broker: PathBuf,
}

/// The person's store, with the install key kept under the virtual installation's own entry.
struct VirtualKeys(Box<dyn SecretStore>);

impl VirtualKeys {
    fn entry(name: &str) -> &str {
        if name == INSTALL_KEY_ENTRY {
            VIRTUAL_INSTALL_KEY_ENTRY
        } else {
            name
        }
    }
}

impl SecretStore for VirtualKeys {
    fn get(&self, entry: &str) -> Result<Option<Zeroizing<String>>, SecretStoreError> {
        self.0.get(Self::entry(entry))
    }

    fn set(&self, entry: &str, secret: &str) -> Result<(), SecretStoreError> {
        self.0.set(Self::entry(entry), secret)
    }
}

/// The virtual broker's secure store: the one key its keeper handed it. It has no bus to
/// reach the person's store with, and it never makes a key of its own.
pub struct SeededStore(Zeroizing<String>);

impl SecretStore for SeededStore {
    fn get(&self, entry: &str) -> Result<Option<Zeroizing<String>>, SecretStoreError> {
        Ok((entry == INSTALL_KEY_ENTRY).then(|| self.0.clone()))
    }

    fn set(&self, _: &str, _: &str) -> Result<(), SecretStoreError> {
        Err(SecretStoreError("the virtual session keeps no secrets"))
    }
}

/// Reads the key the keeper writes ahead of the host's lines. Call it once, before anything
/// else reads stdin. `None` outside a virtual session.
pub fn seeded_store() -> Option<SeededStore> {
    std::env::var_os(MARKER_VAR)?;
    let mut line = Zeroizing::new(String::with_capacity(128));
    io::stdin().lock().read_line(&mut line).ok()?;
    let seed = line.strip_suffix('\n')?;
    (!seed.is_empty()).then(|| SeededStore(Zeroizing::new(seed.to_owned())))
}

/// The folders of one session, removed with it.
struct Session {
    /// The session's random name.
    marker: String,
    /// Sockets and the X cookie, in the runtime folder, whose paths stay short.
    run: PathBuf,
    /// The programs' home and temporary folders, on disk.
    data: PathBuf,
    /// Held while the keeper lives; a session whose lock is free is stale.
    _lock: File,
    /// The X server's cookie, as written to the session's `Xauthority`.
    cookie: [u8; 16],
}

/// The names [`new_marker`] makes. Nothing else in the sessions folder is touched.
fn is_marker(name: &str) -> bool {
    name.len() == 32 && name.bytes().all(|b| b.is_ascii_hexdigit())
}

fn random_bytes() -> io::Result<[u8; 16]> {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).map_err(|_| io::Error::other("no random source"))?;
    Ok(bytes)
}

fn new_marker() -> io::Result<String> {
    Ok(random_bytes()?.iter().map(|b| format!("{b:02x}")).collect())
}

fn private_dir(path: &Path) -> io::Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
}

/// The folder for sockets and cookies: under the person's runtime folder, else a folder of
/// theirs alone under the temporary folder.
fn run_base() -> io::Result<PathBuf> {
    let uid = rustix::process::getuid().as_raw();
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|d| d.is_absolute() && d.is_dir())
        .map_or_else(
            || std::env::temp_dir().join(format!("dewee-virtual-{uid}")),
            |d| d.join("dewee-virtual"),
        );
    private_dir(&base)?;
    let meta = fs::symlink_metadata(&base)?;
    if !meta.is_dir() || meta.uid() != uid || meta.mode() & 0o077 != 0 {
        return Err(io::Error::other("the session folder is not private"));
    }
    Ok(base)
}

/// Ends the processes and removes the folders of sessions whose keeper is gone.
fn reap_stale(run_base: &Path, data_base: &Path) {
    let names = fs::read_dir(data_base)
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|n| is_marker(n));
    for marker in names {
        let data = data_base.join(&marker);
        let Ok(lock) = File::open(data.join("lock")) else {
            continue;
        };
        if rustix::fs::flock(&lock, rustix::fs::FlockOperation::NonBlockingLockExclusive).is_err() {
            continue;
        }
        sweep(&marker, None);
        // Under the lock held here, so no other keeper takes the same session.
        Session {
            run: run_base.join(&marker),
            data,
            marker,
            _lock: lock,
            cookie: [0; 16],
        }
        .remove();
    }
}

impl Session {
    fn create(data_dir: &Path) -> io::Result<Self> {
        let run_base = run_base()?;
        let data_base = data_dir.join("sessions");
        private_dir(&data_base)?;
        reap_stale(&run_base, &data_base);
        let marker = new_marker()?;
        let data = data_base.join(&marker);
        private_dir(&data)?;
        let lock = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(data.join("lock"))?;
        rustix::fs::flock(&lock, rustix::fs::FlockOperation::NonBlockingLockExclusive)?;
        let session = Self {
            run: run_base.join(&marker),
            data,
            marker,
            _lock: lock,
            cookie: random_bytes()?,
        };
        for dir in [session.home(), session.run.join("runtime")] {
            private_dir(&dir)?;
        }
        // Not recursive: a folder of that name that is already there is not taken over.
        fs::DirBuilder::new().mode(0o700).create(session.tmp())?;
        write_cookie(&session.authority(), &session.cookie)?;
        Ok(session)
    }

    fn home(&self) -> PathBuf {
        self.data.join("home")
    }

    /// The programs' temporary folder: directly under `/tmp`, as a socket a program makes in
    /// it (a browser does) must fit the 107 bytes of a socket path.
    fn tmp(&self) -> PathBuf {
        Path::new("/tmp").join(format!("dewee-vs-{}", self.marker))
    }

    fn authority(&self) -> PathBuf {
        self.run.join("Xauthority")
    }

    fn bus_address(&self) -> String {
        format!("unix:path={}", self.run.join("bus").display())
    }

    fn remove(&self) {
        let _ = fs::remove_dir_all(self.tmp());
        let _ = fs::remove_dir_all(&self.run);
        let _ = fs::remove_dir_all(&self.data);
    }
}

/// An `Xauthority` file with one cookie for any display, so the X server refuses every
/// connection that does not read this file.
fn write_cookie(path: &Path, cookie: &[u8; 16]) -> io::Result<()> {
    const WILD: u16 = 0xffff;
    let mut entry = Zeroizing::new(WILD.to_be_bytes().to_vec());
    // The address, the display number, the method and its data, each with its length.
    for part in [&[][..], &[], b"MIT-MAGIC-COOKIE-1", cookie] {
        let length = u16::try_from(part.len()).map_err(|_| io::Error::other("cookie too long"))?;
        entry.extend_from_slice(&length.to_be_bytes());
        entry.extend_from_slice(part);
    }
    OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)?
        .write_all(&entry)
}

/// The whole environment of the session's programs, built from nothing: `inherited` gives
/// only who the person is and their language and time zone.
fn environment(
    session: &Session,
    display: &str,
    inherited: impl Fn(&str) -> Option<OsString>,
) -> Vec<(&'static str, OsString)> {
    const KEPT: [&str; 13] = [
        "USER",
        "LOGNAME",
        "SHELL",
        "TZ",
        "LANG",
        "LANGUAGE",
        "LC_ALL",
        "LC_CTYPE",
        "LC_MESSAGES",
        "LC_NUMERIC",
        "LC_TIME",
        "LC_COLLATE",
        "LC_MONETARY",
    ];
    let home = session.home();
    let mut env: Vec<(&'static str, OsString)> = KEPT
        .iter()
        .filter_map(|name| Some((*name, inherited(name)?)))
        .collect();
    env.extend([
        (MARKER_VAR, session.marker.clone().into()),
        ("PATH", PROGRAM_PATH.into()),
        ("HOME", home.clone().into()),
        ("XDG_CONFIG_HOME", home.join(".config").into()),
        ("XDG_DATA_HOME", home.join(".local/share").into()),
        ("XDG_CACHE_HOME", home.join(".cache").into()),
        ("XDG_STATE_HOME", home.join(".local/state").into()),
        ("XDG_RUNTIME_DIR", session.run.join("runtime").into()),
        ("TMPDIR", session.tmp().into()),
        // tmux and screen look in /tmp and /run for the person's running server otherwise.
        ("TMUX_TMPDIR", session.tmp().into()),
        ("SCREENDIR", session.tmp().into()),
        ("XDG_DATA_DIRS", "/usr/local/share:/usr/share".into()),
        ("XDG_CONFIG_DIRS", "/etc/xdg".into()),
        ("DISPLAY", display.into()),
        ("XAUTHORITY", session.authority().into()),
        ("DBUS_SESSION_BUS_ADDRESS", session.bus_address().into()),
        ("XDG_SESSION_TYPE", "x11".into()),
        ("GDK_BACKEND", "x11".into()),
        ("QT_QPA_PLATFORM", "xcb".into()),
        ("MOZ_ENABLE_WAYLAND", "0".into()),
    ]);
    env
}

/// `name` in the system's program folders.
fn find(name: &str) -> Option<PathBuf> {
    ["/usr/bin", "/usr/local/bin", "/bin"]
        .iter()
        .map(|dir| Path::new(dir).join(name))
        .find(|p| p.is_file())
}

/// A program of the session: its own process group, the session's environment and no
/// stdin or log of the keeper's.
fn session_command(program: &Path, env: &[(&'static str, OsString)]) -> Command {
    let mut command = Command::new(program);
    command
        .env_clear()
        .envs(env.iter().map(|(k, v)| (*k, v)))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0);
    command
}

/// Starts `command` and waits for the first line it prints.
fn start_and_read_line(mut command: Command) -> io::Result<(Child, String)> {
    let mut child = command.stdout(Stdio::piped()).spawn()?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("no pipe"))?;
    let (first, answer) = mpsc::channel();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let _ = reader.read_line(&mut line);
        let _ = first.send(line);
        // Drained, so a later write never blocks or ends it.
        let _ = io::copy(&mut reader, &mut io::sink());
    });
    let line = answer.recv_timeout(START_WITHIN).unwrap_or_default();
    let line = line.trim().to_owned();
    if line.is_empty() {
        let _ = child.kill();
        let _ = child.wait();
        return Err(io::Error::other("it did not say it was ready"));
    }
    Ok((child, line))
}

/// The session's running programs.
struct Programs {
    xvfb: Child,
    bus: Child,
    window_manager: Option<Child>,
    environment: Vec<(&'static str, OsString)>,
}

fn start_programs(session: &Session) -> io::Result<Programs> {
    let missing = |name: &str| io::Error::other(format!("{name} is not installed"));
    let xvfb = find("Xvfb").ok_or_else(|| missing("Xvfb"))?;
    let bus = find("dbus-daemon").ok_or_else(|| missing("dbus-daemon"))?;
    let inherited = |name: &str| std::env::var_os(name);
    // The X server reads only its arguments; the display is not known before it starts.
    let before = environment(session, "", inherited);
    let mut command = session_command(&xvfb, &before);
    command
        // No screen saver: a blanked screen would read as a locked one. No TCP socket.
        .args([
            "-displayfd",
            "1",
            "-screen",
            "0",
            SCREEN,
            "-nolisten",
            "tcp",
        ])
        .args(["-s", "0", "-dpms", "-noreset", "-auth"])
        .arg(session.authority());
    let (xvfb, number) = start_and_read_line(command)?;
    let number: u16 = number
        .parse()
        .map_err(|_| io::Error::other("the X server gave no display number"))?;
    let environment = environment(session, &format!(":{number}"), inherited);
    let mut command = session_command(&bus, &environment);
    command
        .args(["--session", "--nofork", "--nopidfile", "--print-address=1"])
        .arg(format!("--address={}", session.bus_address()));
    let (bus, _) = start_and_read_line(command)?;
    let mut window_manager = WINDOW_MANAGERS.iter().find_map(|(name, args)| {
        session_command(&find(name)?, &environment)
            .args(*args)
            .spawn()
            .ok()
    });
    if let Some(manager) = window_manager.as_mut() {
        wait_for_window_manager(number, &session.cookie, manager);
    }
    Ok(Programs {
        xvfb,
        bus,
        window_manager,
        environment,
    })
}

/// Waits until the window manager has taken the screen over: a window a program maps while
/// it is still starting can be left unshown for good.
fn wait_for_window_manager(number: u16, cookie: &[u8], manager: &mut Child) {
    let end = Instant::now() + WINDOW_MANAGER_WITHIN;
    let screen = screen_connection(number, cookie);
    while Instant::now() < end && matches!(manager.try_wait(), Ok(None)) {
        if screen
            .as_ref()
            .is_some_and(|s| is_managed(s).unwrap_or(false))
        {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    eprintln!("dewee-device-broker: virtual session: the window manager did not take over");
}

fn screen_connection(number: u16, cookie: &[u8]) -> Option<RustConnection> {
    let display = parse_display(Some(&format!(":{number}"))).ok()?;
    let address = display.connect_instruction().next()?;
    let (stream, _) = DefaultStream::connect(&address).ok()?;
    RustConnection::connect_to_stream_with_auth_info(
        stream,
        0,
        b"MIT-MAGIC-COOKIE-1".to_vec(),
        cookie.to_vec(),
    )
    .ok()
}

/// Whether a window manager has named itself on the root window, as it does once it has
/// taken the screen.
fn is_managed(screen: &RustConnection) -> Option<bool> {
    let check = screen
        .intern_atom(false, b"_NET_SUPPORTING_WM_CHECK")
        .ok()?
        .reply()
        .ok()?
        .atom;
    let root = screen.setup().roots.first()?.root;
    let property = screen
        .get_property(false, root, check, AtomEnum::WINDOW, 0, 1)
        .ok()?
        .reply()
        .ok()?;
    Some(property.value_len > 0)
}

fn refuse(out: &mut impl Write, code: ErrorCode, message: &'static str) -> Exit {
    let _ = write_message(out, &BrokerMessage::error(code, message));
    Exit::Failed
}

/// Passes the host's lines on until it closes stdin, which closes the broker's.
fn pump(mut input: impl Read + Send + 'static, mut broker: ChildStdin) {
    std::thread::spawn(move || {
        let mut buffer = Zeroizing::new(vec![0u8; 8192]);
        loop {
            match input.read(&mut buffer) {
                Ok(0) => return,
                Ok(n) => {
                    if broker.write_all(&buffer[..n]).is_err() || broker.flush().is_err() {
                        return;
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => return,
            }
        }
    });
}

/// Starts the broker in the session and hands it the key, the `hello` line and then every
/// further line of the host.
fn start_broker(
    broker: &Path,
    environment: &[(&'static str, OsString)],
    seed: &str,
    hello_line: &[u8],
    input: impl Read + Send + 'static,
) -> io::Result<Child> {
    let mut command = Command::new(broker);
    // The marker is an argument too: the broker closes its `/proc` environment to other
    // programs, and a later keeper must still be able to tell it belongs to this session.
    let marker = environment
        .iter()
        .find(|(name, _)| *name == MARKER_VAR)
        .map(|(_, value)| format!("{MARKER_VAR}={}", value.to_string_lossy()));
    command
        .arg(BROKER_FLAG)
        .args(marker)
        .env_clear()
        .envs(environment.iter().map(|(k, v)| (*k, v)))
        .stdin(Stdio::piped());
    // A package that brings its own libraries names them here; the broker needs them.
    if let Some(libraries) = std::env::var_os("LD_LIBRARY_PATH") {
        command.env("LD_LIBRARY_PATH", libraries);
    }
    let mut child = command.spawn()?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| io::Error::other("no pipe"))?;
    let sent = [seed.as_bytes(), b"\n", hello_line, b"\n"]
        .iter()
        .try_for_each(|part| stdin.write_all(part))
        .and_then(|()| stdin.flush());
    if let Err(e) = sent {
        let _ = child.kill();
        let _ = child.wait();
        return Err(e);
    }
    pump(input, stdin);
    Ok(child)
}

/// Whether `child` ends well within `time`.
fn ends_within(child: &mut Child, time: Duration) -> bool {
    let end = Instant::now() + time;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if Instant::now() < end => std::thread::sleep(Duration::from_millis(25)),
            _ => return false,
        }
    }
}

/// Waits for the broker to end, ending it too if the X server or the bus does.
fn wait(broker: &mut Child, programs: &mut Programs) -> Exit {
    let mut ticks = 0u32;
    loop {
        match broker.try_wait() {
            Ok(Some(status)) if status.success() => return Exit::Clean,
            Ok(None) => {}
            Ok(Some(_)) | Err(_) => return Exit::Failed,
        }
        let gone = |c: &mut Child| !matches!(c.try_wait(), Ok(None));
        if gone(&mut programs.xvfb) || gone(&mut programs.bus) {
            // The broker ends the session's programs itself as it ends, so it is given
            // that time before this counts as a failure.
            if ends_within(broker, BROKER_EXITS_WITHIN) {
                return Exit::Clean;
            }
            eprintln!("dewee-device-broker: virtual session: the X server or the bus ended");
            let _ = broker.kill();
            let _ = broker.wait();
            return Exit::Failed;
        }
        ticks = ticks.wrapping_add(1);
        if ticks % 20 == 0 {
            let mut own = vec![broker.id(), programs.xvfb.id(), programs.bus.id()];
            own.extend(programs.window_manager.as_ref().map(Child::id));
            reap_adopted(&own);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Runs a virtual session for the host at `input`: refuses it unless Computer Use may run,
/// as the broker would, then keeps the session for as long as the broker inside it runs.
pub fn keep(
    mut input: impl BufRead + Send + 'static,
    mut out: impl Write,
    options: KeeperOptions,
) -> Exit {
    let line = match read_line(&mut input) {
        Ok(Some(line)) => line,
        Ok(None) => return Exit::Clean,
        Err(e) => {
            let _ = write_message(&mut out, &e.reply());
            return Exit::Failed;
        }
    };
    let hello = match parse_host_message(&line) {
        Ok(HostMessage::Hello(hello)) => hello,
        Ok(HostMessage::Shutdown) => return Exit::Clean,
        Ok(_) => return refuse(&mut out, ErrorCode::Unexpected, "hello comes first"),
        Err(e) => {
            let _ = write_message(&mut out, &e.reply());
            return Exit::Failed;
        }
    };
    run_session(hello, &line, input, &mut out, options)
}

fn run_session(
    hello: Hello,
    hello_line: &[u8],
    input: impl Read + Send + 'static,
    out: &mut impl Write,
    options: KeeperOptions,
) -> Exit {
    if hello.platform != "linux" {
        return refuse(
            out,
            ErrorCode::UnsupportedPlatform,
            "hello names another platform",
        );
    }
    // Checked before anything is read or started, as the broker checks it.
    if !options.staging_build || !hello.server_switch_on || !hello.device_opt_in {
        return refuse(out, ErrorCode::CapabilityOff, "computer use is off");
    }
    let keys = VirtualKeys((options.secrets)(&hello.build));
    let seed = InstallKey::load_or_create(&keys)
        .ok()
        .and_then(|_| keys.get(INSTALL_KEY_ENTRY).ok().flatten());
    let Some(seed) = seed else {
        return refuse(out, ErrorCode::SecureStore, "secure store unavailable");
    };
    // Processes the session's programs leave behind come to the keeper, which ends them.
    let me = i32::try_from(std::process::id()).unwrap_or(0);
    if let Err(e) = rustix::process::set_child_subreaper(Pid::from_raw(me)) {
        eprintln!("dewee-device-broker: virtual session: subreaper: {e}");
    }
    let session = match Session::create(&hello.data_dir) {
        Ok(session) => session,
        Err(e) => {
            eprintln!("dewee-device-broker: virtual session: {e}");
            return refuse(
                out,
                ErrorCode::StateUnavailable,
                "session folder unavailable",
            );
        }
    };
    let ran = (|| {
        let mut programs = start_programs(&session).map_err(|e| {
            eprintln!("dewee-device-broker: virtual session: {e}");
            (
                ErrorCode::VirtualDisplayUnavailable,
                "virtual display unavailable",
            )
        })?;
        match start_broker(
            &options.broker,
            &programs.environment,
            &seed,
            hello_line,
            input,
        ) {
            Ok(mut broker) => Ok(wait(&mut broker, &mut programs)),
            Err(e) => {
                eprintln!("dewee-device-broker: virtual session: broker: {e}");
                Err((
                    ErrorCode::ProviderUnavailable,
                    "desktop provider unavailable",
                ))
            }
        }
    })();
    sweep(&session.marker, Some(me));
    session.remove();
    // Said last: the host ends the keeper as soon as it reads why it failed.
    match ran {
        Ok(exit) => exit,
        Err((code, message)) => refuse(out, code, message),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::install_key::MemorySecretStore;
    use std::collections::HashMap;
    use std::sync::Arc;

    struct Shared(Arc<MemorySecretStore>);

    impl SecretStore for Shared {
        fn get(&self, entry: &str) -> Result<Option<Zeroizing<String>>, SecretStoreError> {
            self.0.get(entry)
        }
        fn set(&self, entry: &str, secret: &str) -> Result<(), SecretStoreError> {
            self.0.set(entry, secret)
        }
    }

    #[test]
    fn the_virtual_key_is_a_second_key_beside_the_desktops() {
        let store = Arc::new(MemorySecretStore::new());
        let desktop = InstallKey::load_or_create(&Shared(store.clone())).unwrap();
        let keys = VirtualKeys(Box::new(Shared(store.clone())));
        let virtual_key = InstallKey::load_or_create(&keys).unwrap();
        assert_ne!(desktop.public_key(), virtual_key.public_key());
        assert!(store.get(VIRTUAL_INSTALL_KEY_ENTRY).unwrap().is_some());
        // The same one again, and the desktop's is left as it was.
        let again = InstallKey::load_or_create(&keys).unwrap();
        assert_eq!(again.public_key(), virtual_key.public_key());
        let after = InstallKey::load_or_create(&Shared(store)).unwrap();
        assert_eq!(after.public_key(), desktop.public_key());
    }

    #[test]
    fn the_session_environment_holds_nothing_of_the_persons_session() {
        let session = Session {
            marker: "0".repeat(32),
            run: PathBuf::from("/run/user/1000/dewee-virtual/s"),
            data: PathBuf::from("/home/a/.local/share/app/computer-use-virtual/sessions/s"),
            _lock: File::open("/dev/null").unwrap(),
            cookie: [0; 16],
        };
        let persons: HashMap<&str, &str> = [
            ("HOME", "/home/a"),
            ("DISPLAY", ":0"),
            ("WAYLAND_DISPLAY", "wayland-0"),
            ("XAUTHORITY", "/home/a/.Xauthority"),
            ("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus"),
            ("XDG_RUNTIME_DIR", "/run/user/1000"),
            ("SSH_AUTH_SOCK", "/run/user/1000/ssh"),
            ("PATH", "/home/a/.local/bin:/snap/bin:/usr/bin"),
            ("LANG", "vi_VN.UTF-8"),
            ("USER", "a"),
        ]
        .into();
        let env: HashMap<&str, String> =
            environment(&session, ":7", |name| persons.get(name).map(OsString::from))
                .into_iter()
                .map(|(k, v)| (k, v.into_string().unwrap()))
                .collect();
        assert_eq!(env["LANG"], "vi_VN.UTF-8");
        assert_eq!(env["USER"], "a");
        assert_eq!(env["DISPLAY"], ":7");
        assert!(!env.contains_key("WAYLAND_DISPLAY"));
        assert!(!env.contains_key("SSH_AUTH_SOCK"));
        // Room for a socket a browser makes in it, however long the app's data folder is.
        let socket = "/.org.chromium.Chromium.XXXXXX/SingletonSocket";
        assert!(
            env["TMPDIR"].len() + socket.len() < 108,
            "{}",
            env["TMPDIR"]
        );
        assert_eq!(env["TMUX_TMPDIR"], env["TMPDIR"]);
        for (name, value) in &persons {
            if !matches!(*name, "LANG" | "USER") {
                assert_ne!(env.get(name).map(String::as_str), Some(*value), "{name}");
            }
        }
        for value in env.values() {
            assert!(!value.contains("/snap/"), "{value}");
        }
    }

    #[test]
    fn the_broker_in_the_session_keeps_no_secrets_of_its_own() {
        let store = SeededStore(Zeroizing::new("seed".into()));
        assert_eq!(
            store
                .get(INSTALL_KEY_ENTRY)
                .unwrap()
                .as_deref()
                .map(String::as_str),
            Some("seed")
        );
        assert_eq!(
            store.get("computer-use-portal-restore-token").unwrap(),
            None
        );
        assert!(store.set(INSTALL_KEY_ENTRY, "other").is_err());
    }

    #[test]
    fn a_session_that_may_not_run_starts_nothing() {
        let hello = r#"{"type":"hello","build":"app.dewee.test","platform":"linux","data_dir":"/nonexistent/dewee","server_switch_on":false,"device_opt_in":true}"#;
        let mut out = Vec::new();
        let exit = keep(
            io::Cursor::new(format!("{hello}\n").into_bytes()),
            &mut out,
            KeeperOptions {
                staging_build: true,
                secrets: Box::new(|_| unreachable!("the store is not opened")),
                broker: PathBuf::from("/nonexistent"),
            },
        );
        assert_eq!(exit, Exit::Failed);
        assert!(String::from_utf8(out).unwrap().contains("capability_off"));
    }
}
