//! Reads the shared screens' PipeWire streams through the remote the portal opened, on a
//! thread of its own, keeping the latest frame of each. Only memory buffers are taken: no
//! DMA-BUF format modifiers are offered, and once a format is agreed the stream is told it
//! may use memory buffers only, so frames are read without `unsafe` code.

use super::{NewerThan, RawFrame};
use crate::image::PixelLayout;
use pipewire as pw;
use pw::spa;
use pw::spa::buffer::{ChunkFlags, DataType};
use pw::spa::param::format::{FormatProperties, MediaSubtype, MediaType};
use pw::spa::param::video::{VideoFormat, VideoInfoRaw};
use pw::spa::param::ParamType;
use pw::spa::pod::Pod;
use pw::stream::{StreamFlags, StreamRc, StreamState};
use std::collections::HashMap;
use std::os::fd::OwnedFd;
use std::sync::{mpsc, Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// How long a capture waits for a stream's first frame.
const FIRST_FRAME: Duration = Duration::from_secs(3);
/// How long starting may take.
const START: Duration = Duration::from_secs(5);

/// The frames seen so far.
#[derive(Debug, Default)]
struct Frames {
    latest: HashMap<u32, RawFrame>,
    /// Each stream's count of frames so far: the latest one's number.
    seq: HashMap<u32, u64>,
    /// Why a stream can no longer be read.
    failed: HashMap<u32, String>,
}

#[derive(Debug, Default)]
struct Shared {
    frames: Mutex<Frames>,
    arrived: Condvar,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Shared {
    fn store(&self, node: u32, frame: RawFrame) {
        let mut frames = lock(&self.frames);
        frames.latest.insert(node, frame);
        *frames.seq.entry(node).or_insert(0) += 1;
        drop(frames);
        self.arrived.notify_all();
    }

    /// The number of stream `node`'s latest frame; 0 before the first.
    fn seq(&self, node: u32) -> u64 {
        lock(&self.frames).seq.get(&node).copied().unwrap_or(0)
    }

    /// The latest frame of stream `node`, waiting until `first` for the first one. With
    /// `newer`, a frame numbered `newer.seq` or lower is returned only once `newer.until`
    /// has passed with none newer: the stream sends a frame only when the screen changes,
    /// so none newer means the screen stayed as it was.
    fn wait(
        &self,
        node: u32,
        first: Instant,
        newer: Option<NewerThan>,
    ) -> Result<RawFrame, String> {
        let mut frames = lock(&self.frames);
        loop {
            if let Some(why) = frames.failed.get(&node) {
                return Err(why.clone());
            }
            let until = match frames.latest.get(&node) {
                None => first,
                Some(frame) => match newer {
                    Some(n) if frames.seq.get(&node).copied().unwrap_or(0) <= n.seq => n.until,
                    _ => return Ok(frame.clone()),
                },
            };
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return match frames.latest.get(&node) {
                    Some(frame) => Ok(frame.clone()),
                    None => Err("no frame arrived from the stream".into()),
                };
            }
            frames = self
                .arrived
                .wait_timeout(frames, left)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }

    fn fail(&self, node: u32, why: String) {
        lock(&self.frames).failed.entry(node).or_insert(why);
        self.arrived.notify_all();
    }
}

/// Where the streams are read from.
pub(crate) enum Remote {
    /// The PipeWire remote the portal opened for the session.
    Portal(OwnedFd),
    /// The user's own PipeWire daemon: only for tests against a local source.
    #[cfg(test)]
    Default,
}

/// The streams being read. Dropping it stops the thread and waits for it.
pub(crate) struct Capturer {
    shared: Arc<Shared>,
    quit: pw::channel::Sender<()>,
    thread: Option<JoinHandle<()>>,
}

impl std::fmt::Debug for Capturer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Capturer").finish_non_exhaustive()
    }
}

impl Capturer {
    /// Starts reading the streams `nodes` from `remote`.
    pub(crate) fn start(remote: Remote, nodes: Vec<u32>) -> Result<Self, String> {
        let shared = Arc::new(Shared::default());
        let (quit, quit_rx) = pw::channel::channel::<()>();
        let (ready, started) = mpsc::channel::<Result<(), String>>();
        let reader = Arc::clone(&shared);
        let thread = std::thread::Builder::new()
            .name("dewee-pipewire".into())
            .spawn(move || {
                if let Err(e) = run(remote, &nodes, &reader, quit_rx, &ready) {
                    let _ = ready.send(Err(e));
                }
            })
            .map_err(|e| e.to_string())?;
        match started.recv_timeout(START) {
            Ok(Ok(())) => Ok(Self {
                shared,
                quit,
                thread: Some(thread),
            }),
            Ok(Err(e)) => {
                let _ = thread.join();
                Err(e)
            }
            Err(_) => {
                // The loop quits as soon as it runs; the thread is not waited for.
                let _ = quit.send(());
                Err("PipeWire did not start in time".into())
            }
        }
    }

    /// The latest frame of stream `node`, waiting up to [`FIRST_FRAME`] for the first,
    /// and with `newer`, until `newer.until` for one numbered above `newer.seq`.
    pub(crate) fn frame(&self, node: u32, newer: Option<NewerThan>) -> Result<RawFrame, String> {
        self.shared.wait(node, Instant::now() + FIRST_FRAME, newer)
    }

    /// The number of stream `node`'s latest frame; 0 before the first.
    pub(crate) fn frame_seq(&self, node: u32) -> u64 {
        self.shared.seq(node)
    }

    /// The pixel size of the latest frame of stream `node`, without waiting.
    pub(crate) fn frame_size(&self, node: u32) -> Option<(u32, u32)> {
        let frames = lock(&self.shared.frames);
        if frames.failed.contains_key(&node) {
            return None;
        }
        frames.latest.get(&node).map(|f| (f.width, f.height))
    }
}

impl Drop for Capturer {
    fn drop(&mut self) {
        let _ = self.quit.send(());
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// How the pixels of a 32-bit RGB format are packed, read as little-endian words.
fn layout(format: VideoFormat) -> Option<PixelLayout> {
    let masks = |red, green, blue| PixelLayout {
        red,
        green,
        blue,
        little_endian: true,
    };
    // In memory order: BGRx is the bytes B, G, R, x, so the word 0xxxRRGGBB.
    Some(match format {
        f if f == VideoFormat::BGRx || f == VideoFormat::BGRA => {
            masks(0x00ff_0000, 0x0000_ff00, 0x0000_00ff)
        }
        f if f == VideoFormat::RGBx || f == VideoFormat::RGBA => {
            masks(0x0000_00ff, 0x0000_ff00, 0x00ff_0000)
        }
        f if f == VideoFormat::xRGB || f == VideoFormat::ARGB => {
            masks(0x0000_ff00, 0x00ff_0000, 0xff00_0000)
        }
        f if f == VideoFormat::xBGR || f == VideoFormat::ABGR => {
            masks(0xff00_0000, 0x00ff_0000, 0x0000_ff00)
        }
        _ => return None,
    })
}

/// The formats asked for: raw video in any 32-bit RGB packing, any size and rate. No
/// modifier is offered, so the compositor sends memory buffers rather than DMA-BUFs.
fn format_param() -> Result<Vec<u8>, String> {
    let object = spa::pod::object!(
        spa::utils::SpaTypes::ObjectParamFormat,
        ParamType::EnumFormat,
        spa::pod::property!(FormatProperties::MediaType, Id, MediaType::Video),
        spa::pod::property!(FormatProperties::MediaSubtype, Id, MediaSubtype::Raw),
        spa::pod::property!(
            FormatProperties::VideoFormat,
            Choice,
            Enum,
            Id,
            VideoFormat::BGRx,
            VideoFormat::BGRx,
            VideoFormat::BGRA,
            VideoFormat::RGBx,
            VideoFormat::RGBA,
            VideoFormat::xRGB,
            VideoFormat::ARGB,
            VideoFormat::xBGR,
            VideoFormat::ABGR,
        ),
        spa::pod::property!(
            FormatProperties::VideoSize,
            Choice,
            Range,
            Rectangle,
            spa::utils::Rectangle {
                width: 1920,
                height: 1080
            },
            spa::utils::Rectangle {
                width: 1,
                height: 1
            },
            spa::utils::Rectangle {
                width: 16384,
                height: 16384
            }
        ),
        spa::pod::property!(
            FormatProperties::VideoFramerate,
            Choice,
            Range,
            Fraction,
            spa::utils::Fraction { num: 30, denom: 1 },
            spa::utils::Fraction { num: 0, denom: 1 },
            spa::utils::Fraction {
                num: 1000,
                denom: 1
            }
        ),
    );
    spa::pod::serialize::PodSerializer::serialize(
        std::io::Cursor::new(Vec::new()),
        &spa::pod::Value::Object(object),
    )
    .map(|(cursor, _)| cursor.into_inner())
    .map_err(|e| format!("{e:?}"))
}

/// The buffers asked for once a format is agreed: memory (a memfd or plain memory), never a
/// DMA-BUF, which could not be read without `unsafe` code.
fn buffers_param() -> Result<Vec<u8>, String> {
    let memory = (1i32 << DataType::MemFd.as_raw()) | (1i32 << DataType::MemPtr.as_raw());
    let object = spa::pod::Object {
        type_: spa::utils::SpaTypes::ObjectParamBuffers.as_raw(),
        id: ParamType::Buffers.as_raw(),
        properties: vec![spa::pod::Property {
            key: spa::sys::SPA_PARAM_BUFFERS_dataType,
            flags: spa::pod::PropertyFlags::empty(),
            value: spa::pod::Value::Choice(spa::pod::ChoiceValue::Int(spa::utils::Choice(
                spa::utils::ChoiceFlags::empty(),
                spa::utils::ChoiceEnum::Flags {
                    default: memory,
                    flags: vec![memory],
                },
            ))),
        }],
    };
    spa::pod::serialize::PodSerializer::serialize(
        std::io::Cursor::new(Vec::new()),
        &spa::pod::Value::Object(object),
    )
    .map(|(cursor, _)| cursor.into_inner())
    .map_err(|e| format!("{e:?}"))
}

/// The negotiated format of one stream.
#[derive(Debug, Default)]
struct Negotiated {
    layout: Option<PixelLayout>,
    width: u32,
    height: u32,
}

fn negotiated(param: &Pod) -> Option<Negotiated> {
    let (media_type, media_subtype) = spa::param::format_utils::parse_format(param).ok()?;
    if media_type != MediaType::Video || media_subtype != MediaSubtype::Raw {
        return None;
    }
    let mut info = VideoInfoRaw::new();
    info.parse(param).ok()?;
    Some(Negotiated {
        layout: layout(info.format()),
        width: info.size().width,
        height: info.size().height,
    })
}

/// Copies the frame in the stream's next buffer, if it holds a whole one.
fn take_frame(stream: &pw::stream::Stream, seen: &Negotiated) -> Result<Option<RawFrame>, String> {
    let Some(mut buffer) = stream.dequeue_buffer() else {
        return Ok(None);
    };
    let Some(layout) = seen.layout else {
        return Ok(None);
    };
    let Some(data) = buffer.datas_mut().first_mut() else {
        return Ok(None);
    };
    if data.type_() != DataType::MemFd && data.type_() != DataType::MemPtr {
        return Err("the stream sends buffers that cannot be read as memory".into());
    }
    let chunk = data.chunk();
    let (offset, size, stride) = (
        chunk.offset() as usize,
        chunk.size() as usize,
        chunk.stride(),
    );
    // An empty chunk carries only a cursor or other metadata; a corrupted one is skipped.
    if size == 0 || chunk.flags().contains(ChunkFlags::CORRUPTED) {
        return Ok(None);
    }
    let row = seen.width as usize * 4;
    let stride = usize::try_from(stride)
        .ok()
        .filter(|s| *s >= row)
        .unwrap_or(row);
    let need = stride * (seen.height as usize - 1) + row;
    let Some(bytes) = data.data() else {
        return Err("the stream's buffers are not mapped".into());
    };
    let Some(pixels) = offset
        .checked_add(need.max(size.min(stride * seen.height as usize)))
        .and_then(|end| bytes.get(offset..end))
    else {
        return Ok(None);
    };
    if pixels.len() < need {
        return Ok(None);
    }
    // The last row may stop at the pixels' end: pad it to a full stride.
    let mut copy = pixels.to_vec();
    copy.resize(stride * seen.height as usize, 0);
    Ok(Some(RawFrame {
        width: seen.width,
        height: seen.height,
        stride,
        layout,
        data: copy,
    }))
}

fn error(e: pw::Error) -> String {
    e.to_string()
}

/// The reading thread: connects, starts one stream per node and runs until told to quit.
fn run(
    remote: Remote,
    nodes: &[u32],
    shared: &Arc<Shared>,
    quit: pw::channel::Receiver<()>,
    ready: &mpsc::Sender<Result<(), String>>,
) -> Result<(), String> {
    pw::init();
    let main_loop = pw::main_loop::MainLoopRc::new(None).map_err(error)?;
    let context = pw::context::ContextRc::new(&main_loop, None).map_err(error)?;
    let core = match remote {
        Remote::Portal(fd) => context.connect_fd_rc(fd, None),
        #[cfg(test)]
        Remote::Default => context.connect_rc(None),
    }
    .map_err(error)?;
    let format = format_param()?;
    let buffers = buffers_param()?;
    let mut streams = Vec::new();
    for &node in nodes {
        let stream = StreamRc::new(
            core.clone(),
            "dewee-capture",
            pw::properties::properties! {
                *pw::keys::MEDIA_TYPE => "Video",
                *pw::keys::MEDIA_CATEGORY => "Capture",
                *pw::keys::MEDIA_ROLE => "Screen",
            },
        )
        .map_err(error)?;
        let (on_state, on_frame) = (Arc::clone(shared), Arc::clone(shared));
        let buffers = buffers.clone();
        let listener = stream
            .add_local_listener_with_user_data(Negotiated::default())
            .state_changed(move |_, _, _, new| match new {
                StreamState::Error(e) => on_state.fail(node, format!("the stream failed: {e}")),
                StreamState::Unconnected => on_state.fail(node, "the stream ended".into()),
                _ => {}
            })
            .param_changed(move |stream, seen, id, param| {
                if id != ParamType::Format.as_raw() {
                    return;
                }
                if let Some(n) = param.and_then(negotiated) {
                    *seen = n;
                    if let Some(pod) = Pod::from_bytes(&buffers) {
                        let _ = stream.update_params(&mut [pod]);
                    }
                }
            })
            .process(move |stream, seen| match take_frame(stream, seen) {
                Ok(Some(frame)) => on_frame.store(node, frame),
                Ok(None) => {}
                Err(why) => on_frame.fail(node, why),
            })
            .register()
            .map_err(error)?;
        let mut params = [Pod::from_bytes(&format).ok_or("the format did not serialize")?];
        stream
            .connect(
                spa::utils::Direction::Input,
                Some(node),
                StreamFlags::AUTOCONNECT | StreamFlags::MAP_BUFFERS,
                &mut params,
            )
            .map_err(error)?;
        streams.push((stream, listener));
    }
    let quitting = main_loop.clone();
    let _quit = quit.attach(main_loop.loop_(), move |()| quitting.quit());
    let _ = ready.send(Ok(()));
    main_loop.run();
    for (stream, _) in &streams {
        let _ = stream.disconnect();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pixel(value: u8) -> RawFrame {
        RawFrame {
            width: 1,
            height: 1,
            stride: 4,
            layout: layout(VideoFormat::BGRx).unwrap(),
            data: vec![value; 4],
        }
    }

    #[test]
    fn a_capture_after_input_waits_for_a_newer_frame_until_its_deadline() {
        let shared = Arc::new(Shared::default());
        shared.store(7, pixel(1));
        let mark = NewerThan {
            seq: shared.seq(7),
            until: Instant::now() + Duration::from_secs(5),
        };
        // The screen changes after the input: the capture shows the change.
        let painter = Arc::clone(&shared);
        let paint = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            painter.store(7, pixel(2));
        });
        let started = Instant::now();
        assert_eq!(shared.wait(7, started, Some(mark)).unwrap(), pixel(2));
        assert!(started.elapsed() < Duration::from_secs(4));
        paint.join().unwrap();
        // Once newer, no more waiting.
        let started = Instant::now();
        assert_eq!(shared.wait(7, started, Some(mark)).unwrap(), pixel(2));
        assert!(started.elapsed() < Duration::from_millis(100));
        assert_eq!(shared.wait(7, started, None).unwrap(), pixel(2));
    }

    #[test]
    fn a_screen_that_did_not_change_is_captured_as_it_was_once_the_deadline_passes() {
        let shared = Shared::default();
        shared.store(7, pixel(1));
        let wait = Duration::from_millis(150);
        let mark = NewerThan {
            seq: shared.seq(7),
            until: Instant::now() + wait,
        };
        let started = Instant::now();
        assert_eq!(shared.wait(7, started, Some(mark)).unwrap(), pixel(1));
        let waited = started.elapsed();
        assert!(waited >= wait - Duration::from_millis(5) && waited < wait * 5);
        // No frame at all is still a failure once the first one's deadline passes.
        let none = shared.wait(8, Instant::now(), Some(mark));
        assert!(none.is_err());
    }

    #[test]
    fn every_offered_format_unpacks_to_its_colours() {
        // One pixel, red 0x11, green 0x22, blue 0x33, in each format's byte order.
        let cases = [
            (VideoFormat::BGRx, [0x33, 0x22, 0x11, 0x00]),
            (VideoFormat::BGRA, [0x33, 0x22, 0x11, 0xff]),
            (VideoFormat::RGBx, [0x11, 0x22, 0x33, 0x00]),
            (VideoFormat::RGBA, [0x11, 0x22, 0x33, 0xff]),
            (VideoFormat::xRGB, [0x00, 0x11, 0x22, 0x33]),
            (VideoFormat::ARGB, [0xff, 0x11, 0x22, 0x33]),
            (VideoFormat::xBGR, [0x00, 0x33, 0x22, 0x11]),
            (VideoFormat::ABGR, [0xff, 0x33, 0x22, 0x11]),
        ];
        for (format, bytes) in cases {
            let mut image = crate::image::Rgb::black(1, 1);
            image
                .put_packed(0, 1, 4, &bytes, layout(format).unwrap())
                .unwrap();
            assert_eq!(image.data, [0x11, 0x22, 0x33], "{format:?}");
        }
        assert_eq!(layout(VideoFormat::I420), None);
        assert_eq!(layout(VideoFormat::RGB), None);
    }

    #[test]
    fn the_format_offer_and_the_buffer_types_serialize_to_pods() {
        for bytes in [format_param().unwrap(), buffers_param().unwrap()] {
            assert!(Pod::from_bytes(&bytes).is_some());
        }
    }

    /// Reads a stream of the user's own PipeWire daemon: set `DEWEE_PIPEWIRE_NODE` to the
    /// node id of a video source, such as `gst-launch-1.0 videotestsrc ! pipewiresink`.
    #[test]
    #[ignore = "needs a running PipeWire daemon with a video source"]
    fn a_local_video_source_is_read() {
        let node: u32 = std::env::var("DEWEE_PIPEWIRE_NODE")
            .expect("DEWEE_PIPEWIRE_NODE")
            .parse()
            .unwrap();
        let capturer = Capturer::start(Remote::Default, vec![node]).unwrap();
        let frame = capturer.frame(node, None).unwrap();
        assert!(frame.width > 0 && frame.height > 0);
        assert!(frame.data.len() >= frame.stride * frame.height as usize);
        assert_eq!(capturer.frame_size(node), Some((frame.width, frame.height)));
        let mut image = crate::image::Rgb::black(frame.width, frame.height);
        image
            .put_packed(0, frame.height, frame.stride, &frame.data, frame.layout)
            .unwrap();
        assert!(image.data.iter().any(|v| *v != 0), "the frame is all black");
        drop(capturer);
    }
}
