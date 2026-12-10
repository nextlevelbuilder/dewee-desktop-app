//! The clipboard's transfers through the file descriptors the portal hands out. Each is
//! non-blocking and bounded by a deadline, so a peer that never reads, or never closes its
//! end, holds nothing up for longer than that.

use rustix::event::{poll, PollFd, PollFlags, Timespec};
use rustix::fs::{fcntl_getfl, fcntl_setfl, OFlags};
use std::fs::File;
use std::io::{self, ErrorKind, Read, Write};
use std::os::fd::OwnedFd;
use std::time::{Duration, Instant};

fn nonblocking(fd: OwnedFd) -> io::Result<File> {
    let flags = fcntl_getfl(&fd)?;
    fcntl_setfl(&fd, flags | OFlags::NONBLOCK)?;
    Ok(File::from(fd))
}

/// Waits until `file` is ready for `events` (or its peer is gone), failing at `deadline`.
fn ready(file: &File, events: PollFlags, deadline: Instant) -> io::Result<()> {
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(io::Error::new(
                ErrorKind::TimedOut,
                "the clipboard's other end did not answer in time",
            ));
        }
        let timeout =
            Timespec::try_from(left).map_err(|_| io::Error::from(ErrorKind::InvalidInput))?;
        let mut fds = [PollFd::new(file, events)];
        match poll(&mut fds, Some(&timeout)) {
            Ok(0) | Err(rustix::io::Errno::INTR) => {}
            Ok(_) => return Ok(()),
            Err(e) => return Err(e.into()),
        }
    }
}

fn retry(e: &io::Error) -> bool {
    matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted)
}

/// Reads `fd` to its end, keeping at most `max` bytes, within `within`. Stops reading once
/// `max` bytes are kept, and closes `fd` either way.
pub fn read_to_end(fd: OwnedFd, max: usize, within: Duration) -> io::Result<Vec<u8>> {
    let deadline = Instant::now() + within;
    let mut file = nonblocking(fd)?;
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    while bytes.len() < max {
        ready(&file, PollFlags::IN, deadline)?;
        match file.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => bytes.extend_from_slice(&chunk[..n.min(max - bytes.len())]),
            Err(e) if retry(&e) => {}
            Err(e) => return Err(e),
        }
    }
    Ok(bytes)
}

/// Writes all of `bytes` to `fd` within `within`, then closes it.
pub fn write_all(fd: OwnedFd, mut bytes: &[u8], within: Duration) -> io::Result<()> {
    let deadline = Instant::now() + within;
    let mut file = nonblocking(fd)?;
    while !bytes.is_empty() {
        ready(&file, PollFlags::OUT, deadline)?;
        match file.write(bytes) {
            Ok(0) => return Err(ErrorKind::WriteZero.into()),
            Ok(n) => bytes = &bytes[n..],
            Err(e) if retry(&e) => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixStream;

    fn pair() -> (OwnedFd, UnixStream) {
        let (ours, theirs) = UnixStream::pair().unwrap();
        (OwnedFd::from(ours), theirs)
    }

    const SOON: Duration = Duration::from_millis(200);

    #[test]
    fn a_read_takes_everything_until_the_other_end_closes_up_to_the_limit() {
        let (fd, mut theirs) = pair();
        let writer = std::thread::spawn(move || theirs.write_all(&[7u8; 100_000]).unwrap());
        assert_eq!(read_to_end(fd, 1 << 20, SOON * 10).unwrap(), [7u8; 100_000]);
        writer.join().unwrap();

        let (fd, mut theirs) = pair();
        theirs.write_all(b"hello world").unwrap();
        // Still open: the limit ends the read, not the deadline.
        assert_eq!(read_to_end(fd, 5, SOON).unwrap(), b"hello");
    }

    #[test]
    fn a_read_gives_up_in_time_when_the_other_end_never_closes() {
        let (fd, mut theirs) = pair();
        theirs.write_all(b"partial").unwrap();
        let started = Instant::now();
        let e = read_to_end(fd, 1 << 20, SOON).unwrap_err();
        assert_eq!(e.kind(), ErrorKind::TimedOut);
        assert!(started.elapsed() < SOON * 5);
        drop(theirs);
    }

    #[test]
    fn a_write_delivers_everything_and_closes_its_end() {
        let (fd, mut theirs) = pair();
        let reader = std::thread::spawn(move || {
            let mut got = Vec::new();
            theirs.read_to_end(&mut got).unwrap();
            got
        });
        let bytes = vec![9u8; 1 << 20];
        write_all(fd, &bytes, SOON * 25).unwrap();
        assert_eq!(reader.join().unwrap(), bytes);
    }

    #[test]
    fn a_write_gives_up_in_time_when_the_other_end_never_reads() {
        let (fd, theirs) = pair();
        let started = Instant::now();
        let e = write_all(fd, &vec![1u8; 16 << 20], SOON).unwrap_err();
        assert_eq!(e.kind(), ErrorKind::TimedOut);
        assert!(started.elapsed() < SOON * 5);
        drop(theirs);
    }
}
