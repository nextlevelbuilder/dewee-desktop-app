//! Every name a Linux app goes by. The id a window reports depends on how its app was
//! started (the desktop entry, the executable, or a generated `pid.` id), so a workspace rule
//! naming one of them has to reach the others too. Only the desktop entries are read from
//! disk; every rule is tested on every OS.

// Only the X11 backend, built on Linux alone, reads entries and process names.
#![cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]

use dewee_desktop_control::AppId;
use std::path::PathBuf;

/// An installed desktop entry, as far as naming an app needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopEntry {
    /// The entry's file name without `.desktop`.
    pub id: String,
    /// The name of the program its `Exec` line runs, when that names one app.
    pub program: Option<String>,
    /// The window class its windows carry (`StartupWMClass`).
    pub wm_class: Option<String>,
}

/// A running app's window: the id it reports and every other name it goes by.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunningApp {
    /// The id `windows.list` and `apps.list` give it.
    pub id: AppId,
    /// Its executable or script, the entry it was launched from and its window classes.
    pub names: Vec<String>,
}

/// The directories desktop entries are looked up in, most specific first.
pub fn application_dirs(
    data_home: Option<&str>,
    home: Option<&str>,
    data_dirs: Option<&str>,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    match data_home.filter(|d| !d.is_empty()) {
        Some(d) => dirs.push(PathBuf::from(d)),
        None => {
            if let Some(h) = home.filter(|h| !h.is_empty()) {
                dirs.push(PathBuf::from(h).join(".local/share"));
            }
        }
    }
    let system = data_dirs
        .filter(|d| !d.is_empty())
        .unwrap_or("/usr/local/share:/usr/share");
    dirs.extend(
        system
            .split(':')
            .filter(|d| !d.is_empty())
            .map(PathBuf::from),
    );
    dirs.into_iter().map(|d| d.join("applications")).collect()
}

/// Every desktop entry in `dirs`. An id found in two of them is listed twice: either may be
/// the one that started a running app, and more names only keep more out.
pub fn installed_entries(dirs: &[PathBuf]) -> Vec<DesktopEntry> {
    dirs.iter()
        .filter_map(|dir| std::fs::read_dir(dir).ok())
        .flat_map(|files| files.filter_map(Result::ok))
        .filter_map(|file| {
            let path = file.path();
            let id = path.file_name()?.to_str()?.strip_suffix(".desktop")?;
            let contents = std::fs::read_to_string(&path).ok()?;
            Some(desktop_entry(id, &contents))
        })
        .collect()
}

fn base(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// True for an executable that runs other programs, so its name does not name one app.
pub(crate) fn is_runtime(exe: &str) -> bool {
    const RUNTIMES: [&str; 22] = [
        "python", "perl", "ruby", "node", "nodejs", "java", "mono", "dotnet", "gjs", "electron",
        "wine", "qemu", "sh", "bash", "dash", "zsh", "fish", "env", "php", "lua", "tclsh", "wish",
    ];
    let base = exe.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.' || c == '-');
    RUNTIMES.contains(&base) || exe.starts_with("wine") || exe.starts_with("qemu-")
}

/// The script an interpreter runs: its first argument that is not an option. `args` are the
/// words after the interpreter's own name. None for inline code (`sh -c`, `python -c`).
pub fn script_name<'a>(args: impl IntoIterator<Item = &'a str>) -> Option<&'a str> {
    for arg in args {
        if arg == "-c" || arg == "-e" {
            return None;
        }
        if !arg.starts_with('-') && !arg.is_empty() {
            return Some(base(arg)).filter(|name| !name.is_empty());
        }
    }
    None
}

/// The words of an `Exec` line, with double quotes removed and field codes left out.
fn exec_words(exec: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut quoted = false;
    let mut chars = exec.chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => quoted = !quoted,
            '\\' if quoted => word.extend(chars.next()),
            c if c.is_whitespace() && !quoted => words.push(std::mem::take(&mut word)),
            c => word.push(c),
        }
    }
    words.push(word);
    words.retain(|w| !w.is_empty() && !(w.len() == 2 && w.starts_with('%')));
    words
}

/// The one app an `Exec` line starts, by program or script name. None when the line starts a
/// web app inside a browser, or only a launcher that names another entry.
fn exec_program(exec: &str) -> Option<String> {
    let words = exec_words(exec);
    let mut words = words.iter().map(String::as_str).peekable();
    // `env VAR=value program`.
    if words.peek().is_some_and(|w| base(w) == "env") {
        words.next();
        while words
            .peek()
            .is_some_and(|w| w.starts_with('-') || w.contains('='))
        {
            words.next();
        }
    }
    let program = base(words.next()?);
    let rest: Vec<&str> = words.collect();
    if rest
        .iter()
        .any(|w| w.starts_with("--app-id=") || w.starts_with("--app="))
    {
        return None;
    }
    if is_runtime(program) {
        return script_name(rest).map(str::to_owned);
    }
    if ["flatpak", "gtk-launch", "gapplication", "xdg-open"].contains(&program) {
        return None;
    }
    if program == "snap" {
        return script_name(rest.into_iter().skip_while(|w| *w == "run")).map(str::to_owned);
    }
    Some(program.to_owned())
}

/// Reads the `[Desktop Entry]` group of the entry `id`.
pub fn desktop_entry(id: &str, contents: &str) -> DesktopEntry {
    let mut entry = DesktopEntry {
        id: id.to_owned(),
        program: None,
        wm_class: None,
    };
    let mut in_group = false;
    for line in contents.lines().map(str::trim) {
        if line.starts_with('[') {
            in_group = line == "[Desktop Entry]";
            continue;
        }
        let Some((key, value)) = line.split_once('=').filter(|_| in_group) else {
            continue;
        };
        let value = value.trim();
        match key.trim() {
            "Exec" => entry.program = exec_program(value),
            "StartupWMClass" if !value.is_empty() => entry.wm_class = Some(value.to_owned()),
            _ => {}
        }
    }
    entry
}

/// Every other id under which the app `app` names may appear: the names the installed
/// entries that mention it give it, and the ids of the running windows that go by any of
/// them. Names are compared without regard to case, as rules are.
///
/// The answer can name more than the one app (a browser's window class brings in every
/// window reporting the browser's id). That is the safe side: it is only used to keep
/// applications out, never to let one in.
pub fn aliases(app: &AppId, entries: &[DesktopEntry], running: &[RunningApp]) -> Vec<AppId> {
    let mut names = vec![app.as_str().to_ascii_lowercase()];
    let is = |name: &Option<String>, app: &str| {
        name.as_deref().is_some_and(|n| n.eq_ignore_ascii_case(app))
    };
    for e in entries {
        if e.id.eq_ignore_ascii_case(app.as_str())
            || is(&e.program, app.as_str())
            || is(&e.wm_class, app.as_str())
        {
            names.extend(
                [Some(&e.id), e.program.as_ref(), e.wm_class.as_ref()]
                    .into_iter()
                    .flatten()
                    .map(|n| n.to_ascii_lowercase()),
            );
        }
    }
    let known = |name: &str| names.contains(&name.to_ascii_lowercase());
    let mut out: Vec<String> = running
        .iter()
        .filter(|r| known(r.id.as_str()) || r.names.iter().any(|n| known(n)))
        .map(|r| r.id.as_str().to_owned())
        .collect();
    out.extend(names);
    out.sort();
    out.dedup();
    out.into_iter()
        .filter(|n| !n.eq_ignore_ascii_case(app.as_str()))
        .filter_map(|n| AppId::new(n).ok())
        .collect()
}

/// Lock screens and authentication or passphrase prompts, by window class or instance or
/// by app id (an entry ending in `*` is a prefix). Input never goes to their windows, nor
/// to a popup of theirs holding a grab, and input is refused while one of their managed
/// windows is on screen. The list cannot name every locker or agent: add one with
/// `X11System::with_secure_owner`.
pub const SECURE_OWNERS: &[&str] = &[
    // Authentication agents and keyring prompts.
    "polkit-gnome-authentication-agent-1",
    "polkit-kde-authentication-agent-1",
    "polkit-mate-authentication-agent-1",
    "lxpolkit",
    "lxqt-policykit-agent",
    "xfce-polkit",
    "gcr-prompter",
    "pinentry*",
    "ssh-askpass*",
    "x11-ssh-askpass",
    "ksshaskpass",
    // Lock screens.
    "i3lock*",
    "slock",
    "xsecurelock",
    "xscreensaver*",
    "light-locker",
    "xlock*",
    "physlock",
    "gnome-screensaver*",
    "cinnamon-screensaver*",
    "mate-screensaver*",
    "xfce4-screensaver*",
    "kscreenlocker_greet",
];

/// True when `name` is one of `names`, ignoring case; an entry ending in `*` matches every
/// name it starts.
pub fn names_match(names: &[String], name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    names.iter().any(|n| {
        let n = n.to_ascii_lowercase();
        match n.strip_suffix('*') {
            Some(prefix) => name.starts_with(prefix),
            None => name == n,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(s: &str) -> AppId {
        AppId::new(s).unwrap()
    }

    fn entry(name: &str, lines: &str) -> DesktopEntry {
        desktop_entry(name, &format!("[Desktop Entry]\nName=X\n{lines}\n"))
    }

    fn running(app: &str, names: &[&str]) -> RunningApp {
        RunningApp {
            id: id(app),
            names: names.iter().map(|n| (*n).to_owned()).collect(),
        }
    }

    fn of(app: &str, entries: &[DesktopEntry], apps: &[RunningApp]) -> Vec<String> {
        aliases(&id(app), entries, apps)
            .iter()
            .map(|a| a.as_str().to_owned())
            .collect()
    }

    #[test]
    fn an_exec_line_names_the_program_or_script_it_starts() {
        for (exec, program) in [
            ("gedit %U", Some("gedit")),
            ("/usr/bin/nautilus --new-window", Some("nautilus")),
            (
                "env BAMF_DESKTOP_FILE_HINT=/x.desktop /snap/bin/firefox %u",
                Some("firefox"),
            ),
            ("\"/opt/My App/run\" --x", Some("run")),
            ("python3 /usr/share/tool/tool.py %F", Some("tool.py")),
            ("/usr/bin/snap run spotify", Some("spotify")),
            ("sh -c \"gedit %F\"", None),
            ("flatpak run --branch=stable org.gimp.GIMP", None),
            ("/opt/google/chrome/google-chrome --app-id=abc", None),
            ("", None),
        ] {
            assert_eq!(exec_program(exec).as_deref(), program, "{exec}");
        }
        let e = desktop_entry(
            "a",
            "[Desktop Action new]\nExec=other\n[Desktop Entry]\nExec=a-bin\nStartupWMClass=A\n",
        );
        assert_eq!(e.program.as_deref(), Some("a-bin"));
        assert_eq!(e.wm_class.as_deref(), Some("A"));
    }

    #[test]
    fn a_rule_on_an_entry_or_a_program_reaches_the_other_name() {
        let entries = [
            entry("org.gnome.TextEditor", "Exec=gnome-text-editor %U"),
            entry("org.gnome.Calculator", "Exec=gnome-calculator"),
        ];
        assert_eq!(
            of("org.gnome.TextEditor", &entries, &[]),
            ["gnome-text-editor"]
        );
        assert_eq!(
            of("GNOME-Text-Editor", &entries, &[]),
            ["org.gnome.texteditor"]
        );
        assert_eq!(of("xterm", &entries, &[]), [""; 0]);
    }

    #[test]
    fn a_running_window_under_a_generated_or_other_id_is_reached_by_its_names() {
        let entries = [
            entry("org.example.Tool", "Exec=example-tool\nStartupWMClass=Tool"),
            entry("google-chrome", "Exec=/usr/bin/google-chrome-stable %U"),
        ];
        let apps = [
            // Started from a terminal: a script, so the window's id is generated.
            running("pid.7.9.3f0c9a5e71b2", &["example-tool"]),
            // The launcher's wrapper is gone; only the window class still says which app.
            running("chrome", &["chrome", "google-chrome", "Google-chrome"]),
            running("gedit", &["gedit"]),
        ];
        let got = of("org.example.Tool", &entries, &apps);
        assert!(got.contains(&"pid.7.9.3f0c9a5e71b2".to_owned()), "{got:?}");
        assert!(!got.contains(&"gedit".to_owned()), "{got:?}");
        assert!(of("google-chrome", &entries, &apps).contains(&"chrome".to_owned()));
    }

    #[test]
    fn installed_entries_are_read_from_each_directory() {
        let dir = std::env::temp_dir().join(format!("dewee-entries-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.desktop"), "[Desktop Entry]\nExec=a-bin\n").unwrap();
        std::fs::write(dir.join("notes.txt"), "[Desktop Entry]\nExec=b\n").unwrap();
        let got = installed_entries(&[dir.join("missing"), dir.clone()]);
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(got, [entry("a", "Exec=a-bin")]);
    }

    #[test]
    fn a_script_is_the_first_argument_that_is_not_an_option() {
        assert_eq!(script_name(["-u", "/usr/bin/tool"]), Some("tool"));
        assert_eq!(script_name(["-m", "tool"]), Some("tool"));
        assert_eq!(script_name(["-c", "print()"]), None);
        assert_eq!(script_name([]), None);
    }

    #[test]
    fn entries_are_looked_up_in_the_xdg_data_directories() {
        assert_eq!(
            application_dirs(None, Some("/home/a"), None),
            [
                PathBuf::from("/home/a/.local/share/applications"),
                PathBuf::from("/usr/local/share/applications"),
                PathBuf::from("/usr/share/applications"),
            ]
        );
        assert_eq!(
            application_dirs(Some("/d"), Some("/home/a"), Some("/x::/y")),
            [
                PathBuf::from("/d/applications"),
                PathBuf::from("/x/applications"),
                PathBuf::from("/y/applications"),
            ]
        );
    }

    #[test]
    fn secure_names_match_ignoring_case_and_by_prefix() {
        let names: Vec<String> = ["pinentry*", "slock"]
            .iter()
            .map(|s| (*s).to_owned())
            .collect();
        assert!(names_match(&names, "Pinentry-gtk-2"));
        assert!(names_match(&names, "SLOCK"));
        assert!(!names_match(&names, "slocker"));
        assert!(!names_match(&names, "gedit"));
    }
}
