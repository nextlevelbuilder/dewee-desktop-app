//! The privacy gate for the picture of one window: `elements.capture` on the background
//! application's window while another program's window of one colour covers it, and with
//! that program's window inside it. No pixel of that colour may be in a picture, and the
//! foreground window, the keyboard focus, the pointer and the clipboard stay as they were.

use super::background::{Second, APP};
use super::*;
use dewee_provider_windows::win::{
    background as fixture, desktop_sample, post, run_cover_fixture, screen_colour, set_minimized,
    window_frame, COVER_COLOUR,
};
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};

/// The copy of this program that covers the window: a program of another name, so nothing
/// takes it for the pictured application.
const COVER: &str = "dewee-cover-fixture.exe";
/// Where the cover process is told its window goes: `x,y,width,height,parent`.
const PLACE: &str = "DEWEE_SELFTEST_PLACE";

/// What the copy started as the cover does.
pub(super) fn cover_fixture() -> ExitCode {
    let place: Vec<i64> = std::env::var(PLACE)
        .unwrap_or_default()
        .split(',')
        .filter_map(|n| n.parse().ok())
        .collect();
    let number = |i: usize| place.get(i).and_then(|n| i32::try_from(*n).ok());
    let parent = place.get(4).and_then(|n| u32::try_from(*n).ok());
    let ran = match (number(0), number(1), number(2), number(3), parent) {
        (Some(x), Some(y), Some(width), Some(height), Some(parent)) => {
            run_cover_fixture([x, y, width, height], parent)
        }
        _ => false,
    };
    if ran {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

struct Cover {
    child: Child,
    folder: PathBuf,
}

impl Cover {
    fn start(rect: [i32; 4], parent: u32) -> Result<Self, String> {
        let folder = std::env::temp_dir().join(format!("dewee-cover-{}", std::process::id()));
        let program = folder.join(COVER);
        std::fs::create_dir_all(&folder)
            .and_then(|()| {
                if program.exists() {
                    return Ok(0);
                }
                std::fs::copy(std::env::current_exe()?, &program)
            })
            .map_err(|e| format!("could not copy the cover: {e}"))?;
        let [x, y, width, height] = rect;
        let mut command = Command::new(program);
        command.stdin(Stdio::piped()).stdout(Stdio::piped());
        command
            .env("DEWEE_SELFTEST_FIXTURE", "cover")
            .env(PLACE, format!("{x},{y},{width},{height},{parent}"));
        let mut child = command
            .spawn()
            .map_err(|e| format!("the cover did not start: {e}"))?;
        let mut line = String::new();
        let read = child
            .stdout
            .take()
            .map(|out| BufReader::new(out).read_line(&mut line));
        if matches!(read, Some(Ok(_))) && line.starts_with("window=") {
            // Let it paint.
            std::thread::sleep(Duration::from_millis(700));
            Ok(Self { child, folder })
        } else {
            let _ = child.kill();
            Err(format!("the cover named no window: {line:?}"))
        }
    }
}

impl Drop for Cover {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.folder);
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// A picture's size and how many of its pixels are the cover's colour.
struct Pixels {
    width: u32,
    height: u32,
    covered: usize,
    pixels: Vec<u8>,
}

fn decode(data: &[u8]) -> Result<Pixels, String> {
    let decoder = png::Decoder::new(data);
    let mut reader = decoder.read_info().map_err(|e| e.to_string())?;
    let mut pixels = vec![0; reader.output_buffer_size()];
    let info = reader.next_frame(&mut pixels).map_err(|e| e.to_string())?;
    if info.color_type != png::ColorType::Rgb {
        return Err(format!("not an RGB picture: {:?}", info.color_type));
    }
    pixels.truncate(info.buffer_size());
    let (red, green, blue) = COVER_COLOUR;
    Ok(Pixels {
        width: info.width,
        height: info.height,
        covered: pixels
            .chunks_exact(3)
            .filter(|p| *p == [red, green, blue])
            .count(),
        pixels,
    })
}

impl Runner {
    /// A picture of the background application's window, which must leave the person's
    /// desktop as it was.
    fn shot(&mut self, window: &str) -> Result<Result<Pixels, RunError>, String> {
        let scope = scope_of("selftest-picture", APP)?;
        let before = desktop_sample();
        let result = self.send(
            &scope,
            "elements.capture",
            json!({ "window_id": window, "format": "png" }),
        );
        std::thread::sleep(Duration::from_millis(400));
        let after = desktop_sample();
        if before != after {
            return Err(format!(
                "the desktop changed around a picture: {before:?} -> {after:?}"
            ));
        }
        match result {
            Ok(ActionOutput::WindowPicture { picture, .. }) => decode(&picture.data).map(Ok),
            Ok(other) => Err(format!("unexpected {other:?}")),
            Err(e) => Ok(Err(e)),
        }
    }

    /// The window's picture, with its size and no pixel of the cover.
    fn private_shot(&mut self, window: &str, frame: [i32; 4]) -> Result<Pixels, String> {
        let shot = self.shot(window)?.map_err(describe)?;
        let [_, _, width, height] = frame;
        if (i64::from(shot.width), i64::from(shot.height)) != (width.into(), height.into()) {
            return Err(format!(
                "{}x{} for a window of {width}x{height}",
                shot.width, shot.height
            ));
        }
        if shot.covered != 0 {
            return Err(format!("{} pixels of the other program", shot.covered));
        }
        Ok(shot)
    }

    fn no_shot(&mut self, window: &str) -> Step {
        let result = self.shot(window)?;
        match result {
            Err(RunError::Refused(FailureCode::TargetUnavailable)) => {
                Ok("refused target_unavailable".into())
            }
            Err(e) => Err(describe(e)),
            Ok(shot) => Err(format!("a picture of {}x{}", shot.width, shot.height)),
        }
    }

    fn covered_picture(&mut self, window: &str, frame: [i32; 4]) -> Step {
        let open = self.private_shot(window, frame)?;
        let _cover = Cover::start(frame, 0)?;
        let [x, y, width, height] = frame;
        let shown = screen_colour(x + width / 2, y + height / 2);
        if shown != Some(COVER_COLOUR) {
            return Err(format!("the screen shows {shown:?} where the window is"));
        }
        let covered = self.private_shot(window, frame)?;
        let same = open
            .pixels
            .chunks_exact(3)
            .zip(covered.pixels.chunks_exact(3))
            .filter(|(a, b)| a == b)
            .count();
        let all = open.pixels.len() / 3;
        check(
            same * 100 >= all * 98,
            format!(
                "{}x{}: no pixel of the other program, {same} of {all} as when nothing covered \
                 it, while the screen there showed only the other program",
                covered.width, covered.height
            ),
            format!("only {same} of {all} pixels are as when nothing covered it"),
        )
    }

    /// Another program's window inside the pictured one is left out of its picture.
    fn embedded_picture(&mut self, window: &str, second: &Second, frame: [i32; 4]) -> Step {
        let _inside = Cover::start([120, 120, 140, 90], second.window)?;
        let shot = self.private_shot(window, frame)?;
        Ok(format!(
            "{}x{}: no pixel of the window another program put inside it",
            shot.width, shot.height
        ))
    }

    pub(super) fn pictures(
        &mut self,
        app: &Scope,
        second: &Second,
        record: &mut dyn FnMut(&'static str, Outcome),
    ) {
        let window = self.elements(app, json!({})).and_then(|elements| {
            elements
                .first()
                .map(|e| e.window.as_str().to_owned())
                .ok_or_else(|| "no element names the window".to_owned())
        });
        let (window, frame) = match (window, window_frame(second.window)) {
            (Ok(window), Some(frame)) => (window, frame),
            (window, frame) => {
                return record(
                    "background picture",
                    Outcome::Fail(format!("no window {window:?} or frame {frame:?}")),
                )
            }
        };
        let step = self.covered_picture(&window, frame);
        record("background picture of a covered window", to_outcome(step));
        let step = self.embedded_picture(&window, second, frame);
        record(
            "background picture leaves out another program's window inside",
            to_outcome(step),
        );
        post(second.window, fixture::PROTECT);
        std::thread::sleep(Duration::from_millis(500));
        let step = self.no_shot(&window);
        post(second.window, fixture::UNPROTECT);
        record(
            "background picture of a window that keeps itself out of captures",
            to_outcome(step),
        );
        std::thread::sleep(Duration::from_millis(500));
        set_minimized(second.window, true);
        std::thread::sleep(Duration::from_millis(700));
        let step = self.no_shot(&window);
        set_minimized(second.window, false);
        std::thread::sleep(Duration::from_millis(700));
        record("background picture of a minimised window", to_outcome(step));
    }
}
