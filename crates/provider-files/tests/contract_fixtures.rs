//! The vendored v1 contract's execute-time folder refusals, run against a real folder:
//! each `refused.command.*` fixture of a files action, in the folder its sidecar's `given`
//! describes, is refused with the sidecar's code.

use dewee_desktop_control::{parse_files_command, FilesAction};
use dewee_provider_files::FolderRoot;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../protocol/fixtures/v1")
}

fn read(name: &str) -> Vec<u8> {
    fs::read(fixtures().join(name)).unwrap_or_else(|e| panic!("{name}: {e}"))
}

/// Builds the sidecar's `given` entries under `granted`, with `outside` next to it
/// standing for the rest of the disk. Returns false when this platform cannot make one of
/// them without privileges.
fn build(given: &Value, granted: &Path, outside: &Path) -> bool {
    for entry in given["entries"].as_array().expect("given entries") {
        // Component by component, so the path uses this platform's separator.
        let path = entry["path"]
            .as_str()
            .expect("entry path")
            .split('/')
            .fold(granted.to_path_buf(), |p, c| p.join(c));
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        match entry["kind"].as_str().expect("entry kind") {
            "file" => fs::write(&path, b"existing content").unwrap(),
            "dir" => fs::create_dir_all(&path).unwrap(),
            "symlink" => {
                if !link_outside(&path, outside) {
                    return false;
                }
            }
            other => panic!("unknown given kind {other}"),
        }
    }
    true
}

#[cfg(unix)]
fn link_outside(link: &Path, outside: &Path) -> bool {
    std::os::unix::fs::symlink(outside, link).unwrap();
    true
}

/// A directory junction, which Windows makes without privileges; it is a reparse point
/// like a symbolic link, and refused the same way.
#[cfg(windows)]
fn link_outside(link: &Path, outside: &Path) -> bool {
    std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(outside)
        .stdout(std::process::Stdio::null())
        .status()
        .unwrap()
        .success()
}

#[cfg(not(any(unix, windows)))]
fn link_outside(_: &Path, _: &Path) -> bool {
    false
}

fn perform(
    root: &FolderRoot,
    action: &FilesAction,
) -> Result<(), dewee_desktop_control::ProviderError> {
    match action {
        FilesAction::List { path } => root.list(path).map(|_| ()),
        FilesAction::Read {
            path,
            offset_bytes,
            max_bytes,
        } => root.read(path, *offset_bytes, *max_bytes).map(|_| ()),
        FilesAction::Write {
            path,
            content,
            mode,
        } => root.write(path, content, *mode).map(|_| ()),
    }
}

#[test]
fn every_execute_time_folder_refusal_is_refused_with_its_code() {
    let mut names: Vec<String> = fs::read_dir(fixtures())
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|n| n.starts_with("refused.command.") && n.ends_with(".expect.json"))
        .collect();
    names.sort();
    let mut checked = Vec::new();
    for sidecar in &names {
        let expect: Value = serde_json::from_slice(&read(sidecar)).unwrap();
        let fixture = expect["fixture"].as_str().unwrap();
        let Ok((_, action)) = parse_files_command(&read(fixture)) else {
            continue; // a desktop refusal, checked in the broker and action-table crates
        };
        assert_eq!(expect["refused_at"], "execute", "{fixture}");
        // A high-risk command without its approval is the broker's refusal, before any
        // folder is opened; the broker's folder flow checks it.
        if expect["code"] == "approval_required" {
            continue;
        }
        let given = &expect["given"];
        // A full volume cannot be made here; the error mapping is checked in the crate's
        // unit tests instead.
        if given.get("volume_free_bytes").is_some() {
            assert_eq!(expect["code"], "file_too_large", "{fixture}");
            continue;
        }
        let tmp = tempfile::tempdir().unwrap();
        let granted = tmp.path().join("granted");
        let outside = tmp.path().join("outside");
        fs::create_dir(&granted).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("id_ed25519"), b"outside secret").unwrap();
        if !build(given, &granted, &outside) {
            continue;
        }
        let root = FolderRoot::open(&granted, None).unwrap();
        let err = perform(&root, &action).expect_err(fixture);
        assert_eq!(err.code().as_str(), expect["code"], "{fixture}");
        assert_eq!(
            fs::read(outside.join("id_ed25519")).unwrap(),
            b"outside secret"
        );
        checked.push(expect["code"].as_str().unwrap().to_owned());
    }
    checked.sort();
    assert_eq!(
        checked,
        [
            "not_a_file",
            "path_exists",
            "path_not_found",
            "wrong_resource"
        ]
    );
}
