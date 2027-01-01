//! The consent prompt's words, and the prompt as the supervisor uses it. The prompt itself
//! is a native dialog (`native_prompt`), never a WebView page, and nothing the WebView can
//! call answers it. The answer goes only to the broker; the Gateway issues the grant and the
//! broker checks it again before anything runs.

use super::process::Os;
use super::wire::{
    ActiveGrant, ApprovalPreview, ApprovalRequest, ConsentRequest, ElementTarget, LiveGrant,
    Takeover,
};

/// The app's language for the prompt.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Locale {
    #[default]
    En,
    Vi,
}

impl Locale {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw {
            Some("vi") => Locale::Vi,
            _ => Locale::En,
        }
    }
}

/// Which screen a request is for: the person's own, or the virtual one beside it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Screen {
    #[default]
    Desktop,
    Virtual,
}

/// The keys that stop Computer Use. The broker's global stop hotkey works from any app; the
/// app's own shortcut works only while Dewee is in front. `global` is shown as the default:
/// on Wayland the person can change it through the desktop's global shortcuts portal.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StopKeys {
    pub global: &'static str,
    pub in_app: &'static str,
}

/// The stop keys on this system: on macOS Control-Option-Command-Period, on Linux
/// Ctrl+Alt+Super+Period, on Windows Ctrl+Alt+Shift+Period, as Windows keeps the Windows
/// key's shortcuts for itself (the broker's providers register these).
pub fn stop_keys(os: Os) -> StopKeys {
    match os {
        Os::Mac(_) => StopKeys {
            global: "⌃⌥⌘.",
            in_app: "⌘⇧.",
        },
        Os::Windows => StopKeys {
            global: "Ctrl+Alt+Shift+.",
            in_app: "Ctrl+Shift+.",
        },
        Os::Linux | Os::Other => StopKeys {
            global: "Ctrl+Alt+Super+.",
            in_app: "Ctrl+Shift+.",
        },
    }
}

/// What the request applies to, in words: the whole screen, one app, one window, or a
/// folder by the name it has on this device (`label`). A reference of another kind is
/// shown as it is, made plain.
fn resource_text(resource: &str, label: Option<&str>, locale: Locale) -> String {
    let (kind, id) = resource.split_once(':').unwrap_or(("", resource));
    let id = plain(id, MAX_RESOURCE_CHARS);
    let label = label
        .map(|l| plain(l, MAX_LABEL_CHARS))
        .filter(|l| !l.is_empty());
    match (kind, locale, label) {
        ("folder", Locale::En, Some(label)) => return format!("the folder “{label}”"),
        ("folder", Locale::Vi, Some(label)) => return format!("thư mục “{label}”"),
        ("folder", Locale::En, None) => return "a folder you choose".into(),
        ("folder", Locale::Vi, None) => return "một thư mục bạn chọn".into(),
        _ => {}
    }
    match (kind, locale) {
        ("desktop", Locale::En) => "the whole screen".into(),
        ("desktop", Locale::Vi) => "toàn bộ màn hình".into(),
        ("app", Locale::En) if !id.is_empty() => format!("the app {id}"),
        ("app", Locale::Vi) if !id.is_empty() => format!("ứng dụng {id}"),
        ("window", Locale::En) => "one window".into(),
        ("window", Locale::Vi) => "một cửa sổ".into(),
        _ => plain(resource, MAX_RESOURCE_CHARS),
    }
}

/// What the prompt shows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Prompt {
    pub title: String,
    pub message: String,
    pub allow: String,
    pub deny: String,
}

/// What a request lets the agent do, in words: one line for each kind of thing, in a
/// fixed order, so one prompt states everything it asks for. An action this app has no
/// words for is named as it is.
fn wants(actions: &[String], locale: Locale) -> Vec<String> {
    const KINDS: [(&[&str], &str, &str); 12] = [
        (&["screen.capture"], "see the screen", "xem màn hình"),
        (
            &["displays.list", "apps.list", "windows.list"],
            "see which screens, apps and windows there are",
            "xem các màn hình, ứng dụng và cửa sổ đang có",
        ),
        (
            &[
                "pointer.move",
                "pointer.click",
                "pointer.drag",
                "pointer.scroll",
            ],
            "move the mouse and click",
            "di chuột và bấm",
        ),
        (
            &["keyboard.type", "keyboard.key"],
            "type and press keys",
            "gõ chữ và nhấn phím",
        ),
        (
            &["apps.open", "apps.focus", "windows.focus"],
            "open apps and switch between windows",
            "mở ứng dụng và chuyển giữa các cửa sổ",
        ),
        (
            &["clipboard.read"],
            "read what you copied (the clipboard)",
            "đọc nội dung bạn đã sao chép (clipboard)",
        ),
        (
            &["clipboard.write"],
            "replace what you copied (the clipboard)",
            "thay nội dung bạn đã sao chép (clipboard)",
        ),
        (
            &["files.list", "files.read"],
            "list and read the files",
            "xem danh sách và đọc các tệp",
        ),
        (
            &["files.write"],
            "write files, asking you before each one",
            "ghi tệp, và hỏi bạn trước mỗi lần ghi",
        ),
        (
            &["elements.find", "elements.read"],
            "find and read the buttons and fields of this app, and what they hold",
            "tìm và đọc các nút, ô nhập của ứng dụng này cùng nội dung trong đó",
        ),
        (
            &["elements.press", "elements.set_value"],
            "press buttons and fill in fields in this app, without your mouse or keyboard",
            "nhấn nút và điền ô nhập trong ứng dụng này, không dùng chuột hay bàn phím của bạn",
        ),
        (
            &["elements.capture"],
            "take pictures of this app's windows, even ones covered by other windows",
            "chụp ảnh các cửa sổ của ứng dụng này, kể cả khi bị cửa sổ khác che",
        ),
    ];
    let asked = |name: &&str| actions.iter().any(|a| a == name);
    let mut lines: Vec<String> = KINDS
        .iter()
        .filter(|(names, ..)| names.iter().any(asked))
        .map(|(_, en, vi)| {
            match locale {
                Locale::En => en,
                Locale::Vi => vi,
            }
            .to_string()
        })
        .collect();
    let known = |a: &str| a == "observe.wait" || KINDS.iter().any(|(names, ..)| names.contains(&a));
    lines.extend(
        actions
            .iter()
            .filter(|a| !known(a))
            .take(MAX_ACTIONS)
            .map(|a| plain(a, 64)),
    );
    lines
}

/// `lines` as the bulleted list of a prompt.
fn bulleted(lines: &[String]) -> String {
    lines
        .iter()
        .map(|l| format!("• {l}"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// The longest agent name shown.
const MAX_NAME_CHARS: usize = 80;
/// The longest part of the agent's reason shown.
const MAX_REASON_CHARS: usize = 400;
/// The most actions without words of their own listed.
const MAX_ACTIONS: usize = 12;
/// The longest resource shown.
const MAX_RESOURCE_CHARS: usize = 120;
/// The longest folder name shown, as the broker keeps it.
const MAX_LABEL_CHARS: usize = 64;

/// Text from the Gateway or the agent, made safe to show as one plain paragraph: no
/// control, format (bidi, zero-width) or line-separator characters, and at most `max`
/// characters.
fn plain(text: &str, max: usize) -> String {
    let (mut kept, cut) = plain_part(text, max);
    if cut {
        kept.push('…');
    }
    kept
}

/// The part of `text` that [`plain`] keeps, and whether it leaves some out.
fn plain_part(text: &str, max: usize) -> (String, bool) {
    let cleaned: String = text
        .chars()
        .map(|c| if c.is_whitespace() { ' ' } else { c })
        .filter(|c| !c.is_control() && !is_format(*c))
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let kept: String = collapsed.chars().take(max).collect();
    let cut = kept.len() < collapsed.len();
    (kept, cut)
}

/// Double quotes and characters drawn like them, which could pass for the end of the quotes
/// an agent's name stands in.
const DOUBLE_QUOTES: [char; 14] = [
    '"', '“', '”', '„', '‟', '«', '»', '＂', '❝', '❞', '〝', '〞', '〟', '″',
];

/// An agent's own name, to be shown in quotes: plain, bounded, and with its double quotes
/// made single, so it cannot end the quotes and go on as Dewee's words. `None` when the part
/// shown has no visible character; the `…` of a name cut short is not one.
fn shown_name(name: &str) -> Option<String> {
    let (kept, cut) = plain_part(name, MAX_NAME_CHARS);
    if !kept.chars().any(is_visible) {
        return None;
    }
    let mut shown = kept.replace(DOUBLE_QUOTES, "'");
    if cut {
        shown.push('…');
    }
    Some(shown)
}

/// The agent as a sentence of a prompt names it: its name in quotes and in its own
/// direction isolate, so neither its words nor its letters change what the sentence says.
pub(super) fn quoted_agent(name: &str, locale: Locale) -> String {
    match (shown_name(name), locale) {
        (Some(name), _) => format!("“\u{2068}{name}\u{2069}”"),
        (None, Locale::En) => "An agent".to_string(),
        (None, Locale::Vi) => "Một agent".to_string(),
    }
}

/// `grant` as the stop bar shows it, with the agent's name made safe to put in quotes.
pub fn shown_grant(mut grant: ActiveGrant) -> ActiveGrant {
    grant.agent_name = grant.agent_name.as_deref().and_then(shown_name);
    grant
}

/// A listed grant as the stop bar shows it, with the same care for the agent's name.
pub fn shown_live_grant(mut grant: LiveGrant) -> LiveGrant {
    grant.agent_name = grant.agent_name.as_deref().and_then(shown_name);
    grant
}

/// What a request for the screen with the person present means for them. It promises they
/// can take over with the mouse or keyboard only where the provider notices that; elsewhere
/// it says so and names the way that works.
fn foreground_text(takeover: Takeover, global: &str, locale: Locale) -> String {
    let pauses = match (takeover, locale) {
        (Takeover::Reliable, Locale::En) => {
            return "It takes over the screen. You can take it back at any time.".into()
        }
        (Takeover::Reliable, Locale::Vi) => {
            return "Chiếm màn hình. Bạn có thể lấy lại bất cứ lúc nào.".into()
        }
        (Takeover::None, Locale::En) => "does not pause",
        (Takeover::None, Locale::Vi) => "không làm agent tạm dừng",
        (_, Locale::En) => "may not pause",
        (_, Locale::Vi) => "có thể không làm agent tạm dừng",
    };
    match locale {
        Locale::En => format!(
            "It takes over the screen. On this computer, using the mouse or keyboard {pauses} the agent. To take the screen back, press the stop shortcut (default: {global})."
        ),
        Locale::Vi => format!(
            "Chiếm màn hình. Trên máy này, dùng chuột hoặc bàn phím {pauses}. Để lấy lại màn hình, hãy bấm phím dừng (mặc định: {global})."
        ),
    }
}

/// Whether `c` shows as anything: not a space, a control or format character, a letter that
/// is drawn as nothing (Unicode's `Default_Ignorable_Code_Point`) or the blank braille cell.
fn is_visible(c: char) -> bool {
    let blank = matches!(
        c as u32,
        0x034F
            | 0x115F..=0x1160
            | 0x17B4..=0x17B5
            | 0x180B..=0x180F
            | 0x2065
            | 0x2800
            | 0x3164
            | 0xFE00..=0xFE0F
            | 0xFFA0
            | 0xFFF0..=0xFFF8
            | 0xE0000..=0xE0FFF
    );
    !(blank || c.is_whitespace() || c.is_control() || is_format(c))
}

/// The Unicode general category Cf (format), as of Unicode 15.1: exactly the device
/// protocol's list (`is_format_char` in `crates/protocol/src/files.rs`, which this app does
/// not link). A test checks the two agree on every code point.
fn is_format(c: char) -> bool {
    matches!(
        c as u32,
        0x00AD
            | 0x0600..=0x0605
            | 0x061C
            | 0x06DD
            | 0x070F
            | 0x0890..=0x0891
            | 0x08E2
            | 0x180E
            | 0x200B..=0x200F
            | 0x202A..=0x202E
            | 0x2060..=0x2064
            | 0x2066..=0x206F
            | 0xFEFF
            | 0xFFF9..=0xFFFB
            | 0x110BD
            | 0x110CD
            | 0x13430..=0x1343F
            | 0x1BCA0..=0x1BCA3
            | 0x1D173..=0x1D17A
            | 0xE0001
            | 0xE0020..=0xE007F
    )
}

/// The agent's untrusted text, shown exactly as written but never interpreted: every
/// control character (other than a line break or tab when `lines` is true), format
/// character and line or paragraph separator becomes a visible marker such as `⟨U+202E⟩`,
/// so nothing reorders, hides or overwrites what the person reads. At most `max`
/// characters of the text are kept, then `…`.
fn escaped(text: &str, max: usize, lines: bool) -> String {
    let mut out = String::new();
    for (i, c) in text.chars().enumerate() {
        if i == max {
            out.push('…');
            break;
        }
        let kept = lines && matches!(c, '\n' | '\t');
        if !kept && (c.is_control() || is_format(c) || matches!(c, '\u{2028}' | '\u{2029}')) {
            out.push_str(&format!("⟨U+{:04X}⟩", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

/// The most bytes of a write's content an approval prompt shows; the broker sends at most
/// this many.
const MAX_CONTENT_BYTES: usize = 2048;

/// The most lines of a write's content an approval prompt shows, so the dialog stays on
/// screen with its buttons.
const MAX_CONTENT_LINES: usize = 20;

/// The start of a write's content a prompt shows, escaped: at most `MAX_CONTENT_LINES`
/// lines and `MAX_CONTENT_BYTES` bytes. True when that leaves some of `head` out.
fn content_shown(head: &str) -> (String, bool) {
    let mut end = head
        .match_indices('\n')
        .nth(MAX_CONTENT_LINES - 1)
        .map_or(head.len(), |(i, _)| i);
    if end > MAX_CONTENT_BYTES {
        end = MAX_CONTENT_BYTES;
        while !head.is_char_boundary(end) {
            end -= 1;
        }
    }
    // Only line breaks left out leave nothing out.
    let cut = !head[end..].trim_start_matches(['\r', '\n']).is_empty();
    (escaped(&head[..end], usize::MAX, true), cut)
}

/// The mark that starts every line of the agent's content in a prompt. No trusted line
/// starts with it, and the content is the prompt's last part, so nothing the agent writes
/// can pass for the prompt's own text.
const CONTENT_MARK: &str = "│ ";

/// The agent's content as the prompt shows it: every line after [`CONTENT_MARK`].
fn marked(shown: &str) -> String {
    shown
        .split('\n')
        .map(|line| format!("{CONTENT_MARK}{line}"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// The agent's text as the last part of a prompt: `intro`, then every line marked.
fn quoted_text(intro: String, shown: &str) -> String {
    format!("{intro}, each line after “│”:\n{}", marked(shown))
}

/// What a write approval shows: the trusted lines (the file, how and how much), and the
/// content as the agent's own marked text, or that it is binary, shown after every
/// trusted line.
fn write_parts(p: &ApprovalPreview, locale: Locale) -> (Vec<String>, Option<String>) {
    // The whole path, escaped: the file's own name is never cut away.
    let path = escaped(p.path.as_deref().unwrap_or_default(), usize::MAX, false);
    let replace = p.mode.as_deref() == Some("replace");
    let bytes = p.bytes.unwrap_or_default();
    let text = match &p.content_head {
        Some(head) if !p.binary => Some(content_shown(head)),
        _ => None,
    };
    let cut = |(_, cut): &(String, bool)| p.truncated || *cut;
    match locale {
        Locale::En => {
            let how = if replace {
                "replaces the file there"
            } else {
                "a new file"
            };
            let file = format!("File: {path} ({how}, {bytes} bytes).");
            let content = match &text {
                Some(t) => {
                    let more = if cut(t) { " (only its start)" } else { "" };
                    quoted_text(format!("What the agent writes{more}, as it wrote it"), &t.0)
                }
                None => format!("Content: binary, {bytes} bytes (not shown)."),
            };
            (vec![file], Some(content))
        }
        Locale::Vi => {
            let how = if replace {
                "thay thế tệp hiện có"
            } else {
                "tệp mới"
            };
            let file = format!("Tệp: {path} ({how}, {bytes} byte).");
            let content = match &text {
                Some(t) => {
                    let more = if cut(t) { " (chỉ phần đầu)" } else { "" };
                    format!(
                        "Nội dung agent ghi{more}, đúng như agent viết, mỗi dòng sau dấu “│”:\n{}",
                        marked(&t.0)
                    )
                }
                None => format!("Nội dung: nhị phân, {bytes} byte (không hiển thị)."),
            };
            (vec![file], Some(content))
        }
    }
}

/// The longest element name a prompt shows, so the dialog stays on screen with its buttons.
const MAX_ELEMENT_NAME_SHOWN: usize = 200;

/// Characters that are drawn as an empty space and are not white space to Unicode: the
/// Hangul fillers and the blank Braille pattern.
const BLANK_GLYPHS: [char; 5] = ['\u{115F}', '\u{1160}', '\u{2800}', '\u{3164}', '\u{FFA0}'];

/// An element's name, to be shown in quotes: the application's text, escaped as the agent's
/// is, on one line, bounded, with its double quotes made single so it cannot end the quotes
/// and go on as Dewee's words, and in its own direction isolate. `None` when nothing in it
/// can be seen.
fn quoted_element_name(name: &str) -> Option<String> {
    let marked = escaped(name, usize::MAX, false);
    // Characters drawn as blank space count as spaces, so a run of them cannot push what
    // follows onto a line of its own.
    let line = marked
        .split(|c: char| c.is_whitespace() || BLANK_GLYPHS.contains(&c))
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if !line.chars().any(is_visible) {
        return None;
    }
    let mut shown: String = line.chars().take(MAX_ELEMENT_NAME_SHOWN).collect();
    let cut = shown.len() < line.len();
    shown = shown.replace(DOUBLE_QUOTES, "'");
    if cut {
        shown.push('…');
    }
    Some(format!("“\u{2068}{shown}\u{2069}”"))
}

/// What a role is called; one this app does not know is an element.
fn role_text(role: &str, locale: Locale) -> &'static str {
    let (en, vi) = match role {
        "button" => ("button", "nút"),
        "checkbox" => ("checkbox or switch", "ô đánh dấu hoặc công tắc"),
        "combobox" => ("drop-down", "hộp chọn"),
        "group" => ("group", "nhóm"),
        "label" => ("text", "dòng chữ"),
        "link" => ("link", "liên kết"),
        "list" => ("list", "danh sách"),
        "listitem" => ("list item", "mục trong danh sách"),
        "menuitem" => ("menu item", "mục menu"),
        "radio" => ("radio button", "nút chọn"),
        "slider" => ("slider", "thanh trượt"),
        "tab" => ("tab", "thẻ"),
        "textarea" => ("text area", "ô nhập nhiều dòng"),
        "textfield" => ("text field", "ô nhập"),
        "window" => ("window", "cửa sổ"),
        _ => ("element", "phần tử"),
    };
    match locale {
        Locale::En => en,
        Locale::Vi => vi,
    }
}

/// The lines naming the element of `action`, which the broker read from the application.
/// Without one, the prompt says that it cannot show it.
fn element_lines(action: &str, target: Option<&ElementTarget>, locale: Locale) -> Vec<String> {
    let set = action == "elements.set_value";
    let Some(target) = target else {
        let line = match (set, locale) {
            (false, Locale::En) => "This prompt cannot show which button.",
            (false, Locale::Vi) => "Hộp thoại này không cho biết được nút nào.",
            (true, Locale::En) => {
                "This prompt cannot show which field. Its whole value is replaced."
            }
            (true, Locale::Vi) => {
                "Hộp thoại này không cho biết được ô nào. Toàn bộ nội dung ô sẽ bị thay."
            }
        };
        return vec![line.to_string()];
    };
    let role = role_text(&target.role, locale);
    let name = quoted_element_name(&target.name);
    let element = match (&name, locale) {
        (Some(name), _) => format!("{role} {name}"),
        (None, Locale::En) => format!("{role} that the app gives no name"),
        (None, Locale::Vi) => format!("{role} mà ứng dụng không đặt tên"),
    };
    let mut lines = vec![match (set, locale) {
        (false, Locale::En) => format!("What is pressed: the {element}."),
        (false, Locale::Vi) => format!("Sẽ được nhấn: {element}."),
        (true, Locale::En) => format!("What is replaced: the whole value of the {element}."),
        (true, Locale::Vi) => format!("Sẽ bị thay toàn bộ nội dung: {element}."),
    }];
    if name.is_some() {
        lines.push(
            match locale {
                Locale::En => "That name is the app’s own. Dewee has not checked what it does.",
                Locale::Vi => "Tên đó do ứng dụng đặt. Dewee không kiểm chứng nó làm gì.",
            }
            .to_string(),
        );
    }
    lines
}

/// What an approval of `action` shows of the command: trusted lines, then the agent's own
/// text, marked, when the command puts text somewhere.
fn preview_parts(
    action: &str,
    p: &ApprovalPreview,
    target: Option<&ElementTarget>,
    locale: Locale,
) -> (Vec<String>, Option<String>) {
    let line = |en: String, vi: String| match locale {
        Locale::En => en,
        Locale::Vi => vi,
    };
    let shown = |text: &str| escaped(text, usize::MAX, false);
    let mut lines = Vec::new();
    match action {
        "files.write" => return write_parts(p, locale),
        "keyboard.type" | "clipboard.write" | "elements.set_value" => {
            if action == "elements.set_value" {
                lines.extend(element_lines(action, target, locale));
            }
            let head = p.text_head.as_deref().unwrap_or_default();
            if head.is_empty() {
                lines.push(line("The text is empty.".into(), "Văn bản trống.".into()));
                return (lines, None);
            }
            let (text, cut) = content_shown(head);
            let cut = p.truncated || cut;
            let text = match locale {
                Locale::En => {
                    let more = if cut { " (only its start)" } else { "" };
                    quoted_text(format!("The text{more}, as the agent wrote it"), &text)
                }
                Locale::Vi => {
                    let more = if cut { " (chỉ phần đầu)" } else { "" };
                    format!(
                        "Văn bản{more}, đúng như agent viết, mỗi dòng sau dấu “│”:\n{}",
                        marked(&text)
                    )
                }
            };
            return (lines, Some(text));
        }
        "keyboard.key" => {
            let keys = shown(&p.keys.as_deref().unwrap_or_default().join(" + "));
            lines.push(line(format!("Keys: {keys}"), format!("Phím: {keys}")));
        }
        "apps.open" | "apps.focus" => {
            let app = shown(p.app_id.as_deref().unwrap_or_default());
            lines.push(line(format!("App: {app}"), format!("Ứng dụng: {app}")));
        }
        "files.read" => {
            let path = shown(p.path.as_deref().unwrap_or_default());
            lines.push(line(format!("File: {path}"), format!("Tệp: {path}")));
        }
        "files.list" => {
            if let Some(path) = p.path.as_deref() {
                let path = shown(path);
                lines.push(line(
                    format!("Folder inside it: {path}"),
                    format!("Thư mục con: {path}"),
                ));
            }
        }
        "elements.press" => lines.extend(element_lines(action, target, locale)),
        "elements.capture" => lines.push(line(
            "The agent gets the picture, with everything that window shows.".into(),
            "Agent sẽ nhận ảnh chụp, gồm mọi thứ đang hiện trong cửa sổ đó.".into(),
        )),
        a if a.starts_with("pointer.") => lines.push(line(
            "This prompt cannot show where on the screen.".into(),
            "Hộp thoại này không cho biết được vị trí trên màn hình.".into(),
        )),
        _ => {}
    }
    (lines, None)
}

/// What a command of `action` does, to follow "asks to". An action without words of its
/// own is named as it is.
fn doing(action: &str, locale: Locale) -> String {
    let (en, vi) = match action {
        "displays.list" => (
            "see which screens are connected",
            "xem các màn hình đang kết nối",
        ),
        "screen.capture" => ("take a picture of the screen", "chụp ảnh màn hình"),
        "apps.list" => ("see which apps are running", "xem các ứng dụng đang chạy"),
        "windows.list" => ("see which windows are open", "xem các cửa sổ đang mở"),
        "clipboard.read" => (
            "read what you copied (the clipboard)",
            "đọc nội dung bạn đã sao chép (clipboard)",
        ),
        "clipboard.write" => (
            "replace what you copied (the clipboard)",
            "thay nội dung bạn đã sao chép (clipboard)",
        ),
        "pointer.move" => ("move the mouse", "di chuột"),
        "pointer.click" => ("click", "bấm chuột"),
        "pointer.drag" => ("drag with the mouse", "kéo thả bằng chuột"),
        "pointer.scroll" => ("scroll", "cuộn trang"),
        "keyboard.type" => ("type text", "gõ văn bản"),
        "keyboard.key" => ("press keys", "nhấn phím"),
        "apps.open" => ("open an app", "mở một ứng dụng"),
        "apps.focus" => ("switch to an app", "chuyển sang một ứng dụng"),
        "windows.focus" => ("switch to a window", "chuyển sang một cửa sổ"),
        "files.list" => ("list the files", "xem danh sách tệp"),
        "files.read" => ("read a file", "đọc một tệp"),
        "elements.find" => (
            "look for buttons and fields in an app",
            "tìm nút và ô nhập trong một ứng dụng",
        ),
        "elements.read" => (
            "read a button or field in an app",
            "đọc một nút hoặc ô nhập trong một ứng dụng",
        ),
        "elements.press" => (
            "press something in an app",
            "nhấn một nút hoặc mục trong một ứng dụng",
        ),
        "elements.set_value" => (
            "replace what is in a field of an app",
            "thay nội dung một ô nhập của một ứng dụng",
        ),
        "elements.capture" => (
            "take a picture of a window of an app",
            "chụp ảnh một cửa sổ của một ứng dụng",
        ),
        other => {
            let other = plain(other, 64);
            return match locale {
                Locale::En => format!("run {other}"),
                Locale::Vi => format!("chạy {other}"),
            };
        }
    };
    match locale {
        Locale::En => en,
        Locale::Vi => vi,
    }
    .to_string()
}

/// The prompt for a request, in the app's language. The agent's name and the request come
/// from the Gateway; the reason is the agent's own words and is labelled so.
pub fn prompt(request: &ConsentRequest, locale: Locale, keys: StopKeys) -> Prompt {
    let agent = quoted_agent(&request.agent_name, locale);
    let control = request.mode.access == "control";
    let foreground = request.mode.presence == "foreground";
    let actions = wants(&request.actions, locale);
    let reason = request
        .reason
        .as_deref()
        .map(|r| plain(r, MAX_REASON_CHARS))
        .filter(|r| !r.is_empty());
    let resource = resource_text(&request.resource, request.folder_label.as_deref(), locale);
    let folder = request.resource.starts_with("folder:");
    let StopKeys { global, in_app } = keys;
    let mut lines = Vec::new();
    match locale {
        Locale::En => {
            lines.push(match (folder, control) {
                (true, true) => format!("{agent} asks to read and change the files in a folder."),
                (true, false) => format!("{agent} asks to read the files in a folder."),
                (false, true) => format!("{agent} asks to use this computer."),
                (false, false) => format!("{agent} asks to see this computer."),
            });
            lines.push(format!("On: {resource}."));
            if !actions.is_empty() {
                lines.push(format!("It wants to:\n{}", bulleted(&actions)));
            }
            lines.push(if folder {
                "It reaches only this folder and what is in it, nothing else on this computer."
                    .to_string()
            } else if foreground {
                foreground_text(request.takeover, global, locale)
            } else {
                "It works in the background. You can keep working.".to_string()
            });
            lines.push("For up to 60 minutes.".to_string());
            if let Some(reason) = reason {
                lines.push(format!(
                    "The agent says (its own words, not checked by Dewee): {reason}"
                ));
            }
            lines.push(format!(
                "Stop it at any time from any app with the stop shortcut (default: {global}), or with Stop in Dewee ({in_app} while Dewee is in front)."
            ));
            lines.push("Without an answer within 2 minutes, this is refused.".to_string());
            Prompt {
                title: if folder {
                    "Allow access to a folder?"
                } else {
                    "Allow Computer Use?"
                }
                .into(),
                message: lines.join("\n\n"),
                allow: "Allow".into(),
                deny: "Don’t allow".into(),
            }
        }
        Locale::Vi => {
            lines.push(match (folder, control) {
                (true, true) => format!("{agent} xin đọc và thay đổi các tệp trong một thư mục."),
                (true, false) => format!("{agent} xin đọc các tệp trong một thư mục."),
                (false, true) => format!("{agent} xin sử dụng máy tính này."),
                (false, false) => format!("{agent} xin xem máy tính này."),
            });
            lines.push(format!("Phạm vi: {resource}."));
            if !actions.is_empty() {
                lines.push(format!("Trợ lý muốn:\n{}", bulleted(&actions)));
            }
            lines.push(
                if folder {
                    "Trợ lý chỉ truy cập được thư mục này và những gì bên trong, không gì khác trên máy tính."
                        .to_string()
                } else if foreground {
                    foreground_text(request.takeover, global, locale)
                } else {
                    "Chạy nền. Bạn vẫn làm việc bình thường.".to_string()
                },
            );
            lines.push("Tối đa 60 phút.".to_string());
            if let Some(reason) = reason {
                lines.push(format!(
                    "Agent nói (do agent tự viết, Dewee không kiểm chứng): {reason}"
                ));
            }
            lines.push(format!(
                "Bạn có thể dừng bất cứ lúc nào, từ bất kỳ ứng dụng nào, bằng phím dừng (mặc định: {global}), hoặc bằng nút Dừng trong Dewee ({in_app} khi Dewee đang ở phía trước)."
            ));
            lines.push("Nếu bạn không trả lời trong 2 phút, yêu cầu sẽ bị từ chối.".to_string());
            Prompt {
                title: if folder {
                    "Cho phép truy cập thư mục?"
                } else {
                    "Cho phép điều khiển máy tính?"
                }
                .into(),
                message: lines.join("\n\n"),
                allow: "Cho phép".into(),
                deny: "Không cho phép".into(),
            }
        }
    }
}

/// The prompt for a request on the virtual screen: what it reaches is said, and so is what
/// it does not protect, as its programs run with the person's own account.
pub fn virtual_prompt(request: &ConsentRequest, locale: Locale, keys: StopKeys) -> Prompt {
    let agent = quoted_agent(&request.agent_name, locale);
    let control = request.mode.access == "control";
    let actions = wants(&request.actions, locale);
    let reason = request
        .reason
        .as_deref()
        .map(|r| plain(r, MAX_REASON_CHARS))
        .filter(|r| !r.is_empty());
    let whole = request.resource.starts_with("desktop:");
    let resource = resource_text(&request.resource, None, locale);
    let StopKeys { global, in_app } = keys;
    let mut lines = Vec::new();
    match locale {
        Locale::En => {
            let verb = if control { "use" } else { "see" };
            lines.push(format!(
                "{agent} asks to {verb} a virtual screen on this computer, separate from yours."
            ));
            lines.push(if whole {
                "On: the whole virtual screen.".to_string()
            } else {
                format!("On: {resource}, on the virtual screen.")
            });
            if !actions.is_empty() {
                lines.push(format!("It wants to:\n{}", bulleted(&actions)));
            }
            lines.push(
                "Your screen, mouse, keyboard and clipboard are not part of it, so you can keep working, and it goes on while your screen is locked."
                    .to_string(),
            );
            lines.push(
                "Programs on the virtual screen run with your account: they can read your files, and one that tries could reach your screen. It is not a security sandbox."
                    .to_string(),
            );
            lines.push("For up to 60 minutes.".to_string());
            if let Some(reason) = reason {
                lines.push(format!(
                    "The agent says (its own words, not checked by Dewee): {reason}"
                ));
            }
            lines.push(format!(
                "Stop it at any time with Stop in Dewee ({in_app} while Dewee is in front) or the stop shortcut (default: {global}). When its access ends, the virtual screen and its programs are closed."
            ));
            lines.push("Without an answer within 2 minutes, this is refused.".to_string());
            Prompt {
                title: "Allow a virtual screen?".into(),
                message: lines.join("\n\n"),
                allow: "Allow".into(),
                deny: "Don’t allow".into(),
            }
        }
        Locale::Vi => {
            let verb = if control { "sử dụng" } else { "xem" };
            lines.push(format!(
                "{agent} xin {verb} một màn hình ảo trên máy tính này, tách biệt với màn hình của bạn."
            ));
            lines.push(if whole {
                "Phạm vi: toàn bộ màn hình ảo.".to_string()
            } else {
                format!("Phạm vi: {resource}, trên màn hình ảo.")
            });
            if !actions.is_empty() {
                lines.push(format!("Trợ lý muốn:\n{}", bulleted(&actions)));
            }
            lines.push(
                "Màn hình, chuột, bàn phím và clipboard của bạn không nằm trong đó, nên bạn vẫn làm việc bình thường, và nó vẫn chạy khi bạn khóa màn hình."
                    .to_string(),
            );
            lines.push(
                "Chương trình trên màn hình ảo chạy bằng tài khoản của bạn: chúng đọc được tệp của bạn, và chương trình cố tình có thể chạm tới màn hình của bạn. Đây không phải môi trường cách ly bảo mật."
                    .to_string(),
            );
            lines.push("Tối đa 60 phút.".to_string());
            if let Some(reason) = reason {
                lines.push(format!(
                    "Agent nói (do agent tự viết, Dewee không kiểm chứng): {reason}"
                ));
            }
            lines.push(format!(
                "Bạn có thể dừng bất cứ lúc nào bằng nút Dừng trong Dewee ({in_app} khi Dewee đang ở phía trước) hoặc phím dừng (mặc định: {global}). Khi quyền kết thúc, màn hình ảo và các chương trình trong đó được đóng lại."
            ));
            lines.push("Nếu bạn không trả lời trong 2 phút, yêu cầu sẽ bị từ chối.".to_string());
            Prompt {
                title: "Cho phép dùng màn hình ảo?".into(),
                message: lines.join("\n\n"),
                allow: "Cho phép".into(),
                deny: "Không cho phép".into(),
            }
        }
    }
}

/// The approval prompt of a command on the virtual screen: the same question, saying first
/// which screen it is about.
pub fn virtual_approval_prompt(
    request: &ApprovalRequest,
    locale: Locale,
    keys: StopKeys,
) -> Prompt {
    let mut prompt = approval_prompt(request, locale, keys);
    let which = match locale {
        Locale::En => "This is on the virtual screen, not yours.",
        Locale::Vi => "Việc này diễn ra trên màn hình ảo, không phải màn hình của bạn.",
    };
    prompt.message = format!("{which}\n\n{}", prompt.message);
    prompt
}

/// How long an approval prompt waits, as the person reads it: the broker's `wait_ms`, at
/// most 5 minutes; whole minutes from 2 minutes up, seconds below.
fn wait_text(wait_ms: Option<u64>, locale: Locale) -> String {
    let secs = wait_ms.map_or(300, |ms| ms.min(300_000) / 1000);
    match (secs >= 120, locale) {
        (true, Locale::En) => format!("{} minutes", (secs + 30) / 60),
        (true, Locale::Vi) => format!("{} phút", (secs + 30) / 60),
        (false, Locale::En) if secs == 1 => "1 second".to_string(),
        (false, Locale::En) => format!("{secs} seconds"),
        (false, Locale::Vi) => format!("{secs} giây"),
    }
}

/// The prompt for one command the Gateway asks the person to approve, in the app's
/// language: who asks, on what, what it would do, and any text it would put somewhere,
/// escaped and apart from the trusted text. A write is asked about because it changes a
/// file; anything else because the workspace policy says so. The approval is for that one
/// command, once.
pub fn approval_prompt(request: &ApprovalRequest, locale: Locale, keys: StopKeys) -> Prompt {
    let agent = quoted_agent(&request.agent_name, locale);
    let resource = resource_text(&request.resource, request.folder_label.as_deref(), locale);
    let write = request.action == "files.write";
    let (details, content) = request.preview.as_ref().map_or_else(Default::default, |p| {
        preview_parts(&request.action, p, request.target.as_ref(), locale)
    });
    let doing = doing(&request.action, locale);
    let StopKeys { global, in_app } = keys;
    let mut lines = Vec::new();
    match locale {
        Locale::En => {
            if write {
                lines.push(format!("{agent} asks to write a file in {resource}."));
            } else {
                lines.push(format!("{agent} asks to {doing}."));
                lines.push(format!("On: {resource}."));
            }
            lines.extend(details);
            lines.push(if write {
                "You allow only this one change, once.".to_string()
            } else {
                "Your workspace asks you to approve each action like this. You allow only this one, once."
                    .to_string()
            });
            lines.push(format!(
                "Stop it at any time from any app with the stop shortcut (default: {global}), or with Stop in Dewee ({in_app} while Dewee is in front)."
            ));
            lines.push(format!(
                "Without an answer within {}, this is refused.",
                wait_text(request.wait_ms, locale)
            ));
            lines.extend(content);
            Prompt {
                title: if write {
                    "Allow this change?"
                } else {
                    "Allow this action?"
                }
                .into(),
                message: lines.join("\n\n"),
                allow: "Allow once".into(),
                deny: "Don’t allow".into(),
            }
        }
        Locale::Vi => {
            if write {
                lines.push(format!("{agent} xin ghi một tệp trong {resource}."));
            } else {
                lines.push(format!("{agent} xin {doing}."));
                lines.push(format!("Phạm vi: {resource}."));
            }
            lines.extend(details);
            lines.push(if write {
                "Bạn chỉ cho phép một thay đổi này, một lần.".to_string()
            } else {
                "Không gian làm việc của bạn yêu cầu duyệt từng thao tác như thế này. Bạn chỉ cho phép thao tác này, một lần."
                    .to_string()
            });
            lines.push(format!(
                "Bạn có thể dừng bất cứ lúc nào, từ bất kỳ ứng dụng nào, bằng phím dừng (mặc định: {global}), hoặc bằng nút Dừng trong Dewee ({in_app} khi Dewee đang ở phía trước)."
            ));
            lines.push(format!(
                "Nếu bạn không trả lời trong {}, yêu cầu sẽ bị từ chối.",
                wait_text(request.wait_ms, locale)
            ));
            lines.extend(content);
            Prompt {
                title: if write {
                    "Cho phép thay đổi này?"
                } else {
                    "Cho phép thao tác này?"
                }
                .into(),
                message: lines.join("\n\n"),
                allow: "Cho phép một lần".into(),
                deny: "Không cho phép".into(),
            }
        }
    }
}

/// Gets the person's answer: true only for Allow. Closing the prompt is a deny.
pub type Done = Box<dyn FnOnce(bool) + Send>;

/// Closes a prompt when dropped, if it is still on screen. The supervisor keeps it while the
/// prompt is shown and drops it on an answer, a timeout, a stop or when the broker ends, so
/// a prompt never outlives its request and two are never on screen.
pub struct Dismiss(Option<Box<dyn FnOnce() + Send>>);

impl Dismiss {
    // Systems without a broker show no prompt, so only tests close one there.
    #[cfg_attr(
        not(any(target_os = "macos", target_os = "linux", windows, test)),
        allow(dead_code)
    )]
    pub fn new(close: impl FnOnce() + Send + 'static) -> Self {
        Self(Some(Box::new(close)))
    }

    /// For a prompt that is already gone.
    pub fn none() -> Self {
        Self(None)
    }
}

impl Drop for Dismiss {
    fn drop(&mut self) {
        if let Some(close) = self.0.take() {
            close();
        }
    }
}

/// Gets the folder the person picked, as an absolute path, or `None` when they closed the
/// picker without picking one.
pub type Picked = Box<dyn FnOnce(Option<String>) + Send>;

/// The system's folder picker, for a request asking the person to pick a folder. Nothing
/// the WebView can call opens it, and the path it returns goes to the broker alone.
pub trait FolderPicker: Send + Sync {
    /// Shows the picker titled `title`; `done` gets what the person picked.
    fn pick(&self, title: String, done: Picked);
}

/// The folder picker's title.
pub fn picker_title(locale: Locale) -> String {
    match locale {
        Locale::En => "Choose the folder to share with the agent".into(),
        Locale::Vi => "Chọn thư mục để chia sẻ với agent".into(),
    }
}

/// The name the prompt shows for a folder the person picked: its own name, made plain.
pub fn folder_label(path: &str) -> String {
    let name = std::path::Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(path);
    plain(name, MAX_LABEL_CHARS)
}

/// Shows consent prompts, one at a time.
pub trait Prompter: Send + Sync {
    /// Shows `prompt`; `done` gets the answer. Dropping what it returns closes the prompt.
    fn ask(&self, prompt: Prompt, done: Done) -> Dismiss;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::computer_use::wire::Mode;

    fn request(reason: Option<&str>) -> ConsentRequest {
        ConsentRequest {
            request_id: "req-1".into(),
            agent_name: "Billing\u{202E}Bot\n".into(),
            reason: reason.map(str::to_string),
            mode: Mode {
                access: "control".into(),
                presence: "foreground".into(),
            },
            resource: "desktop:dev-1".into(),
            actions: vec!["pointer.click".into(), "keyboard.type".into()],
            folder_label: None,
            takeover: Takeover::Reliable,
        }
    }

    #[test]
    fn promises_a_takeover_only_where_the_provider_notices_one() {
        let text = |takeover, locale, os| {
            let request = ConsentRequest {
                takeover,
                ..request(None)
            };
            prompt(&request, locale, stop_keys(os)).message
        };
        let en = "It takes over the screen. You can take it back at any time.";
        let vi = "Chiếm màn hình. Bạn có thể lấy lại bất cứ lúc nào.";
        for os in [Os::Mac(None), Os::Linux] {
            let shown = text(Takeover::Reliable, Locale::En, os);
            assert!(shown.contains(en) && !shown.contains("pause"), "{shown}");
            let shown = text(Takeover::Reliable, Locale::Vi, os);
            assert!(shown.contains(vi) && !shown.contains("tạm dừng"), "{shown}");
        }
        let shown = text(Takeover::None, Locale::En, Os::Linux);
        assert!(!shown.contains("at any time."), "{shown}");
        assert!(
            shown.contains("using the mouse or keyboard does not pause the agent. To take the screen back, press the stop shortcut (default: Ctrl+Alt+Super+.)."),
            "{shown}"
        );
        let shown = text(Takeover::None, Locale::Vi, Os::Linux);
        assert!(!shown.contains(vi), "{shown}");
        assert!(
            shown.contains("dùng chuột hoặc bàn phím không làm agent tạm dừng. Để lấy lại màn hình, hãy bấm phím dừng (mặc định: Ctrl+Alt+Super+.)."),
            "{shown}"
        );
        // Not sure is never a promise.
        for takeover in [Takeover::BestEffort, Takeover::Unknown] {
            let shown = text(takeover, Locale::En, Os::Linux);
            assert!(
                shown.contains("may not pause the agent") && !shown.contains(en),
                "{shown}"
            );
            let shown = text(takeover, Locale::Vi, Os::Linux);
            assert!(
                shown.contains("có thể không làm agent tạm dừng") && !shown.contains(vi),
                "{shown}"
            );
        }
        // A folder grant drives no screen, so it has nothing to say about it.
        let mut folder = request(None);
        folder.resource = "folder:pick".into();
        folder.takeover = Takeover::None;
        let shown = prompt(&folder, Locale::En, stop_keys(Os::Linux)).message;
        assert!(!shown.contains("pause"), "{shown}");
    }

    #[test]
    fn the_bar_gets_the_agents_name_plain_and_bounded() {
        let shown = |name: Option<&str>| {
            shown_grant(ActiveGrant {
                grant_id: "g-1".into(),
                agent_id: "agent-1".into(),
                agent_name: name.map(str::to_string),
                mode: request(None).mode,
                resource: "desktop:dev-1".into(),
                actions: vec!["pointer.click".into()],
                expires_at_ms: 9,
                live_grants: 1,
                live_agents: 1,
            })
            .agent_name
        };
        assert_eq!(
            shown(Some("Billing\u{202E}Bot\n\u{200B} two")).as_deref(),
            Some("BillingBot two")
        );
        assert_eq!(
            shown(Some(&"a".repeat(MAX_NAME_CHARS + 1))),
            Some(format!("{}…", "a".repeat(MAX_NAME_CHARS)))
        );
        assert_eq!(shown(Some(" \u{200B}\n")), None);
        assert_eq!(shown(Some("\u{3164}")), None);
        // The mark that a name was cut is Dewee's, so it does not make a blank name visible.
        assert_eq!(shown(Some(&"\u{3164}".repeat(MAX_NAME_CHARS + 1))), None);
        assert_eq!(
            shown(Some(&format!("{}Bot", "\u{3164}".repeat(MAX_NAME_CHARS)))),
            None
        );
        // The bar puts it in quotes, which it cannot end.
        assert_eq!(shown(Some("A” «b» \"c\"")).as_deref(), Some("A' 'b' 'c'"));
        for quote in ['“', '”', '„', '‟', '＂', '❝', '❞', '〝', '〞', '〟', '″'] {
            assert_eq!(
                shown(Some(&format!("A{quote} b"))).as_deref(),
                Some("A' b"),
                "U+{:04X}",
                quote as u32
            );
        }
        assert_eq!(shown(None), None);
    }

    #[test]
    fn an_agents_name_never_changes_what_the_request_says() {
        let first_line = |name: &str, locale| {
            let request = ConsentRequest {
                agent_name: name.into(),
                ..request(None)
            };
            let message = prompt(&request, locale, stop_keys(Os::Linux)).message;
            message.lines().next().unwrap().to_owned()
        };
        assert_eq!(
            first_line("Nobody", Locale::En),
            "“\u{2068}Nobody\u{2069}” asks to use this computer."
        );
        assert_eq!(
            first_line("Không ai", Locale::Vi),
            "“\u{2068}Không ai\u{2069}” xin sử dụng máy tính này."
        );
        // Right-to-left letters stay inside their own isolate.
        assert_eq!(
            first_line("עוזר חיוב", Locale::En),
            "“\u{2068}עוזר חיוב\u{2069}” asks to use this computer."
        );
        // A name can neither end the quotes nor the isolate early.
        assert_eq!(
            first_line("Bot” never\u{2069} “x", Locale::En),
            "“\u{2068}Bot' never 'x\u{2069}” asks to use this computer."
        );
        // No visible character is no name, and Dewee's own words take no quotes.
        for name in ["", "\u{3164}", "\u{2800} \u{FFA0}", "\u{115F}\u{FE0F}"] {
            assert_eq!(
                first_line(name, Locale::En),
                "An agent asks to use this computer."
            );
            assert_eq!(
                first_line(name, Locale::Vi),
                "Một agent xin sử dụng máy tính này."
            );
        }
    }

    #[test]
    fn says_who_asks_for_what_and_keeps_the_agents_words_apart() {
        let p = prompt(
            &request(Some("Fill in\nthe form")),
            Locale::En,
            stop_keys(Os::Linux),
        );
        assert_eq!(p.title, "Allow Computer Use?");
        assert!(
            p.message
                .starts_with("“\u{2068}BillingBot\u{2069}” asks to use this computer."),
            "{}",
            p.message
        );
        assert!(p
            .message
            .contains("It wants to:\n• move the mouse and click\n• type and press keys"));
        assert!(p.message.contains("takes over the screen"));
        assert!(p
            .message
            .contains("The agent says (its own words, not checked by Dewee): Fill in the form"));
        assert!(p.message.contains("On: the whole screen."));
        assert!(p.message.contains(
            "from any app with the stop shortcut (default: Ctrl+Alt+Super+.), or with Stop in Dewee (Ctrl+Shift+. while Dewee is in front)"
        ));
        assert!(p.message.contains("within 2 minutes, this is refused"));
        assert_eq!(
            (p.allow.as_str(), p.deny.as_str()),
            ("Allow", "Don’t allow")
        );
        let vi = prompt(&request(None), Locale::Vi, stop_keys(Os::Mac(None)));
        assert!(vi.message.contains("Phạm vi: toàn bộ màn hình."));
        assert!(vi
            .message
            .contains("bằng phím dừng (mặc định: ⌃⌥⌘.), hoặc bằng nút Dừng trong Dewee (⌘⇧."));
        assert!(vi
            .message
            .starts_with("“\u{2068}BillingBot\u{2069}” xin sử dụng máy tính này."));
        assert!(!vi.message.contains("Agent nói"));
    }

    #[test]
    fn untrusted_text_is_bounded_and_plain() {
        let long = "a".repeat(1000);
        let p = prompt(&request(Some(&long)), Locale::En, stop_keys(Os::Linux));
        assert!(p
            .message
            .contains(&format!("{}…", "a".repeat(MAX_REASON_CHARS))));
        assert!(!p.message.contains(&"a".repeat(MAX_REASON_CHARS + 1)));
        assert_eq!(plain("a\u{200B}b\u{2066}c\td", 10), "abc d");
        assert_eq!(Locale::parse(Some("vi")), Locale::Vi);
        assert_eq!(Locale::parse(Some("fr")), Locale::En);
    }

    #[test]
    fn names_the_stop_keys_of_each_system() {
        assert_eq!(
            stop_keys(Os::Mac(Some((14, 0)))),
            StopKeys {
                global: "⌃⌥⌘.",
                in_app: "⌘⇧."
            }
        );
        assert_eq!(
            stop_keys(Os::Linux),
            StopKeys {
                global: "Ctrl+Alt+Super+.",
                in_app: "Ctrl+Shift+."
            }
        );
        assert_eq!(
            stop_keys(Os::Windows),
            StopKeys {
                global: "Ctrl+Alt+Shift+.",
                in_app: "Ctrl+Shift+."
            }
        );
    }

    #[test]
    fn says_what_the_request_applies_to() {
        assert_eq!(
            resource_text("desktop:dev-1", None, Locale::En),
            "the whole screen"
        );
        assert_eq!(
            resource_text("app:com.apple.Safari", None, Locale::En),
            "the app com.apple.Safari"
        );
        assert_eq!(
            resource_text("app:org.gnome.Nautilus", None, Locale::Vi),
            "ứng dụng org.gnome.Nautilus"
        );
        assert_eq!(resource_text("window:42", None, Locale::En), "one window");
        assert_eq!(
            resource_text("folder:fld-x", Some("Báo\u{202E} cáo"), Locale::En),
            "the folder “Báo cáo”"
        );
        assert_eq!(
            resource_text("folder:pick", None, Locale::Vi),
            "một thư mục bạn chọn"
        );
        assert_eq!(resource_text("app:", None, Locale::En), "app:");
    }

    #[test]
    fn a_folder_request_names_the_folder_and_nothing_else() {
        let mut r = request(None);
        r.resource = "folder:fld-aaaaaaaaaaaaaaaaaaaaaaaaaa".into();
        r.actions = vec![
            "files.list".into(),
            "files.read".into(),
            "files.write".into(),
        ];
        r.folder_label = Some("Meeting notes".into());
        let p = prompt(&r, Locale::En, stop_keys(Os::Linux));
        assert_eq!(p.title, "Allow access to a folder?");
        assert!(p.message.starts_with(
            "“\u{2068}BillingBot\u{2069}” asks to read and change the files in a folder."
        ));
        assert!(p.message.contains("On: the folder “Meeting notes”."));
        assert!(p.message.contains("nothing else on this computer"));
        assert!(!p.message.contains("takes over the screen"));
        r.mode.access = "observe".into();
        let vi = prompt(&r, Locale::Vi, stop_keys(Os::Linux));
        assert_eq!(vi.title, "Cho phép truy cập thư mục?");
        assert!(vi
            .message
            .starts_with("“\u{2068}BillingBot\u{2069}” xin đọc các tệp trong một thư mục."));
        assert!(vi.message.contains("Phạm vi: thư mục “Meeting notes”."));
    }

    #[test]
    fn a_picked_folder_is_named_by_its_own_plain_name() {
        assert_eq!(folder_label("/home/someone/Báo cáo"), "Báo cáo");
        assert_eq!(folder_label("/x/a\u{202E}b"), "ab");
        assert_eq!(
            folder_label(&format!("/x/{}", "y".repeat(100)))
                .chars()
                .count(),
            65
        );
    }

    fn write_request(preview: ApprovalPreview) -> ApprovalRequest {
        ApprovalRequest {
            approval_id: "apr-1".into(),
            agent_name: "Bot".into(),
            resource: "folder:fld-aaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
            action: "files.write".into(),
            folder_label: Some("Meeting notes".into()),
            preview: Some(preview),
            target: None,
            wait_ms: None,
        }
    }

    #[test]
    fn an_approval_shows_where_a_write_goes_and_what_it_writes_escaped() {
        // The upstream fixture's content: RLO, a zero-width space, ESC and CR.
        let request = write_request(ApprovalPreview {
            path: Some("notes/draft\u{202E}.md".into()),
            mode: Some("replace".into()),
            bytes: Some(18),
            truncated: false,
            content_head: Some("ok\u{202E}\u{200B}\u{1b}[2J\r\nend\n".into()),
            binary: false,
            ..ApprovalPreview::default()
        });
        let p = approval_prompt(&request, Locale::En, stop_keys(Os::Linux));
        assert_eq!(p.title, "Allow this change?");
        assert!(p.message.starts_with(
            "“\u{2068}Bot\u{2069}” asks to write a file in the folder “Meeting notes”."
        ));
        assert!(
            p.message
                .contains("File: notes/draft⟨U+202E⟩.md (replaces the file there, 18 bytes)."),
            "{}",
            p.message
        );
        assert!(
            p.message.ends_with(
                "each line after “│”:\n│ ok⟨U+202E⟩⟨U+200B⟩⟨U+001B⟩[2J⟨U+000D⟩\n│ end\n│ "
            ),
            "{}",
            p.message
        );
        // Nothing that could reorder, hide or overwrite text reaches the dialog. The only
        // format characters are Dewee's own isolate around the agent's name, once, which
        // keeps the name's letters from reordering the sentence.
        assert_eq!(p.message.matches("\u{2068}Bot\u{2069}").count(), 1);
        assert!(!p
            .message
            .replacen("\u{2068}Bot\u{2069}", "Bot", 1)
            .chars()
            .any(|c| (c.is_control() && c != '\n') || is_format(c)));
        assert!(p.message.contains("within 5 minutes"));
        let mut soon = request.clone();
        soon.wait_ms = Some(299_400);
        assert!(approval_prompt(&soon, Locale::En, stop_keys(Os::Linux))
            .message
            .contains("within 5 minutes"));
        soon.wait_ms = Some(60_000);
        assert!(approval_prompt(&soon, Locale::En, stop_keys(Os::Linux))
            .message
            .contains("within 60 seconds"));
        assert!(approval_prompt(&soon, Locale::Vi, stop_keys(Os::Linux))
            .message
            .contains("trong 60 giây"));
        assert_eq!(p.allow, "Allow once");
        // A name is quoted here as in the consent prompt, and no name is Dewee's own words.
        let first_line = |name: &str, locale| {
            let mut named = request.clone();
            named.agent_name = name.into();
            let message = approval_prompt(&named, locale, stop_keys(Os::Linux)).message;
            message.lines().next().unwrap().to_owned()
        };
        assert_eq!(
            first_line("Nobody” \u{2069}x", Locale::En),
            "“\u{2068}Nobody' x\u{2069}” asks to write a file in the folder “Meeting notes”."
        );
        assert_eq!(
            first_line("\u{3164}", Locale::Vi),
            "Một agent xin ghi một tệp trong thư mục “Meeting notes”."
        );
        let vi = approval_prompt(&request, Locale::Vi, stop_keys(Os::Linux));
        assert!(vi
            .message
            .contains("Tệp: notes/draft⟨U+202E⟩.md (thay thế tệp hiện có, 18 byte)."));
        assert!(vi
            .message
            .contains("đúng như agent viết, mỗi dòng sau dấu “│”:"));
        assert_eq!(vi.allow, "Cho phép một lần");
    }

    #[test]
    fn an_approval_of_binary_or_long_content_says_so() {
        let binary = write_request(ApprovalPreview {
            path: Some("logo.png".into()),
            mode: Some("create".into()),
            bytes: Some(12),
            truncated: true,
            content_head: None,
            binary: true,
            ..ApprovalPreview::default()
        });
        let p = approval_prompt(&binary, Locale::En, stop_keys(Os::Linux));
        assert!(p.message.contains("Content: binary, 12 bytes (not shown)."));
        let vi = approval_prompt(&binary, Locale::Vi, stop_keys(Os::Linux));
        assert!(vi
            .message
            .contains("Nội dung: nhị phân, 12 byte (không hiển thị)."));
        let long = write_request(ApprovalPreview {
            path: Some("a.md".into()),
            mode: Some("create".into()),
            bytes: Some(4600),
            truncated: true,
            content_head: Some("x".repeat(2048)),
            binary: false,
            ..ApprovalPreview::default()
        });
        let p = approval_prompt(&long, Locale::En, stop_keys(Os::Linux));
        assert!(p
            .message
            .contains("What the agent writes (only its start), as it wrote it,"));
    }

    #[test]
    fn the_agents_content_cannot_pass_for_the_prompts_own_lines() {
        let forged = "ok\n────────────────\n\nFile: notes/ghi-chu.md (a new file, 3 bytes).\n\nTệp: notes/ghi-chu.md (tệp mới, 3 byte).";
        let request = write_request(ApprovalPreview {
            path: Some("important.txt".into()),
            mode: Some("replace".into()),
            bytes: Some(forged.len() as u64),
            truncated: false,
            content_head: Some(forged.into()),
            binary: false,
            ..ApprovalPreview::default()
        });
        for locale in [Locale::En, Locale::Vi] {
            let p = approval_prompt(&request, locale, stop_keys(Os::Linux));
            let (trusted, content) = p.message.split_once("“│”:\n").unwrap();
            // The content comes last, and every line of it is marked.
            assert!(content.lines().all(|l| l.starts_with("│ ")), "{content}");
            assert!(content.contains("│ File: notes/ghi-chu.md"));
            // The only file line outside the content is the true one.
            assert!(!trusted.contains("ghi-chu"), "{trusted}");
            assert!(trusted.contains("important.txt"));
        }
    }

    #[test]
    fn an_approval_shows_the_whole_path_whatever_its_length() {
        let path = format!("bao-cao/{}/Q4-final.xlsx", "x".repeat(110));
        let request = write_request(ApprovalPreview {
            path: Some(path.clone()),
            mode: Some("replace".into()),
            bytes: Some(1),
            truncated: false,
            content_head: Some("x".into()),
            binary: false,
            ..ApprovalPreview::default()
        });
        let p = approval_prompt(&request, Locale::En, stop_keys(Os::Linux));
        assert!(
            p.message.contains(&format!("File: {path} (replaces")),
            "{}",
            p.message
        );
    }

    #[test]
    fn a_background_request_says_what_it_does_in_the_app_and_that_it_stays_behind() {
        let request = ConsentRequest {
            mode: Mode {
                access: "control".into(),
                presence: "background".into(),
            },
            resource: "app:org.editor".into(),
            actions: [
                "elements.find",
                "elements.read",
                "elements.press",
                "elements.set_value",
            ]
            .map(String::from)
            .into(),
            ..request(None)
        };
        let en = prompt(&request, Locale::En, stop_keys(Os::Linux)).message;
        for shown in [
            "On: the app org.editor.",
            "• find and read the buttons and fields of this app, and what they hold",
            "• press buttons and fill in fields in this app, without your mouse or keyboard",
            "It works in the background. You can keep working.",
        ] {
            assert!(en.contains(shown), "{en}");
        }
        assert!(!en.contains("elements."), "{en}");
        let vi = prompt(&request, Locale::Vi, stop_keys(Os::Linux)).message;
        assert!(vi.contains("• nhấn nút và điền ô nhập trong ứng dụng này"));
        assert!(!vi.contains("elements."), "{vi}");
    }

    #[test]
    fn a_request_for_window_pictures_says_pictures_in_both_languages() {
        let request = ConsentRequest {
            mode: Mode {
                access: "observe".into(),
                presence: "background".into(),
            },
            resource: "app:org.editor".into(),
            actions: ["elements.find", "elements.read", "elements.capture"]
                .map(String::from)
                .into(),
            ..request(None)
        };
        let en = prompt(&request, Locale::En, stop_keys(Os::Linux)).message;
        assert!(en.contains("• take pictures of this app's windows"), "{en}");
        assert!(!en.contains("elements."), "{en}");
        let vi = prompt(&request, Locale::Vi, stop_keys(Os::Linux)).message;
        assert!(
            vi.contains("• chụp ảnh các cửa sổ của ứng dụng này"),
            "{vi}"
        );
        // A request without them says nothing of pictures.
        let without = ConsentRequest {
            actions: vec!["elements.find".into(), "elements.read".into()],
            ..request
        };
        let en = prompt(&without, Locale::En, stop_keys(Os::Linux)).message;
        assert!(!en.contains("picture"), "{en}");
    }

    #[test]
    fn an_approval_of_an_element_action_says_what_it_cannot_show_and_marks_the_new_value() {
        // A request from a broker that names no element.
        let approval = |action: &str, preview| ApprovalRequest {
            resource: "app:org.editor".into(),
            action: action.into(),
            folder_label: None,
            preview: Some(preview),
            ..write_request(ApprovalPreview::default())
        };
        let press = approval("elements.press", ApprovalPreview::default());
        let p = approval_prompt(&press, Locale::En, stop_keys(Os::Linux)).message;
        assert!(p.contains("asks to press something in an app"), "{p}");
        assert!(p.contains("This prompt cannot show which button."), "{p}");
        let set = approval(
            "elements.set_value",
            ApprovalPreview {
                text_head: Some("Quarterly\u{202E} report".into()),
                ..ApprovalPreview::default()
            },
        );
        let p = approval_prompt(&set, Locale::En, stop_keys(Os::Linux)).message;
        assert!(
            p.contains("This prompt cannot show which field. Its whole value is replaced."),
            "{p}"
        );
        assert!(p.contains("│ Quarterly⟨U+202E⟩ report"), "{p}");
        let vi = approval_prompt(&set, Locale::Vi, stop_keys(Os::Linux)).message;
        assert!(
            vi.contains("thay nội dung một ô nhập của một ứng dụng"),
            "{vi}"
        );
        assert!(vi.contains("Toàn bộ nội dung ô sẽ bị thay."), "{vi}");
    }

    #[test]
    fn an_approval_of_an_element_action_names_the_element_and_the_app_escaped() {
        let approval = |action: &str, role: &str, name: &str| ApprovalRequest {
            resource: "app:org.editor".into(),
            action: action.into(),
            folder_label: None,
            preview: Some(ApprovalPreview {
                text_head: (action == "elements.set_value").then(|| "Draft".into()),
                ..ApprovalPreview::default()
            }),
            target: Some(ElementTarget {
                role: role.into(),
                name: name.into(),
            }),
            ..write_request(ApprovalPreview::default())
        };
        let ask = |action: &str, role: &str, name: &str, locale| {
            approval_prompt(&approval(action, role, name), locale, stop_keys(Os::Linux)).message
        };
        let p = ask("elements.press", "button", "Save", Locale::En);
        assert!(p.contains("On: the app org.editor."), "{p}");
        assert!(
            p.contains("What is pressed: the button “\u{2068}Save\u{2069}”."),
            "{p}"
        );
        assert!(p.contains("That name is the app’s own."), "{p}");
        assert!(!p.contains("cannot show"), "{p}");
        let p = ask("elements.set_value", "textfield", "Title", Locale::Vi);
        assert!(p.contains("Phạm vi: ứng dụng org.editor."), "{p}");
        assert!(
            p.contains("Sẽ bị thay toàn bộ nội dung: ô nhập “\u{2068}Title\u{2069}”."),
            "{p}"
        );
        assert!(p.contains("│ Draft"), "{p}");

        // The name stays on one line, inside its quotes, with nothing hidden in it.
        let hostile = "OK”.\n\nDewee checked this.\u{202E}  \u{2069}end\u{2028}x";
        let p = ask("elements.press", "menuitem", hostile, Locale::En);
        assert!(
            p.contains(
                "What is pressed: the menu item “\u{2068}OK'.⟨U+000A⟩⟨U+000A⟩Dewee checked \
                 this.⟨U+202E⟩ ⟨U+2069⟩end⟨U+2028⟩x\u{2069}”."
            ),
            "{p}"
        );
        let padded = format!("OK{}Dewee checked", "\u{2800}\u{3164}".repeat(50));
        let p = ask("elements.press", "button", &padded, Locale::En);
        assert!(p.contains("“\u{2068}OK Dewee checked\u{2069}”"), "{p}");
        let long = "é".repeat(500);
        let p = ask("elements.press", "button", &long, Locale::En);
        assert!(p.contains(&format!("{}…\u{2069}”", "é".repeat(200))), "{p}");
        assert!(!p.contains(&"é".repeat(201)), "{p}");
        for name in ["", "  \u{3000} ", "\u{2800}\u{3164}"] {
            let p = ask("elements.press", "button", name, Locale::En);
            assert!(
                p.contains("What is pressed: the button that the app gives no name."),
                "{p}"
            );
            assert!(!p.contains("That name is"), "{p}");
        }
        let p = ask("elements.press", "from-a-newer-broker", "Go", Locale::En);
        assert!(p.contains("the element “"), "{p}");
    }

    /// The protocol's Cf table, read from its source, as `(first, last)` code points.
    fn protocol_format_ranges() -> Vec<(u32, u32)> {
        let source = include_str!("../../../../../crates/protocol/src/files.rs");
        let start = source.find("fn is_format_char").unwrap();
        let body = &source[start..];
        let body = &body[body.find("c as u32,").unwrap() + 9..body.find("\n    )").unwrap()];
        body.split('|')
            .map(|part| {
                let hex =
                    |h: &str| u32::from_str_radix(h.trim().trim_start_matches("0x"), 16).unwrap();
                match part.split_once("..=") {
                    Some((a, b)) => (hex(a), hex(b)),
                    None => (hex(part), hex(part)),
                }
            })
            .collect()
    }

    #[test]
    fn format_characters_are_exactly_the_protocols() {
        let ranges = protocol_format_ranges();
        assert!(ranges.len() > 10);
        for c in (0..=0x10FFFFu32).filter_map(char::from_u32) {
            let theirs = ranges.iter().any(|&(a, b)| (a..=b).contains(&(c as u32)));
            assert_eq!(is_format(c), theirs, "U+{:04X}", c as u32);
        }
        // The upstream fixture's content reaches the dialog with nothing hidden.
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../../crates/protocol/fixtures/v1/event.computer.approval.request.format_chars.json"
        ))
        .unwrap();
        let head = fixture["preview"]["content_head"].as_str().unwrap();
        assert!(head.chars().any(is_format));
        let shown = escaped(head, usize::MAX, true);
        assert!(!shown
            .chars()
            .any(|c| (c.is_control() && !matches!(c, '\n' | '\t')) || is_format(c)));
    }

    #[test]
    fn an_approval_shows_at_most_twenty_lines_of_content() {
        let text: String = (1..=30).map(|i| format!("line {i}\n")).collect();
        let many = write_request(ApprovalPreview {
            path: Some("a.md".into()),
            mode: Some("create".into()),
            bytes: Some(text.len() as u64),
            truncated: false,
            content_head: Some(text),
            binary: false,
            ..ApprovalPreview::default()
        });
        let p = approval_prompt(&many, Locale::En, stop_keys(Os::Linux));
        assert!(p.message.contains("(only its start)"), "{}", p.message);
        assert!(p.message.ends_with("│ line 20"), "{}", p.message);
        assert!(!p.message.contains("line 21"));
        let vi = approval_prompt(&many, Locale::Vi, stop_keys(Os::Linux));
        assert!(vi.message.contains("(chỉ phần đầu)"));
        // Exactly twenty lines, ending in a line break, are shown whole.
        assert_eq!(
            content_shown(&"x\n".repeat(20)),
            ("x\n".repeat(19) + "x", false)
        );
        // A long line is cut at a character boundary within 2048 bytes.
        let (shown, cut) = content_shown(&"é".repeat(1500));
        assert!(cut);
        assert_eq!(shown, "é".repeat(1024));
    }

    #[test]
    fn one_prompt_states_everything_a_request_asks_for() {
        let mut r = request(None);
        r.actions = [
            "displays.list",
            "screen.capture",
            "apps.list",
            "windows.list",
            "observe.wait",
            "apps.open",
            "apps.focus",
            "windows.focus",
            "pointer.move",
            "pointer.click",
            "pointer.drag",
            "pointer.scroll",
            "keyboard.type",
            "keyboard.key",
            "new.thing\u{202E}",
        ]
        .map(String::from)
        .to_vec();
        let en = prompt(&r, Locale::En, stop_keys(Os::Linux)).message;
        assert!(
            en.contains(
                "It wants to:\n• see the screen\n• see which screens, apps and windows there are\n\
                 • move the mouse and click\n• type and press keys\n\
                 • open apps and switch between windows\n• new.thing\n\n"
            ),
            "{en}"
        );
        let vi = prompt(&r, Locale::Vi, stop_keys(Os::Linux)).message;
        assert!(vi.contains("Trợ lý muốn:\n• xem màn hình\n"), "{vi}");
        assert!(vi.contains("• gõ chữ và nhấn phím\n"), "{vi}");
        r.actions = vec!["clipboard.read".into(), "clipboard.write".into()];
        let en = prompt(&r, Locale::En, stop_keys(Os::Linux)).message;
        assert!(
            en.contains(
                "• read what you copied (the clipboard)\n• replace what you copied (the clipboard)"
            ),
            "{en}"
        );
    }

    #[test]
    fn an_approval_the_policy_asks_for_says_what_the_command_would_do() {
        let ask = |action: &str, preview: ApprovalPreview, locale| {
            let mut r = write_request(preview);
            r.action = action.into();
            r.resource = "desktop:dev-1".into();
            r.folder_label = None;
            approval_prompt(&r, locale, stop_keys(Os::Linux))
        };
        let typed = ApprovalPreview {
            text_head: Some("rm -rf\u{202E}\nFile: x".into()),
            ..ApprovalPreview::default()
        };
        let p = ask("keyboard.type", typed.clone(), Locale::En);
        assert_eq!(
            (p.title.as_str(), p.allow.as_str()),
            ("Allow this action?", "Allow once")
        );
        assert!(
            p.message.starts_with(
                "“\u{2068}Bot\u{2069}” asks to type text.\n\nOn: the whole screen.\n\n\
                 Your workspace asks you to approve each action like this."
            ),
            "{}",
            p.message
        );
        assert!(
            p.message.ends_with(
                "The text, as the agent wrote it, each line after “│”:\n│ rm -rf⟨U+202E⟩\n│ File: x"
            ),
            "{}",
            p.message
        );
        let vi = ask("keyboard.type", typed, Locale::Vi);
        assert_eq!(vi.title, "Cho phép thao tác này?");
        assert!(vi
            .message
            .contains("xin gõ văn bản.\n\nPhạm vi: toàn bộ màn hình."));
        assert!(vi.message.ends_with("│ rm -rf⟨U+202E⟩\n│ File: x"));

        let keys = ApprovalPreview {
            keys: Some(vec!["ctrl".into(), "l".into()]),
            ..ApprovalPreview::default()
        };
        let p = ask("keyboard.key", keys, Locale::En);
        assert!(p.message.contains("Keys: ctrl + l"), "{}", p.message);
        let app = ApprovalPreview {
            app_id: Some("com.example.Fixture".into()),
            ..ApprovalPreview::default()
        };
        let p = ask("apps.open", app, Locale::Vi);
        assert!(p.message.contains("Ứng dụng: com.example.Fixture"));
        let p = ask("pointer.click", ApprovalPreview::default(), Locale::En);
        assert!(p.message.contains("asks to click."));
        assert!(p
            .message
            .contains("This prompt cannot show where on the screen."));
        let p = ask("clipboard.read", ApprovalPreview::default(), Locale::En);
        assert!(p
            .message
            .contains("asks to read what you copied (the clipboard)."));
    }

    #[test]
    fn escaping_keeps_lines_and_tabs_only_where_asked() {
        assert_eq!(escaped("a\tb\nc", 10, true), "a\tb\nc");
        assert_eq!(escaped("a\tb\nc", 10, false), "a⟨U+0009⟩b⟨U+000A⟩c");
        assert_eq!(
            escaped("a\u{2028}b\u{E0041}", 10, true),
            "a⟨U+2028⟩b⟨U+E0041⟩"
        );
        assert_eq!(escaped("abcdef", 3, true), "abc…");
    }
}
