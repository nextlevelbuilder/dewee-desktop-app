//! Reads the shared screens' PipeWire streams through the remote the portal opened, on a
//! thread of its own, keeping the latest frame of each. Only memory buffers are taken: no
//! DMA-BUF format modifiers are offered, and once a format is agreed the stream is told it
//! may use memory buffers only, so frames are read without `unsafe` code.

use super::{NewerThan, RawFrame};
use crate::image::PixelLayout;
use crate::pipewire_version::ServiceVersion;
use pipewire as pw;
use pw::spa;
use pw::spa::buffer::{ChunkFlags, DataType};
use pw::spa::param::format::{FormatProperties, MediaSubtype, MediaType};
use pw::spa::param::video::{VideoFormat, VideoInfoRaw};
use pw::spa::param::ParamType;
use pw::spa::pod::Pod;
use pw::stream::{StreamFlags, StreamRc, StreamState};
use std::collections::{HashMap, HashSet};
use std::os::fd::OwnedFd;
use std::sync::{mpsc, Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// How long a capture waits for a stream's first frame.
const FIRST_FRAME: Duration = Duration::from_secs(3);
/// How long starting may take.
const START: Duration = Duration::from_secs(5);
/// How long the PipeWire service has to report its version, within [`START`].
const SERVICE_ANSWER: Duration = Duration::from_secs(2);
/// The most frames a second asked of each stream.
const MAX_FRAMES_PER_SECOND: u32 = 10;
/// How long the streams run with no capture and no input before they are paused.
const IDLE: Duration = Duration::from_secs(5);
/// How often the reading thread checks whether the streams went idle.
const IDLE_CHECK: Duration = Duration::from_secs(1);
/// How long a capture waits for the first frame after the streams were resumed.
const RESUME: Duration = Duration::from_secs(1);

/// The frames seen so far, and whether the streams run.
#[derive(Debug)]
struct Frames {
    latest: HashMap<u32, Arc<RawFrame>>,
    /// Each stream's count of frames so far: the latest one's number.
    seq: HashMap<u32, u64>,
    /// Why a stream can no longer be read.
    failed: HashMap<u32, String>,
    /// The streams run; they are paused while idle.
    active: bool,
    /// The last capture or input.
    last_use: Instant,
    /// When the streams were last resumed, with each stream's frame number then: only a
    /// later frame shows the screen as it is now.
    resumed: Option<(Instant, HashMap<u32, u64>)>,
    /// The streams whose last resume brought no frame in time, and that sent none since:
    /// the streams still run, and the next use restarts them.
    resume_failed: HashSet<u32>,
}

#[derive(Debug)]
struct Shared {
    frames: Mutex<Frames>,
    arrived: Condvar,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What a capture still waits for, and what it gets when the wait runs out.
enum Waiting {
    /// The stream's first frame: none is a failure.
    First,
    /// A frame from after the streams resumed: none is a failure, as the latest one shows
    /// the screen from before they paused.
    Resumed,
    /// A frame newer than the last input's: none means the screen did not change.
    Newer,
}

impl Shared {
    /// Running streams, last used at `now`.
    fn new(now: Instant) -> Self {
        Self {
            frames: Mutex::new(Frames {
                latest: HashMap::new(),
                seq: HashMap::new(),
                failed: HashMap::new(),
                active: true,
                last_use: now,
                resumed: None,
                resume_failed: HashSet::new(),
            }),
            arrived: Condvar::new(),
        }
    }

    fn store(&self, node: u32, frame: RawFrame) {
        let frame = Arc::new(frame);
        let mut frames = lock(&self.frames);
        frames.latest.insert(node, frame);
        *frames.seq.entry(node).or_insert(0) += 1;
        // A late frame after a resume: this stream flows, it needs no restart.
        frames.resume_failed.remove(&node);
        drop(frames);
        self.arrived.notify_all();
    }

    /// The number of stream `node`'s latest frame; 0 before the first.
    fn seq(&self, node: u32) -> u64 {
        lock(&self.frames).seq.get(&node).copied().unwrap_or(0)
    }

    /// Notes a capture or input at `now`; what to tell the reading thread when the streams
    /// were paused, or the last resume brought no frame and none came since: resume them,
    /// or restart them. Either way the next capture waits anew for a frame from after it.
    fn used(&self, now: Instant) -> Option<Control> {
        let mut frames = lock(&self.frames);
        frames.last_use = frames.last_use.max(now);
        if frames.active && frames.resume_failed.is_empty() {
            return None;
        }
        let control = if !std::mem::take(&mut frames.resume_failed).is_empty() {
            Control::Restart
        } else {
            Control::Active(true)
        };
        frames.active = true;
        let seq = frames.seq.clone();
        frames.resumed = Some((now, seq));
        Some(control)
    }

    /// True when the streams ran unused for [`IDLE`] by `now` and are now to be paused.
    fn pause_if_idle(&self, now: Instant) -> bool {
        let mut frames = lock(&self.frames);
        if !frames.active || now.saturating_duration_since(frames.last_use) < IDLE {
            return false;
        }
        frames.active = false;
        true
    }

    /// The latest frame of stream `node`, waiting until `first` for the first one, and
    /// after the streams resumed, up to [`RESUME`] for one from after that. With `newer`,
    /// a frame numbered `newer.seq` or lower is returned only once `newer.until` has
    /// passed with none newer: the stream sends a frame only when the screen changes, so
    /// none newer means the screen stayed as it was.
    fn wait(
        &self,
        node: u32,
        first: Instant,
        newer: Option<NewerThan>,
    ) -> Result<Arc<RawFrame>, String> {
        let mut frames = lock(&self.frames);
        loop {
            if let Some(why) = frames.failed.get(&node) {
                return Err(why.clone());
            }
            let seq = frames.seq.get(&node).copied().unwrap_or(0);
            let (until, waiting) = match frames.latest.get(&node) {
                None => (first, Waiting::First),
                Some(frame) => {
                    let resumed = frames.resumed.as_ref().and_then(|(at, before)| {
                        (seq <= before.get(&node).copied().unwrap_or(0)).then_some(*at)
                    });
                    match (resumed, newer) {
                        (Some(at), _) => (at + RESUME, Waiting::Resumed),
                        (None, Some(n)) if seq <= n.seq => (n.until, Waiting::Newer),
                        _ => return Ok(Arc::clone(frame)),
                    }
                }
            };
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return match (waiting, frames.latest.get(&node)) {
                    (Waiting::Newer, Some(frame)) => Ok(Arc::clone(frame)),
                    (Waiting::Resumed, _) => {
                        // Never the frame from before the pause: it may show an old screen.
                        // The streams still run, so they can still go idle, and a frame
                        // arriving later is kept; with none by then, the next capture or
                        // input restarts them.
                        frames.resume_failed.insert(node);
                        Err("no frame arrived after the stream was resumed".into())
                    }
                    _ => Err("no frame arrived from the stream".into()),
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

/// Runs `f`, containing a panic: a callback from libpipewire must not unwind into it.
/// `None` when `f` panicked.
fn guarded<T>(f: impl FnOnce() -> T) -> Option<T> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).ok()
}

/// Where the streams are read from.
pub(crate) enum Remote {
    /// The PipeWire remote the portal opened for the session.
    Portal(OwnedFd),
    /// The user's own PipeWire daemon: only for tests against a local source.
    #[cfg(test)]
    Default,
}

/// What the reading thread is told to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Control {
    /// Resume or pause the streams.
    Active(bool),
    /// Pause and resume the streams again, after a resume brought no frame.
    Restart,
    Quit,
}

/// The streams being read. Dropping it stops the thread and waits for it.
pub(crate) struct Capturer {
    shared: Arc<Shared>,
    control: pw::channel::Sender<Control>,
    thread: Option<JoinHandle<()>>,
}

/// What the reading thread tells [`Capturer::start`], in this order.
#[derive(Debug)]
enum Step {
    /// The PipeWire service's version was checked; `Err` says why it is refused. Sent
    /// before any stream is set up.
    Service(Result<(), String>),
    /// The streams are set up and being read.
    Ready,
    /// Starting failed.
    Failed(String),
}

/// Why the streams did not start.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum StartError {
    /// The PipeWire service is older than the provider runs with, or its version could
    /// not be read: no session may go on, not even one without captures.
    Refused(String),
    /// The service was accepted, but its streams could not be read.
    Failed(String),
}

/// The first step decides on the service: only its accepted version lets the start go
/// on. `None` is no step in time.
fn service_outcome(first: Option<Step>) -> Result<(), StartError> {
    match first {
        Some(Step::Service(Ok(()))) => Ok(()),
        Some(Step::Service(Err(why))) => Err(StartError::Refused(why)),
        Some(Step::Failed(why)) => Err(StartError::Refused(format!(
            "the PipeWire service's version cannot be read: {why}"
        ))),
        Some(Step::Ready) => Err(StartError::Refused(
            "the PipeWire service's version was not checked".into(),
        )),
        None => Err(StartError::Refused(
            "the PipeWire service did not answer in time".into(),
        )),
    }
}

/// The step after an accepted service: the streams are read, or they cannot be.
/// `None` is no step in time.
fn stream_outcome(second: Option<Step>) -> Result<(), StartError> {
    match second {
        Some(Step::Ready) => Ok(()),
        Some(Step::Failed(why)) => Err(StartError::Failed(why)),
        Some(Step::Service(_)) => Err(StartError::Failed("PipeWire answered out of order".into())),
        None => Err(StartError::Failed("PipeWire did not start in time".into())),
    }
}

impl std::fmt::Debug for Capturer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Capturer").finish_non_exhaustive()
    }
}

impl Capturer {
    /// Starts reading the streams `nodes` from `remote`, once the PipeWire service is
    /// accepted.
    pub(crate) fn start(remote: Remote, nodes: Vec<u32>) -> Result<Self, StartError> {
        let shared = Arc::new(Shared::new(Instant::now()));
        let (control, control_rx) = pw::channel::channel::<Control>();
        let (ready, started) = mpsc::channel::<Step>();
        let reader = Arc::clone(&shared);
        let thread = std::thread::Builder::new()
            .name("dewee-pipewire".into())
            .spawn(move || {
                if let Err(e) = run(remote, &nodes, &reader, control_rx, &ready) {
                    let _ = ready.send(Step::Failed(e));
                }
            })
            .map_err(|e| StartError::Refused(e.to_string()))?;
        let deadline = Instant::now() + START;
        // A thread that answered is waited for; one that did not quits as soon as its
        // loop runs, and is not waited for.
        let end = |answered: bool, thread: JoinHandle<()>| {
            if answered {
                let _ = thread.join();
            } else {
                let _ = control.send(Control::Quit);
            }
        };
        let first = started.recv_timeout(START).ok();
        let answered = first.is_some();
        if let Err(e) = service_outcome(first) {
            end(answered, thread);
            return Err(e);
        }
        let second = started
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .ok();
        let answered = second.is_some();
        match stream_outcome(second) {
            Ok(()) => Ok(Self {
                shared,
                control,
                thread: Some(thread),
            }),
            Err(e) => {
                end(answered, thread);
                Err(e)
            }
        }
    }

    /// Notes a capture or input, resuming the streams if they were paused.
    fn used(&self) {
        if let Some(control) = self.shared.used(Instant::now()) {
            let _ = self.control.send(control);
        }
    }

    /// The latest frame of stream `node`, waiting up to [`FIRST_FRAME`] for the first,
    /// after a pause up to [`RESUME`] for one from after it, and with `newer`, until
    /// `newer.until` for one numbered above `newer.seq`.
    pub(crate) fn frame(
        &self,
        node: u32,
        newer: Option<NewerThan>,
    ) -> Result<Arc<RawFrame>, String> {
        self.used();
        self.shared.wait(node, Instant::now() + FIRST_FRAME, newer)
    }

    /// Waits for the first frame of each of `nodes`, all within [`FIRST_FRAME`].
    pub(crate) fn wait_first(&self, nodes: &[u32]) {
        let deadline = Instant::now() + FIRST_FRAME;
        for &node in nodes {
            let _ = self.shared.wait(node, deadline, None);
        }
    }

    /// The number of stream `node`'s latest frame, 0 before the first. Asked for at each
    /// input, so an input counts as a use and resumes paused streams.
    pub(crate) fn frame_seq(&self, node: u32) -> u64 {
        self.used();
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
        let _ = self.control.send(Control::Quit);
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

/// The formats asked for: raw video in any 32-bit RGB packing, any size. No modifier is
/// offered, so the compositor sends memory buffers rather than DMA-BUFs.
///
/// `capped` asks for a variable rate (0/1: a frame when the screen changes) of at most
/// [`MAX_FRAMES_PER_SECOND`], as compositors offer it; otherwise any rate is taken, for a
/// source with a fixed one. Every frame of either is kept, so the last is never lost; idle
/// streams are paused to save the work.
fn format_param(capped: bool) -> Result<Vec<u8>, String> {
    let mut object = spa::pod::object!(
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
    );
    let max = spa::utils::Fraction {
        num: MAX_FRAMES_PER_SECOND,
        denom: 1,
    };
    let none = spa::utils::Fraction { num: 0, denom: 1 };
    if capped {
        object.properties.push(spa::pod::property!(
            FormatProperties::VideoFramerate,
            Fraction,
            none
        ));
        object.properties.push(spa::pod::property!(
            FormatProperties::VideoMaxFramerate,
            Choice,
            Range,
            Fraction,
            max,
            spa::utils::Fraction { num: 1, denom: 1 },
            max
        ));
    } else {
        object.properties.push(spa::pod::property!(
            FormatProperties::VideoFramerate,
            Choice,
            Range,
            Fraction,
            none,
            none,
            spa::utils::Fraction {
                num: 1000,
                denom: 1
            }
        ));
    }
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
    // A size of zero cannot be read, and would divide by zero later.
    if info.size().width == 0 || info.size().height == 0 {
        return None;
    }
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
    let Some(bytes) = data.data() else {
        return Err("the stream's buffers are not mapped".into());
    };
    Ok(copy_frame(
        bytes,
        offset,
        size,
        stride,
        seen.width,
        seen.height,
        layout,
    ))
}

/// The frame of `width` x `height` pixels at `offset` in `bytes`, rows `stride` bytes
/// apart, `size` bytes long; `None` when the sizes are zero or do not fit in `bytes`. A
/// stride that cannot hold a row is taken as the row's length. The last row may stop at
/// the pixels' end: it is padded to a full stride.
fn copy_frame(
    bytes: &[u8],
    offset: usize,
    size: usize,
    stride: i32,
    width: u32,
    height: u32,
    layout: PixelLayout,
) -> Option<RawFrame> {
    if width == 0 || height == 0 {
        return None;
    }
    let row = usize::try_from(width).ok()?.checked_mul(4)?;
    let rows = usize::try_from(height).ok()?;
    let stride = usize::try_from(stride)
        .ok()
        .filter(|s| *s >= row)
        .unwrap_or(row);
    let full = stride.checked_mul(rows)?;
    let need = stride.checked_mul(rows - 1)?.checked_add(row)?;
    let end = offset.checked_add(need.max(size.min(full)))?;
    let mut copy = bytes.get(offset..end)?.to_vec();
    copy.resize(full, 0);
    Some(RawFrame {
        width,
        height,
        stride,
        layout,
        data: copy,
    })
}

fn error(e: pw::Error) -> String {
    e.to_string()
}

/// What the PipeWire service says about its version, read in one round trip that
/// waits at most [`SERVICE_ANSWER`].
fn service_version(
    main_loop: &pw::main_loop::MainLoopRc,
    core: &pw::core::CoreRc,
) -> Result<ServiceVersion, String> {
    use std::cell::{Cell, RefCell};
    use std::rc::Rc;
    let reported: Rc<RefCell<Option<String>>> = Rc::new(RefCell::new(None));
    let answered = Rc::new(Cell::new(false));
    let pending = core.sync(0).map_err(error)?;
    let (seen, done, done_loop) = (
        Rc::clone(&reported),
        Rc::clone(&answered),
        main_loop.clone(),
    );
    // The service sends its info as soon as the client connects, so it arrives before
    // the answer to the sync sent after that.
    let _listener = core
        .add_listener_local()
        .info(move |info| {
            guarded(|| *seen.borrow_mut() = Some(info.version().to_owned()));
        })
        .done(move |id, seq| {
            guarded(|| {
                if id == pw::core::PW_ID_CORE && seq == pending {
                    done.set(true);
                    done_loop.quit();
                }
            });
        })
        .register();
    let late = main_loop.clone();
    let timer = main_loop.loop_().add_timer(move |_| late.quit());
    timer
        .update_timer(Some(SERVICE_ANSWER), None)
        .into_sync_result()
        .map_err(|e| e.to_string())?;
    main_loop.run();
    let text = reported.borrow();
    Ok(ServiceVersion::from_round_trip(
        text.as_deref(),
        answered.get(),
    ))
}

/// The reading thread: connects, starts one stream per node and runs until told to quit.
fn run(
    remote: Remote,
    nodes: &[u32],
    shared: &Arc<Shared>,
    control: pw::channel::Receiver<Control>,
    ready: &mpsc::Sender<Step>,
) -> Result<(), String> {
    pw::init();
    let main_loop = pw::main_loop::MainLoopRc::new(None).map_err(error)?;
    let context = pw::context::ContextRc::new(&main_loop, None).map_err(error)?;
    let core = match remote {
        Remote::Portal(fd) => {
            // libpipewire owns the descriptor only once connected: on failure it neither
            // closes it nor hands it back, and closing a bare descriptor takes `unsafe`
            // code. A duplicate of it shuts the connection down instead, so the portal's
            // PipeWire side is released; only the descriptor's number stays taken.
            let spare = fd.try_clone().map_err(|e| e.to_string())?;
            context.connect_fd_rc(fd, None).inspect_err(|_| {
                let _ = rustix::net::shutdown(&spare, rustix::net::Shutdown::Both);
            })
        }
        #[cfg(test)]
        Remote::Default => context.connect_rc(None),
    }
    .map_err(error)?;
    // Decided before any stream is set up, so nothing is read from a refused service.
    let verdict = service_version(&main_loop, &core)?.require();
    let refused = verdict.is_err();
    let _ = ready.send(Step::Service(verdict));
    if refused {
        return Ok(());
    }
    let capped = format_param(true)?;
    let any_rate = format_param(false)?;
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
            // Each callback's whole body is guarded: a panic drops that event.
            .state_changed(move |_, _, _, new| {
                guarded(|| match new {
                    StreamState::Error(e) => {
                        on_state.fail(node, format!("the stream failed: {e}"));
                    }
                    StreamState::Unconnected => on_state.fail(node, "the stream ended".into()),
                    _ => {}
                });
            })
            .param_changed(move |stream, seen, id, param| {
                guarded(|| {
                    if id != ParamType::Format.as_raw() {
                        return;
                    }
                    if let Some(n) = param.and_then(negotiated) {
                        *seen = n;
                        if let Some(pod) = Pod::from_bytes(&buffers) {
                            let _ = stream.update_params(&mut [pod]);
                        }
                    }
                });
            })
            .process(move |stream, seen| {
                guarded(|| match take_frame(stream, seen) {
                    Ok(Some(frame)) => on_frame.store(node, frame),
                    Ok(None) => {}
                    Err(why) => on_frame.fail(node, why),
                });
            })
            .register()
            .map_err(error)?;
        // In order of preference: the capped variable rate first.
        let mut params = [
            Pod::from_bytes(&capped).ok_or("the format did not serialize")?,
            Pod::from_bytes(&any_rate).ok_or("the format did not serialize")?,
        ];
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
    let controlled: Vec<StreamRc> = streams.iter().map(|(s, _)| s.clone()).collect();
    let _control = control.attach(main_loop.loop_(), move |c| match c {
        Control::Quit => quitting.quit(),
        Control::Active(on) => {
            for stream in &controlled {
                let _ = stream.set_active(on);
            }
        }
        Control::Restart => {
            for stream in &controlled {
                let _ = stream.set_active(false);
                let _ = stream.set_active(true);
            }
        }
    });
    let idle: Vec<StreamRc> = streams.iter().map(|(s, _)| s.clone()).collect();
    let idler = Arc::clone(shared);
    let timer = main_loop.loop_().add_timer(move |_| {
        guarded(|| {
            if idler.pause_if_idle(Instant::now()) {
                for stream in &idle {
                    let _ = stream.set_active(false);
                }
            }
        });
    });
    timer
        .update_timer(Some(IDLE_CHECK), Some(IDLE_CHECK))
        .into_sync_result()
        .map_err(|e| e.to_string())?;
    let _ = ready.send(Step::Ready);
    main_loop.run();
    for (stream, _) in &streams {
        let _ = stream.disconnect();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refused(outcome: Result<(), StartError>) -> String {
        match outcome {
            Err(StartError::Refused(why)) => why,
            other => panic!("not refused: {other:?}"),
        }
    }

    #[test]
    fn only_an_accepted_service_lets_the_start_go_on() {
        assert_eq!(service_outcome(Some(Step::Service(Ok(())))), Ok(()));
        assert_eq!(
            refused(service_outcome(Some(Step::Service(Err("too old".into()))))),
            "too old"
        );
    }

    #[test]
    fn a_capture_that_fails_before_the_service_is_checked_is_refused() {
        assert_eq!(
            refused(service_outcome(Some(Step::Failed(
                "connection refused".into()
            )))),
            "the PipeWire service's version cannot be read: connection refused"
        );
        assert_eq!(
            refused(service_outcome(None)),
            "the PipeWire service did not answer in time"
        );
        assert_eq!(
            refused(service_outcome(Some(Step::Ready))),
            "the PipeWire service's version was not checked"
        );
    }

    #[test]
    fn streams_that_fail_after_an_accepted_service_only_lose_captures() {
        assert_eq!(stream_outcome(Some(Step::Ready)), Ok(()));
        assert_eq!(
            stream_outcome(Some(Step::Failed("no format".into()))),
            Err(StartError::Failed("no format".into()))
        );
        assert_eq!(
            stream_outcome(None),
            Err(StartError::Failed("PipeWire did not start in time".into()))
        );
        assert!(matches!(
            stream_outcome(Some(Step::Service(Ok(())))),
            Err(StartError::Failed(_))
        ));
    }

    fn pixel(value: u8) -> RawFrame {
        RawFrame {
            width: 1,
            height: 1,
            stride: 4,
            layout: layout(VideoFormat::BGRx).unwrap(),
            data: vec![value; 4],
        }
    }

    fn shared() -> Arc<Shared> {
        Arc::new(Shared::new(Instant::now()))
    }

    fn got(frame: Result<Arc<RawFrame>, String>) -> RawFrame {
        RawFrame::clone(&frame.unwrap())
    }

    #[test]
    fn a_capture_after_input_waits_for_a_newer_frame_until_its_deadline() {
        let shared = shared();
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
        assert_eq!(got(shared.wait(7, started, Some(mark))), pixel(2));
        assert!(started.elapsed() < Duration::from_secs(4));
        paint.join().unwrap();
        // Once newer, no more waiting.
        let started = Instant::now();
        assert_eq!(got(shared.wait(7, started, Some(mark))), pixel(2));
        assert!(started.elapsed() < Duration::from_millis(100));
        assert_eq!(got(shared.wait(7, started, None)), pixel(2));
    }

    #[test]
    fn a_screen_that_did_not_change_is_captured_as_it_was_once_the_deadline_passes() {
        let shared = shared();
        shared.store(7, pixel(1));
        let wait = Duration::from_millis(150);
        let mark = NewerThan {
            seq: shared.seq(7),
            until: Instant::now() + wait,
        };
        let started = Instant::now();
        assert_eq!(got(shared.wait(7, started, Some(mark))), pixel(1));
        let waited = started.elapsed();
        assert!(waited >= wait - Duration::from_millis(5) && waited < wait * 5);
        // No frame at all is still a failure once the first one's deadline passes.
        let none = shared.wait(8, Instant::now(), Some(mark));
        assert!(none.is_err());
    }

    #[test]
    fn the_streams_pause_when_idle_and_resume_on_the_next_use() {
        let t0 = Instant::now();
        let shared = Shared::new(t0);
        // Running, and used again: nothing to resume.
        assert_eq!(shared.used(t0), None);
        assert!(!shared.pause_if_idle(t0 + IDLE - Duration::from_millis(1)));
        // A use pushes the idle time back.
        assert_eq!(shared.used(t0 + Duration::from_secs(1)), None);
        assert!(!shared.pause_if_idle(t0 + IDLE));
        assert!(shared.pause_if_idle(t0 + Duration::from_secs(1) + IDLE));
        // Paused once only.
        assert!(!shared.pause_if_idle(t0 + IDLE * 3));
        // The next use resumes them, once.
        assert_eq!(shared.used(t0 + IDLE * 3), Some(Control::Active(true)));
        assert_eq!(shared.used(t0 + IDLE * 3), None);
    }

    #[test]
    fn after_a_resume_only_a_frame_from_after_it_is_captured() {
        let shared = shared();
        shared.store(7, pixel(1));
        assert!(shared.pause_if_idle(Instant::now() + IDLE));
        // Resumed now: the frame from before the pause is not taken, a new one is.
        assert_eq!(shared.used(Instant::now()), Some(Control::Active(true)));
        let painter = Arc::clone(&shared);
        let paint = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            painter.store(7, pixel(2));
        });
        let started = Instant::now();
        assert_eq!(got(shared.wait(7, started, None)), pixel(2));
        assert!(started.elapsed() < RESUME);
        paint.join().unwrap();
        // That frame is newer than any input sent before the resume, so it also ends the
        // wait for the screen to change.
        let mark = NewerThan {
            seq: 1,
            until: Instant::now() + Duration::from_secs(5),
        };
        let started = Instant::now();
        assert_eq!(got(shared.wait(7, started, Some(mark))), pixel(2));
        assert!(started.elapsed() < Duration::from_millis(100));
    }

    #[test]
    fn no_frame_after_a_resume_fails_the_capture_once_its_deadline_passes() {
        let shared = shared();
        shared.store(7, pixel(1));
        assert!(shared.pause_if_idle(Instant::now() + IDLE));
        // Resumed long enough ago that the wait for a new frame is over.
        let past = Instant::now().checked_sub(RESUME).unwrap();
        assert_eq!(shared.used(past), Some(Control::Active(true)));
        let failed = shared.wait(7, Instant::now(), None);
        assert!(failed.unwrap_err().contains("resumed"));
        // The streams still run: not resumed again, and still paused once idle.
        assert!(!shared.pause_if_idle(Instant::now()));
        assert!(shared.pause_if_idle(Instant::now() + IDLE));
        // The failure is not final: the next use restarts the streams and waits anew, and
        // uses during that wait restart nothing more.
        assert_eq!(shared.used(Instant::now()), Some(Control::Restart));
        assert_eq!(shared.used(Instant::now()), None);
        let painter = Arc::clone(&shared);
        let paint = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            painter.store(7, pixel(2));
        });
        assert_eq!(got(shared.wait(7, Instant::now(), None)), pixel(2));
        paint.join().unwrap();
        // Once a frame came, a use resumes nothing.
        assert_eq!(shared.used(Instant::now()), None);
    }

    #[test]
    fn a_frame_arriving_after_a_failed_resume_is_kept_without_a_restart() {
        let shared = shared();
        shared.store(7, pixel(1));
        assert!(shared.pause_if_idle(Instant::now() + IDLE));
        let past = Instant::now().checked_sub(RESUME).unwrap();
        assert_eq!(shared.used(past), Some(Control::Active(true)));
        assert!(shared.wait(7, Instant::now(), None).is_err());
        // The stream ran on and its frame came late: the next capture takes it, and
        // nothing is restarted or resumed.
        shared.store(7, pixel(2));
        assert_eq!(shared.used(Instant::now()), None);
        let started = Instant::now();
        assert_eq!(got(shared.wait(7, started, None)), pixel(2));
        assert!(started.elapsed() < Duration::from_millis(100));
        // Running all along, so the idle timer still pauses them.
        assert!(shared.pause_if_idle(Instant::now() + IDLE));
    }

    #[test]
    fn a_failed_resume_restarts_the_running_streams_on_the_next_use() {
        let shared = shared();
        shared.store(7, pixel(1));
        shared.store(9, pixel(1));
        assert!(shared.pause_if_idle(Instant::now() + IDLE));
        let past = Instant::now().checked_sub(RESUME).unwrap();
        assert_eq!(shared.used(past), Some(Control::Active(true)));
        // Screen 7 sent nothing after the resume while screen 9 goes on painting.
        assert!(shared.wait(7, Instant::now(), None).is_err());
        shared.store(9, pixel(2));
        assert_eq!(got(shared.wait(9, Instant::now(), None)), pixel(2));
        // Not paused, yet the next use restarts the streams, as screen 7 still sent
        // nothing, and its capture waits anew instead of failing at once.
        assert_eq!(shared.used(Instant::now()), Some(Control::Restart));
        assert_eq!(shared.used(Instant::now()), None);
        let painter = Arc::clone(&shared);
        let paint = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            painter.store(7, pixel(3));
        });
        assert_eq!(got(shared.wait(7, Instant::now(), None)), pixel(3));
        paint.join().unwrap();
    }

    #[test]
    fn a_frame_is_copied_only_when_its_sizes_are_valid_and_fit() {
        let layout = layout(VideoFormat::BGRx).unwrap();
        let bytes: Vec<u8> = (0..=255).collect();
        let copy = |offset, size, stride, width, height| {
            copy_frame(&bytes, offset, size, stride, width, height, layout)
        };
        // 2 x 2 pixels, rows 12 bytes apart, the last row cut at its pixels' end.
        let frame = copy(4, 20, 12, 2, 2).unwrap();
        assert_eq!((frame.width, frame.height, frame.stride), (2, 2, 12));
        assert_eq!(frame.data.len(), 24);
        assert_eq!(frame.data[..20], bytes[4..24]);
        assert_eq!(frame.data[20..], [0; 4]);
        // A stride too short for a row, or negative, is the row's length.
        assert_eq!(copy(0, 16, 4, 2, 2).unwrap().stride, 8);
        assert_eq!(copy(0, 16, -8, 2, 2).unwrap().stride, 8);
        // Zero sizes, data past the buffer, and offsets that overflow are refused.
        assert!(copy(0, 16, 8, 0, 2).is_none());
        assert!(copy(0, 16, 8, 2, 0).is_none());
        assert!(copy(250, 16, 8, 2, 2).is_none());
        assert!(copy(usize::MAX, 16, 8, 2, 2).is_none());
        assert!(copy(0, 16, i32::MAX, u32::MAX, u32::MAX).is_none());
    }

    #[test]
    fn a_panic_in_a_callback_is_contained() {
        assert_eq!(guarded(|| 5), Some(5));
        assert_eq!(guarded(|| -> u8 { panic!("a bad frame") }), None);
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
        for bytes in [
            format_param(true).unwrap(),
            format_param(false).unwrap(),
            buffers_param().unwrap(),
        ] {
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
        // Starting at all means the service reported a version of 1.0 or later.
        let capturer = Capturer::start(Remote::Default, vec![node]).unwrap();
        let frame = capturer.frame(node, None).unwrap();
        // With `DEWEE_PIPEWIRE_FLOWING` set, the source sends frames all the time: once
        // the streams are paused, they stop (one already under way may still land).
        if std::env::var_os("DEWEE_PIPEWIRE_FLOWING").is_some() {
            // Every frame is kept, above the cap too: a 30 a second source gives well over
            // 10 in a second.
            let before = capturer.shared.seq(node);
            std::thread::sleep(Duration::from_secs(1));
            let kept = capturer.shared.seq(node) - before;
            assert!(
                kept > u64::from(MAX_FRAMES_PER_SECOND) + 5,
                "{kept} frames kept in 1 s"
            );
            assert!(capturer.shared.pause_if_idle(Instant::now() + IDLE));
            let _ = capturer.control.send(Control::Active(false));
            std::thread::sleep(Duration::from_millis(300));
            let paused = capturer.shared.seq(node);
            std::thread::sleep(Duration::from_millis(500));
            assert_eq!(
                capturer.shared.seq(node),
                paused,
                "frames kept coming while paused"
            );
        }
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
