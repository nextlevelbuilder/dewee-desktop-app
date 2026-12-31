//! The real broker binary on a Windows desktop: the Windows provider behind `hello`, the
//! install key in the Credential Manager, the global stop hotkey, and the guard that
//! releases held input.
//!
//! It registers that hotkey, presses it, and writes a credential (removed again), so it runs
//! only with `DEWEE_SELFTEST=1`, on a desktop nobody is using. It needs no Gateway.
#![cfg(all(windows, feature = "staging-build"))]

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

const BROKER: &str = env!("CARGO_BIN_EXE_dewee-device-broker");
const BUILD: &str = "app.dewee.desktop.ci-broker-check";
const PATIENCE: Duration = Duration::from_secs(30);

struct Broker {
    child: Child,
    input: ChildStdin,
    lines: Receiver<String>,
}

impl Broker {
    fn start() -> Self {
        let mut child = Command::new(BROKER)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("the broker starts");
        let input = child.stdin.take().expect("stdin");
        let output = BufReader::new(child.stdout.take().expect("stdout"));
        let (tx, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in output.lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        Self {
            child,
            input,
            lines,
        }
    }

    fn send(&mut self, message: Value) {
        writeln!(self.input, "{message}").expect("the broker reads");
    }

    fn next(&self) -> Value {
        let line = self
            .lines
            .recv_timeout(PATIENCE)
            .expect("the broker answers");
        println!("broker: {line}");
        serde_json::from_str(&line).expect("one JSON object per line")
    }

    fn hello(&mut self, data_dir: &std::path::Path) -> Value {
        self.send(json!({
            "type": "hello",
            "build": BUILD,
            "platform": "windows",
            "data_dir": data_dir.to_str().expect("a Unicode path"),
            "server_switch_on": true,
            "device_opt_in": true,
        }));
        self.next()
    }

    fn public_key(&mut self) -> String {
        self.send(json!({ "type": "public_key" }));
        let answer = self.next();
        assert_eq!(answer["type"], "public_key", "{answer}");
        answer["key"].as_str().expect("a key").to_owned()
    }

    fn shutdown(mut self) {
        self.send(json!({ "type": "shutdown" }));
        let status = self.child.wait().expect("the broker ends");
        assert!(status.success(), "{status}");
    }
}

impl Drop for Broker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// The processes `filter` picks, one "id command line" each.
fn processes(filter: &str) -> Vec<(u32, String)> {
    let script = format!(
        "Get-CimInstance Win32_Process -Filter '{filter}' | \
         ForEach-Object {{ \"$($_.ProcessId) $($_.CommandLine)\" }}"
    );
    let listed = Command::new("powershell")
        .args(["-NoProfile", "-Command", &script])
        .output()
        .expect("powershell runs");
    assert!(listed.status.success(), "{listed:?}");
    String::from_utf8_lossy(&listed.stdout)
        .lines()
        .filter_map(|line| {
            let (id, command) = line.trim().split_once(' ')?;
            Some((id.parse().ok()?, command.to_owned()))
        })
        .collect()
}

/// The broker's guard for held input, a process of its own.
fn guard_of(broker: &Broker) -> u32 {
    let started = processes(&format!("ParentProcessId={}", broker.child.id()));
    println!("the broker started: {started:?}");
    started
        .into_iter()
        .find(|(_, command)| command.contains("--release-held"))
        .expect("the held input guard is running")
        .0
}

/// The Credential Manager's name for the entry: the user, then the service.
fn credential_name() -> String {
    format!("computer-use-install-key.{BUILD}")
}

fn forget_install_key() {
    let target = credential_name();
    let _ = Command::new("cmdkey")
        .arg(format!("/delete:{target}"))
        .stdout(Stdio::null())
        .status();
}

/// Waits for the process `id` to end.
fn ends(id: u32) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !processes(&format!("ProcessId={id}")).is_empty() {
        assert!(Instant::now() < deadline, "process {id} is still running");
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn the_broker_is_ready_keeps_its_key_and_stops_on_the_hotkey() {
    if std::env::var("DEWEE_SELFTEST").as_deref() != Ok("1") {
        println!("skipped: set DEWEE_SELFTEST=1 on a desktop nobody is using");
        return;
    }
    let data = tempfile::tempdir().expect("a data folder");
    forget_install_key();

    let mut broker = Broker::start();
    let ready = broker.hello(data.path());
    assert_eq!(ready["type"], "ready", "{ready}");
    assert_eq!(ready["reads_windows"], true, "{ready}");
    let actions = ready["actions"].as_array().expect("actions");
    for action in [
        "screen.capture",
        "keyboard.type",
        "pointer.click",
        "apps.open",
    ] {
        assert!(actions.iter().any(|a| a == action), "{action}: {ready}");
    }
    let key = broker.public_key();
    assert!(key.starts_with("ed25519:"), "{key}");
    // Its guard starts with the provider, before anything can be held.
    let guard = guard_of(&broker);

    // The key stays on this computer: it does not follow a roaming profile.
    let listed = Command::new("cmdkey")
        .arg(format!("/list:{}", credential_name()))
        .output()
        .expect("cmdkey runs");
    let listed = String::from_utf8_lossy(&listed.stdout);
    println!("{listed}");
    assert!(listed.contains("Local machine persistence"), "{listed}");

    // Ctrl+Alt+Shift+Period, as the person would press it.
    let pressed = Command::new("powershell")
        .args([
            "-NoProfile",
            "-Command",
            "Add-Type -AssemblyName System.Windows.Forms; \
             [System.Windows.Forms.SendKeys]::SendWait('^%+.')",
        ])
        .status()
        .expect("powershell runs");
    assert!(pressed.success());
    let state = broker.next();
    assert_eq!(state["type"], "state", "{state}");
    assert_eq!(state["stopped"], true, "{state}");
    broker.shutdown();
    ends(guard);

    // A later start of this build is still stopped, says so at once, and reads the same key
    // back.
    let mut again = Broker::start();
    let ready = again.hello(data.path());
    assert_eq!(ready["type"], "ready", "{ready}");
    let state = again.next();
    assert_eq!(state["type"], "state", "{state}");
    assert_eq!(state["stopped"], true, "{state}");
    assert_eq!(again.public_key(), key);
    // Killed outright, the broker leaves its guard to run, release and end.
    let guard = guard_of(&again);
    again.child.kill().expect("the broker is killed");
    again.child.wait().expect("the broker ends");
    ends(guard);
    forget_install_key();
}
