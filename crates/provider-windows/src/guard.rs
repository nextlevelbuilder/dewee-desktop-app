//! What the guard process is told, and what it releases.
//!
//! A process that is killed runs nothing more, so it cannot release a key or button it
//! holds down, and Windows does not release it either. The broker therefore runs a small
//! guard process and writes to its input, one line each time, everything it holds now. The
//! line is written before a press is sent and after a release is, so the guard never knows
//! of less than what is down. When that input ends, because the broker ended in any way,
//! the guard releases what the last whole line named.

use crate::backend::{HeldInput, InputEvent, MouseButton};
use dewee_desktop_control::OsPoint;
use std::io::BufRead;

/// Everything held, as one line without its end: `bl`, `br` and `bm` are the buttons, `k65`
/// a key by its virtual-key code, `x37` an extended key. Empty when nothing is held.
pub fn snapshot(held: &HeldInput) -> String {
    let tokens: Vec<String> = held
        .clone()
        .release_events()
        .into_iter()
        .filter_map(|event| match event {
            InputEvent::MouseUp { button } => Some(
                match button {
                    MouseButton::Left => "bl",
                    MouseButton::Right => "br",
                    MouseButton::Middle => "bm",
                }
                .to_owned(),
            ),
            InputEvent::KeyUp { vk, extended } => {
                Some(format!("{}{vk}", if extended { 'x' } else { 'k' }))
            }
            _ => None,
        })
        .collect();
    tokens.join(" ")
}

/// What a [`snapshot`] line names. A token it does not know is left out.
pub fn held(line: &str) -> HeldInput {
    let mut held = HeldInput::default();
    // A release carries no point, and a press's is never used again.
    let at = OsPoint { x: 0.0, y: 0.0 };
    for token in line.split_ascii_whitespace() {
        let button = match token {
            "bl" => Some(MouseButton::Left),
            "br" => Some(MouseButton::Right),
            "bm" => Some(MouseButton::Middle),
            _ => None,
        };
        if let Some(button) = button {
            held.note(&InputEvent::MouseDown { button, at });
            continue;
        }
        let extended = token.starts_with('x');
        let vk = token
            .strip_prefix(['k', 'x'])
            .and_then(|n| n.parse::<u16>().ok());
        if let Some(vk) = vk {
            held.note(&InputEvent::KeyDown { vk, extended });
        }
    }
    held
}

/// The guard's whole life: reads lines until the input ends or fails, then returns the
/// events that release what the last whole line named. A line cut short by the writer's
/// death is not read.
pub fn releases_at_end(mut input: impl BufRead) -> Vec<InputEvent> {
    let mut last = String::new();
    let mut line = String::new();
    loop {
        line.clear();
        match input.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) if line.ends_with('\n') => std::mem::swap(&mut last, &mut line),
            Ok(_) => break,
        }
    }
    held(&last).release_events()
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: OsPoint = OsPoint { x: 4.0, y: 5.0 };

    fn holding() -> HeldInput {
        let mut held = HeldInput::default();
        held.note(&InputEvent::MouseDown {
            button: MouseButton::Middle,
            at: AT,
        });
        held.note(&InputEvent::KeyDown {
            vk: 0xA0,
            extended: false,
        });
        held.note(&InputEvent::KeyDown {
            vk: 0x25,
            extended: true,
        });
        held
    }

    #[test]
    fn a_snapshot_reads_back_as_what_was_held() {
        assert_eq!(snapshot(&holding()), "bm x37 k160");
        assert_eq!(held("bm x37 k160"), holding());
        assert_eq!(snapshot(&HeldInput::default()), "");
        assert!(held("").is_empty());
        // What it does not know is left out, and the rest still counts.
        assert_eq!(held("?? k kx9 bm x37 k160 k70000"), holding());
    }

    #[test]
    fn the_end_releases_what_the_last_whole_line_named() {
        let released = |input: &str| releases_at_end(input.as_bytes());
        assert_eq!(released("k65\nbm x37 k160\n"), holding().release_events());
        // Nothing was held any more.
        assert!(released("k65\n\n").is_empty());
        assert!(released("").is_empty());
        // The writer died in the middle of a line.
        assert_eq!(released("bm x37 k160\nk6"), holding().release_events());
    }
}
