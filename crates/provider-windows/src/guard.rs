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
#[cfg(any(windows, test))]
use std::sync::mpsc::{channel, sync_channel, Sender, SyncSender};
#[cfg(any(windows, test))]
use std::time::Duration;

/// Has the guard told what is held, from a thread of its own. A guard that stays alive and
/// stops reading fills its pipe and blocks the write: neither the stop hotkey's release
/// nor the lock it takes may wait for that.
#[cfg(any(windows, test))]
#[derive(Debug, Clone)]
pub(crate) struct Teller(Sender<Option<SyncSender<()>>>);

#[cfg(any(windows, test))]
impl Teller {
    /// Runs `write` with what `snapshot` reads each time it is told, until every clone is
    /// dropped. `write` is dropped with the thread.
    pub(crate) fn start(
        snapshot: impl Fn() -> String + Send + 'static,
        mut write: impl FnMut(&str) + Send + 'static,
    ) -> std::io::Result<Self> {
        let (tell, told) = channel::<Option<SyncSender<()>>>();
        std::thread::Builder::new()
            .name("held-input-guard".to_owned())
            .spawn(move || {
                while let Ok(first) = told.recv() {
                    // One line answers all that was told so far: it names everything that
                    // is held now.
                    let waiting: Vec<_> = std::iter::once(first)
                        .chain(told.try_iter())
                        .flatten()
                        .collect();
                    write(&snapshot());
                    for written in waiting {
                        let _ = written.send(());
                    }
                }
            })?;
        Ok(Self(tell))
    }

    /// Has what is held now written, without waiting for it.
    pub(crate) fn tell(&self) {
        let _ = self.0.send(None);
    }

    /// Has what is held now written and waits that long for it. False when it was not.
    pub(crate) fn tell_and_wait(&self, wait: Duration) -> bool {
        let (written, done) = sync_channel(1);
        self.0.send(Some(written)).is_ok() && done.recv_timeout(wait).is_ok()
    }
}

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
    use std::sync::{Arc, Mutex};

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
    fn a_guard_that_stops_reading_blocks_no_one_who_tells_it() {
        let held = Arc::new(Mutex::new(String::from("k65")));
        let (lines, written) = channel::<String>();
        // The write blocks until the test lets it through, as a full pipe does.
        let (let_through, gate) = channel::<()>();
        let state = Arc::clone(&held);
        let teller = Teller::start(
            move || state.lock().unwrap().clone(),
            move |line| {
                gate.recv().unwrap();
                lines.send(line.to_owned()).unwrap();
            },
        )
        .unwrap();

        teller.tell();
        assert!(!teller.tell_and_wait(Duration::from_millis(50)));
        // Neither the one who tells nor the state it tells of waits for the write.
        *held.try_lock().unwrap() = "bl".to_owned();
        teller.tell();

        let_through.send(()).unwrap();
        let_through.send(()).unwrap();
        let_through.send(()).unwrap();
        assert!(teller.tell_and_wait(Duration::from_secs(5)));
        // The last line names what is held, whatever was told meanwhile.
        let mut last = String::new();
        while let Ok(line) = written.try_recv() {
            last = line;
        }
        assert_eq!(last, "bl");

        // Dropped, the thread ends and lets go of the guard's input.
        drop(teller);
        drop(let_through);
        assert!(written.recv_timeout(Duration::from_secs(5)).is_err());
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
