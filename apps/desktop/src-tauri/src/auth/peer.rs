//! Which OS account owns a connection to the sign-in listener.
//!
//! On Linux, other accounts on the same computer can connect to `127.0.0.1` too, so the
//! listener answers only connections owned by the app's own account. The kernel is asked
//! about the exact connection (`sock_diag`), so one lookup costs the same however many
//! sockets the computer has. Where that interface is unavailable, the socket table in
//! `/proc/net` is read instead. On Windows and macOS every connection passes: there the
//! sign-in address does not reach other accounts.

use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::Arc;

/// The owner of a connection could not be looked up, so none can be trusted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Unchecked;

/// Whether the connection from `peer` to the listener at `local` is owned by this app's
/// OS account. `Ok(false)` for another account, for a connection that is gone, and for a
/// lookup that failed for a passing reason (that one connection is closed). `Err` only
/// when the lookup itself no longer works, which ends the sign-in.
pub type SameUser = Arc<dyn Fn(SocketAddr, SocketAddr) -> Result<bool, Unchecked> + Send + Sync>;

/// Prepares a `SameUser` check for one sign-in; `Err` when this way of looking up
/// owners is not available here.
pub type Lookup = Arc<dyn Fn() -> Result<SameUser, Unchecked> + Send + Sync>;

/// A lookup that is always `check`.
#[cfg(any(not(target_os = "linux"), test))]
pub fn fixed(check: SameUser) -> Lookup {
    Arc::new(move || Ok(check.clone()))
}

/// The lookups this platform offers, preferred first.
pub fn for_this_platform() -> Vec<Lookup> {
    #[cfg(target_os = "linux")]
    {
        vec![Arc::new(linux::netlink), Arc::new(linux::proc_table)]
    }
    #[cfg(not(target_os = "linux"))]
    {
        vec![fixed(Arc::new(|_, _| Ok(true)))]
    }
}

/// The first of `lookups` that `probe` proves on this computer. Without one, the
/// browser's own callback would be turned away too, so the sign-in must not start.
pub fn choose(lookups: &[Lookup]) -> Result<SameUser, Unchecked> {
    lookups
        .iter()
        .filter_map(|prepare| prepare().ok())
        .find(|check| probe(check).is_ok())
        .ok_or(Unchecked)
}

/// Prove that `check` works before the browser opens: a connection this process makes
/// to itself must be found and owned by this account.
pub fn probe(check: &SameUser) -> Result<(), Unchecked> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|_| Unchecked)?;
    let local = listener.local_addr().map_err(|_| Unchecked)?;
    // Both ends stay open until the lookup is done, so the connection is in the table.
    let _client = TcpStream::connect(local).map_err(|_| Unchecked)?;
    let (_accepted, peer) = listener.accept().map_err(|_| Unchecked)?;
    match check(peer, local) {
        Ok(true) => Ok(()),
        Ok(false) | Err(Unchecked) => Err(Unchecked),
    }
}

/// `sock_diag` messages, as bytes: one exact-socket request and its answer.
#[cfg(any(target_os = "linux", test))]
mod diag {
    use std::net::SocketAddrV4;

    const SOCK_DIAG_BY_FAMILY: u16 = 20;
    const NLMSG_ERROR: u16 = 2;
    const NLM_F_REQUEST: u16 = 1;
    const AF_INET: u8 = 2;
    const AF_INET6: u8 = 10;
    const IPPROTO_TCP: u8 = 6;
    const TCP_ESTABLISHED: u8 = 1;
    const ENOENT: i32 = 2;
    /// A message header, then `inet_diag_req_v2`.
    pub const REQUEST_LEN: usize = 16 + 56;
    /// A message header, then `inet_diag_msg` up to and including `idiag_inode`.
    const ANSWER_LEN: usize = 16 + 72;

    /// The request for the socket at `peer` connected to `local`: no dump, so the kernel
    /// looks up that one connection instead of walking its tables.
    pub fn request(seq: u32, peer: SocketAddrV4, local: SocketAddrV4) -> [u8; REQUEST_LEN] {
        let mut out = [0u8; REQUEST_LEN];
        out[0..4].copy_from_slice(&(REQUEST_LEN as u32).to_ne_bytes());
        out[4..6].copy_from_slice(&SOCK_DIAG_BY_FAMILY.to_ne_bytes());
        out[6..8].copy_from_slice(&NLM_F_REQUEST.to_ne_bytes());
        out[8..12].copy_from_slice(&seq.to_ne_bytes());
        // Port id 0: the kernel fills in this socket's.
        out[16] = AF_INET;
        out[17] = IPPROTO_TCP;
        out[20..24].copy_from_slice(&(1u32 << TCP_ESTABLISHED).to_ne_bytes());
        // `inet_diag_sockid`: the socket's own end (source) is the connecting end.
        out[24..26].copy_from_slice(&peer.port().to_be_bytes());
        out[26..28].copy_from_slice(&local.port().to_be_bytes());
        out[28..32].copy_from_slice(&peer.ip().octets());
        out[44..48].copy_from_slice(&local.ip().octets());
        // Interface 0 (any), and no cookie.
        out[64..72].fill(0xFF);
        out
    }

    #[derive(Debug, PartialEq, Eq)]
    pub enum Answer {
        /// The connection's owner, when the answer is exactly the established socket at
        /// `peer` connected to `local`; `None` for any other socket.
        Socket(Option<u32>),
        /// The kernel has no such socket.
        NotFound,
        /// The kernel refused with this error number.
        Refused(i32),
        /// An answer to an earlier request.
        Stale,
        /// Not an answer this request can have.
        Malformed,
    }

    fn u16_at(b: &[u8], at: usize) -> u16 {
        u16::from_ne_bytes([b[at], b[at + 1]])
    }

    fn u32_at(b: &[u8], at: usize) -> u32 {
        u32::from_ne_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
    }

    /// Read the answer to request `seq` about `peer` connected to `local`.
    pub fn answer(msg: &[u8], seq: u32, peer: SocketAddrV4, local: SocketAddrV4) -> Answer {
        if msg.len() < 16 {
            return Answer::Malformed;
        }
        let len = u32_at(msg, 0) as usize;
        if len < 16 || len > msg.len() {
            return Answer::Malformed;
        }
        let msg = &msg[..len];
        if u32_at(msg, 8) != seq {
            return Answer::Stale;
        }
        match u16_at(msg, 4) {
            NLMSG_ERROR if len >= 20 => {
                match i32::from_ne_bytes([msg[16], msg[17], msg[18], msg[19]]) {
                    e if e == -ENOENT => Answer::NotFound,
                    e if e < 0 => Answer::Refused(-e),
                    _ => Answer::Malformed,
                }
            }
            SOCK_DIAG_BY_FAMILY if len >= ANSWER_LEN => {
                let exact = msg[17] == TCP_ESTABLISHED
                    && msg[20..22] == peer.port().to_be_bytes()
                    && msg[22..24] == local.port().to_be_bytes()
                    && match msg[16] {
                        AF_INET => {
                            msg[24..28] == peer.ip().octets() && msg[40..44] == local.ip().octets()
                        }
                        // A dual-stack socket answers with IPv4-mapped addresses.
                        AF_INET6 => {
                            msg[24..40] == peer.ip().to_ipv6_mapped().octets()
                                && msg[40..56] == local.ip().to_ipv6_mapped().octets()
                        }
                        _ => false,
                    };
                Answer::Socket(exact.then(|| u32_at(msg, 80)))
            }
            _ => Answer::Malformed,
        }
    }
}

/// The kernel's TCP socket tables (`/proc/net/tcp` and `tcp6`), as text.
#[cfg(any(target_os = "linux", test))]
mod table {
    use std::collections::HashMap;
    use std::io::{self, BufRead, BufReader, Read};
    use std::net::SocketAddrV4;
    use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};

    /// The state column of an established connection.
    const ESTABLISHED: &[u8] = b"01";
    /// Bytes read from a table file at a time.
    const CHUNK: usize = 64 * 1024;

    /// `peer` and `local` as an IPv4 table writes them: each 32-bit word in the host's
    /// byte order as hex, then the port as hex.
    pub fn v4(addr: SocketAddrV4) -> String {
        let word = u32::from_ne_bytes(addr.ip().octets());
        format!("{word:08X}:{:04X}", addr.port())
    }

    /// The same address as an IPv6 table writes it for a dual-stack socket
    /// (`::ffff:a.b.c.d`).
    pub fn v4_mapped(addr: SocketAddrV4) -> String {
        let octets = addr.ip().to_ipv6_mapped().octets();
        let words: String = octets
            .chunks_exact(4)
            .map(|w| format!("{:08X}", u32::from_ne_bytes([w[0], w[1], w[2], w[3]])))
            .collect();
        format!("{words}:{:04X}", addr.port())
    }

    /// What the rows for one connection have said so far.
    #[derive(Clone, Copy)]
    enum Rows {
        None,
        Owner(u32),
        Untrusted,
    }

    /// For each `(peer, remote)` in `wanted`, the uid that owns the established socket at
    /// `peer` connected to `remote`, from one pass over `table`. Each loopback connection
    /// has two rows, one per end; this is the row of the connecting end, so the listener's
    /// own end never answers for it. Rows in any other state are not the live connection.
    /// `None` when no row matches, or when matching rows disagree or cannot be read:
    /// nothing is trusted then. The rows are read one at a time into one buffer, so a large
    /// table is never held whole.
    pub fn owners(
        mut table: impl BufRead,
        wanted: &[(&str, &str)],
    ) -> io::Result<Vec<Option<u32>>> {
        let mut rows = vec![Rows::None; wanted.len()];
        let mut row = Vec::with_capacity(256);
        // The first line is the header.
        let mut header = true;
        loop {
            row.clear();
            if table.read_until(b'\n', &mut row)? == 0 {
                break;
            }
            if std::mem::take(&mut header) {
                continue;
            }
            let mut fields = row
                .split(|b| b.is_ascii_whitespace())
                .filter(|field| !field.is_empty());
            // Columns: sl, local, remote, state, queues, timer, retransmits, uid.
            let (Some(local), Some(rem), Some(state)) =
                (fields.nth(1), fields.next(), fields.next())
            else {
                continue;
            };
            // Most rows of a large table are listening sockets.
            if state != ESTABLISHED {
                continue;
            }
            let uid = fields
                .nth(3)
                .and_then(|uid| std::str::from_utf8(uid).ok()?.parse::<u32>().ok());
            for (seen, (peer, remote)) in rows.iter_mut().zip(wanted) {
                if !(local.eq_ignore_ascii_case(peer.as_bytes())
                    && rem.eq_ignore_ascii_case(remote.as_bytes()))
                {
                    continue;
                }
                *seen = match (*seen, uid) {
                    (Rows::None, Some(uid)) => Rows::Owner(uid),
                    (Rows::Owner(owner), Some(uid)) if owner == uid => Rows::Owner(uid),
                    _ => Rows::Untrusted,
                };
            }
        }
        Ok(rows
            .into_iter()
            .map(|seen| match seen {
                Rows::Owner(uid) => Some(uid),
                Rows::None | Rows::Untrusted => None,
            })
            .collect())
    }

    /// One table file, read by one lookup at a time. Generating the text costs the kernel
    /// time in proportion to the sockets on the computer, so lookups do not each read it:
    ///
    /// - A lookup asks before it waits, once its connection has been accepted.
    /// - Only one read runs at a time. A read looks for the connection of every lookup that
    ///   asked before the read started, and of no other, so the rows that decide a lookup
    ///   were written after its connection was accepted.
    /// - When the read ends, all of those lookups are decided at once. A lookup that asked
    ///   while it ran is looked up by the next read, together with every other lookup that
    ///   asked by then, whichever of them starts it.
    /// - A failed read decides nothing. Its error goes to the lookup that ran it; the others
    ///   wait for the next read. A read that panics ends the same way, so the lookups it was
    ///   reading for are not left waiting for a read that never ends.
    ///
    /// So, while reads succeed, a lookup waits for at most the read under way when it asked
    /// and one more read, however many lookups arrive.
    pub struct Shared<O> {
        open: O,
        turns: Mutex<Turns>,
        /// Signalled whenever a read ends.
        ended: Condvar,
    }

    #[derive(Default)]
    struct Turns {
        /// The number of the next lookup to ask.
        next: u64,
        /// Whether a read is under way. This, not the mutex, keeps a second read out: it
        /// stays set while the table is read with the mutex released, and only `Reading`
        /// clears it.
        reading: bool,
        /// Lookups that asked and are in no read yet: the number, and the connecting end and
        /// the end it is connected to, as the table writes them.
        waiting: Vec<(u64, String, String)>,
        /// Owners found by reads that ended, by lookup, until the lookup takes its own.
        decided: HashMap<u64, Option<u32>>,
    }

    /// A lookup that has asked and not yet had its answer.
    pub struct Asked(u64);

    /// The read under way, run by lookup `number` for every lookup in `batch`. Dropping it
    /// ends the read, however the lookup leaves `wait`: by returning, by an error or by a
    /// panic. In one lock hold it clears `reading`, then hands each lookup in `batch` its
    /// owner from `found`; without `found` (a failed or panicking read) it puts the other
    /// lookups back to wait for the next read. Then it wakes every waiting lookup.
    struct Reading<'a, O> {
        shared: &'a Shared<O>,
        number: u64,
        batch: Vec<(u64, String, String)>,
        found: Option<Vec<Option<u32>>>,
    }

    impl<O> Drop for Reading<'_, O> {
        fn drop(&mut self) {
            let mut turns = self.shared.turns();
            turns.reading = false;
            match self.found.take() {
                Some(found) => {
                    for ((asked, _, _), owner) in
                        std::mem::take(&mut self.batch).into_iter().zip(found)
                    {
                        if asked != self.number {
                            turns.decided.insert(asked, owner);
                        }
                    }
                }
                None => {
                    let number = self.number;
                    turns.waiting.extend(
                        std::mem::take(&mut self.batch)
                            .into_iter()
                            .filter(|(asked, _, _)| *asked != number),
                    );
                }
            }
            drop(turns);
            self.shared.ended.notify_all();
        }
    }

    impl<O> Shared<O> {
        fn turns(&self) -> MutexGuard<'_, Turns> {
            // Nothing that can panic runs while the lock is held, so the state is whole even
            // if the lock was poisoned.
            self.turns.lock().unwrap_or_else(PoisonError::into_inner)
        }
    }

    impl<O, T> Shared<O>
    where
        O: Fn() -> io::Result<T>,
        T: Read,
    {
        pub fn new(open: O) -> Self {
            Self {
                open,
                turns: Mutex::new(Turns::default()),
                ended: Condvar::new(),
            }
        }

        /// The uid that owns the established socket at `peer` connected to `remote`, from
        /// a read that started after this call.
        pub fn owner(&self, peer: String, remote: String) -> io::Result<Option<u32>> {
            self.wait(self.ask(peer, remote))
        }

        /// Ask for the owner of the socket at `peer` connected to `remote`. Only reads that
        /// start after this returns look for it.
        pub fn ask(&self, peer: String, remote: String) -> Asked {
            let mut turns = self.turns();
            let number = turns.next;
            turns.next += 1;
            turns.waiting.push((number, peer, remote));
            Asked(number)
        }

        /// The answer to `asked`, reading the table when no read is under way.
        pub fn wait(&self, Asked(number): Asked) -> io::Result<Option<u32>> {
            let mut turns = self.turns();
            // A decided lookup returns even while a later read runs.
            while !turns.decided.contains_key(&number) && turns.reading {
                turns = self
                    .ended
                    .wait(turns)
                    .unwrap_or_else(PoisonError::into_inner);
            }
            if let Some(owner) = turns.decided.remove(&number) {
                return Ok(owner);
            }
            // No read is under way, and this lookup is still waiting: read for every lookup
            // that is.
            let batch = std::mem::take(&mut turns.waiting);
            turns.reading = true;
            drop(turns);
            // From here the read ends when `read` is dropped, on every way out.
            let mut read = Reading {
                shared: self,
                number,
                batch,
                found: None,
            };
            let wanted: Vec<(&str, &str)> = read
                .batch
                .iter()
                .map(|(_, peer, remote)| (peer.as_str(), remote.as_str()))
                .collect();
            let found = (self.open)()
                .and_then(|table| owners(BufReader::with_capacity(CHUNK, table), &wanted))?;
            let mine = read
                .batch
                .iter()
                .zip(&found)
                .find_map(|((asked, _, _), owner)| (*asked == number).then_some(*owner))
                .flatten();
            read.found = Some(found);
            Ok(mine)
        }
    }

    /// The uid that owns the established socket at `peer` connected to `local`, from
    /// `tcp`, or from `tcp6` for a dual-stack socket. `None` when neither lists it.
    pub fn owner_in<T, U, A, B>(
        tcp: &Shared<T>,
        tcp6: &Shared<U>,
        peer: SocketAddrV4,
        local: SocketAddrV4,
    ) -> io::Result<Option<u32>>
    where
        T: Fn() -> io::Result<A>,
        U: Fn() -> io::Result<B>,
        A: Read,
        B: Read,
    {
        if let Some(owner) = tcp.owner(v4(peer), v4(local))? {
            return Ok(Some(owner));
        }
        // A dual-stack socket is listed with the IPv6 sockets. Only a kernel without IPv6
        // has no such table, and then no such socket either.
        match tcp6.owner(v4_mapped(peer), v4_mapped(local)) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            answer => answer,
        }
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::{diag, table, SameUser, Unchecked};
    use std::io;
    use std::net::{SocketAddr, SocketAddrV4};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::sync::{Arc, Mutex};

    fn me() -> u32 {
        // SAFETY: `geteuid` takes no arguments, has no preconditions and cannot fail.
        unsafe { libc::geteuid() }
    }

    /// An error that says nothing about the lookup itself (an interrupted call, memory or
    /// file handles short for a moment): only the connection at hand is turned away.
    fn passing(error: &io::Error) -> bool {
        matches!(
            error.raw_os_error(),
            Some(
                libc::EINTR
                    | libc::EAGAIN
                    | libc::ENOBUFS
                    | libc::ENOMEM
                    | libc::EMFILE
                    | libc::ENFILE
            )
        )
    }

    fn v4(peer: SocketAddr, local: SocketAddr) -> Option<(SocketAddrV4, SocketAddrV4)> {
        match (peer, local) {
            (SocketAddr::V4(peer), SocketAddr::V4(local)) => Some((peer, local)),
            _ => None,
        }
    }

    /// The exact-socket lookup, over one `sock_diag` socket opened for this sign-in.
    pub fn netlink() -> Result<SameUser, Unchecked> {
        let diag = Arc::new(Diag::open().map_err(|_| Unchecked)?);
        Ok(Arc::new(move |peer, local| {
            let Some((peer, local)) = v4(peer, local) else {
                return Ok(false);
            };
            match diag.owner(peer, local) {
                Ok(owner) => Ok(owner == Some(me())),
                Err(error) if passing(&error) => Ok(false),
                Err(_) => Err(Unchecked),
            }
        }))
    }

    struct Diag {
        /// The socket, and the number of the last request sent on it.
        socket: Mutex<(OwnedFd, u32)>,
    }

    impl Diag {
        fn open() -> io::Result<Self> {
            // SAFETY: plain socket creation; the result is checked before use.
            let fd = unsafe {
                libc::socket(
                    libc::AF_NETLINK,
                    libc::SOCK_DGRAM | libc::SOCK_CLOEXEC,
                    libc::NETLINK_SOCK_DIAG,
                )
            };
            if fd < 0 {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: `fd` is a socket just created and owned by nothing else.
            let fd = unsafe { OwnedFd::from_raw_fd(fd) };
            // The kernel answers while the request is sent; a missing answer is not
            // waited for long.
            let timeout = libc::timeval {
                tv_sec: 1,
                tv_usec: 0,
            };
            // SAFETY: `timeout` is a valid `timeval` and the length is its size.
            let set = unsafe {
                libc::setsockopt(
                    fd.as_raw_fd(),
                    libc::SOL_SOCKET,
                    libc::SO_RCVTIMEO,
                    (&timeout as *const libc::timeval).cast(),
                    std::mem::size_of::<libc::timeval>() as libc::socklen_t,
                )
            };
            if set != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Self {
                socket: Mutex::new((fd, 0)),
            })
        }

        /// The owner of the established socket at `peer` connected to `local`; `None`
        /// when there is none.
        fn owner(&self, peer: SocketAddrV4, local: SocketAddrV4) -> io::Result<Option<u32>> {
            let mut socket = self
                .socket
                .lock()
                .map_err(|_| io::Error::other("poisoned"))?;
            socket.1 = socket.1.wrapping_add(1);
            let (fd, seq) = (socket.0.as_raw_fd(), socket.1);
            let request = diag::request(seq, peer, local);
            // SAFETY: an all-zero `sockaddr_nl` is valid; the family is set next.
            let mut kernel: libc::sockaddr_nl = unsafe { std::mem::zeroed() };
            kernel.nl_family = libc::AF_NETLINK as libc::sa_family_t;
            loop {
                // SAFETY: `request` and `kernel` are valid for the lengths given.
                let sent = unsafe {
                    libc::sendto(
                        fd,
                        request.as_ptr().cast(),
                        request.len(),
                        0,
                        (&kernel as *const libc::sockaddr_nl).cast(),
                        std::mem::size_of::<libc::sockaddr_nl>() as libc::socklen_t,
                    )
                };
                if sent >= 0 {
                    break;
                }
                let error = io::Error::last_os_error();
                if error.kind() != io::ErrorKind::Interrupted {
                    return Err(error);
                }
            }
            let mut buf = [0u8; 1024];
            // An answer left over from an earlier request that timed out is skipped.
            for _ in 0..8 {
                // SAFETY: an all-zero `sockaddr_nl` is valid; the kernel fills it in.
                let mut from: libc::sockaddr_nl = unsafe { std::mem::zeroed() };
                let mut from_len = std::mem::size_of::<libc::sockaddr_nl>() as libc::socklen_t;
                // SAFETY: `buf`, `from` and `from_len` are valid for the lengths given.
                let got = unsafe {
                    libc::recvfrom(
                        fd,
                        buf.as_mut_ptr().cast(),
                        buf.len(),
                        0,
                        (&mut from as *mut libc::sockaddr_nl).cast(),
                        &mut from_len,
                    )
                };
                if got < 0 {
                    let error = io::Error::last_os_error();
                    if error.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    return Err(error);
                }
                // Only the kernel answers on this socket.
                if from.nl_pid != 0 {
                    continue;
                }
                match diag::answer(&buf[..got as usize], seq, peer, local) {
                    diag::Answer::Socket(owner) => return Ok(owner),
                    diag::Answer::NotFound => return Ok(None),
                    diag::Answer::Stale => continue,
                    diag::Answer::Refused(errno) => {
                        return Err(io::Error::from_raw_os_error(errno))
                    }
                    diag::Answer::Malformed => {
                        return Err(io::Error::new(io::ErrorKind::InvalidData, "sock_diag"))
                    }
                }
            }
            Err(io::Error::from_raw_os_error(libc::EAGAIN))
        }
    }

    /// The socket-table lookup, for a system without `sock_diag`. Each read of a table
    /// costs more the more sockets the computer has, so checks running at once share
    /// reads (see `table::Shared`).
    pub fn proc_table() -> Result<SameUser, Unchecked> {
        let tcp = table::Shared::new(|| std::fs::File::open("/proc/net/tcp"));
        let tcp6 = table::Shared::new(|| std::fs::File::open("/proc/net/tcp6"));
        Ok(Arc::new(move |peer, local| {
            let Some((peer, local)) = v4(peer, local) else {
                return Ok(false);
            };
            match table::owner_in(&tcp, &tcp6, peer, local) {
                Ok(owner) => Ok(owner == Some(me())),
                Err(error) if passing(&error) => Ok(false),
                Err(_) => Err(Unchecked),
            }
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, SocketAddrV4};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{mpsc, Mutex};
    use std::time::{Duration, Instant};

    const HEADER: &str = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";

    fn addr(port: u16) -> SocketAddrV4 {
        SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)
    }

    fn row(sl: u32, local: &str, rem: &str, state: &str, uid: u32) -> String {
        format!("{sl:4}: {local} {rem} {state} 00000000:00000000 00:00000000 00000000 {uid:5}        0 1234 1 0000000000000000 20 4 30 10 -1")
    }

    /// The owner of the socket at `peer` connected to `remote`, from `text` alone.
    fn owner(text: &str, peer: &str, remote: &str) -> Option<u32> {
        table::owners(text.as_bytes(), &[(peer, remote)]).unwrap()[0]
    }

    #[test]
    fn writes_addresses_as_the_kernel_does() {
        if cfg!(target_endian = "little") {
            assert_eq!(table::v4(addr(8080)), "0100007F:1F90");
            assert_eq!(
                table::v4_mapped(addr(8080)),
                "0000000000000000FFFF00000100007F:1F90"
            );
        } else {
            assert_eq!(table::v4(addr(8080)), "7F000001:1F90");
        }
    }

    #[test]
    fn finds_the_owner_of_the_connecting_end_not_the_listener_end() {
        let (peer, listener) = (table::v4(addr(40000)), table::v4(addr(5555)));
        let any = table::v4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0));
        let text = [
            HEADER.to_string(),
            // The listening socket and the accepted end belong to the app (1000)...
            row(0, &listener, &any, "0A", 1000),
            row(1, &listener, &peer, "01", 1000),
            // ...the connecting end to another account (1001).
            row(2, &peer, &listener, "01", 1001),
        ]
        .join("\n");
        assert_eq!(owner(&text, &peer, &listener), Some(1001));
        // Gone, or never there: no owner.
        let other = table::v4(addr(40001));
        assert_eq!(owner(&text, &other, &listener), None);
        // The header is never a row.
        assert_eq!(owner(HEADER, "local_address", "rem_address"), None);
    }

    #[test]
    fn only_the_established_row_counts() {
        let (peer, listener) = (table::v4(addr(40000)), table::v4(addr(5555)));
        // A leftover row for the same address pair, listed first, does not hide the
        // live connection.
        let text = [
            HEADER.to_string(),
            row(0, &peer, &listener, "06", 0),
            row(1, &peer, &listener, "01", 1000),
        ]
        .join("\n");
        assert_eq!(owner(&text, &peer, &listener), Some(1000));
        // Only a leftover row: nobody owns a live connection.
        let leftover = [HEADER.to_string(), row(0, &peer, &listener, "08", 1000)].join("\n");
        assert_eq!(owner(&leftover, &peer, &listener), None);
    }

    #[test]
    fn rows_that_disagree_or_cannot_be_read_are_not_trusted() {
        let (peer, listener) = (table::v4(addr(40000)), table::v4(addr(5555)));
        let disagree = [
            HEADER.to_string(),
            row(0, &peer, &listener, "01", 1000),
            row(1, &peer, &listener, "01", 1001),
        ]
        .join("\n");
        assert_eq!(owner(&disagree, &peer, &listener), None);
        // Once rows disagree, later rows that agree with one another do not restore trust.
        let disagree_then_agree = [
            HEADER.to_string(),
            row(0, &peer, &listener, "01", 1000),
            row(1, &peer, &listener, "01", 1001),
            row(2, &peer, &listener, "01", 1001),
        ]
        .join("\n");
        assert_eq!(owner(&disagree_then_agree, &peer, &listener), None);
        let unreadable_row = row(0, &peer, &listener, "01", 1000).replace(" 1000 ", " x ");
        let unreadable = [HEADER.to_string(), unreadable_row.clone()].join("\n");
        assert_eq!(owner(&unreadable, &peer, &listener), None);
        // A matching row whose owner cannot be read is never skipped: a readable row
        // before or after it does not decide the connection.
        let readable = row(1, &peer, &listener, "01", 1000);
        for rows in [
            [unreadable_row.as_str(), readable.as_str()],
            [readable.as_str(), unreadable_row.as_str()],
        ] {
            let text = [HEADER, rows[0], rows[1]].join("\n");
            assert_eq!(owner(&text, &peer, &listener), None, "{text}");
        }
        // Nor is a matching row cut short before its owner column.
        let cut_short = format!("   2: {peer} {listener} 01 00000000:00000000");
        let text = [HEADER, cut_short.as_str(), readable.as_str()].join("\n");
        assert_eq!(owner(&text, &peer, &listener), None);
    }

    #[test]
    fn reads_a_dual_stack_row() {
        let (peer, listener) = (table::v4_mapped(addr(40000)), table::v4_mapped(addr(5555)));
        let text = [HEADER.to_string(), row(0, &peer, &listener, "01", 1001)].join("\n");
        assert_eq!(owner(&text, &peer, &listener), Some(1001));
    }

    /// A table that hands its text over a few bytes at a time.
    struct Trickle<'a>(&'a [u8]);

    impl std::io::Read for Trickle<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let n = buf.len().min(self.0.len()).min(7);
            buf[..n].copy_from_slice(&self.0[..n]);
            self.0 = &self.0[n..];
            Ok(n)
        }
    }

    #[test]
    fn one_pass_answers_every_connection_asked_for() {
        let listener = table::v4(addr(5555));
        let any = table::v4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0));
        let peers: Vec<String> = (40000..40020).map(|port| table::v4(addr(port))).collect();
        let mut rows = vec![HEADER.to_string(), row(0, &listener, &any, "0A", 1000)];
        // Every other connection is listed, each with its own owner.
        for (i, peer) in peers.iter().enumerate().step_by(2) {
            rows.push(row(i as u32 + 1, peer, &listener, "01", 1000 + i as u32));
        }
        let text = rows.join("\n");
        let wanted: Vec<(&str, &str)> = peers
            .iter()
            .map(|peer| (peer.as_str(), listener.as_str()))
            .collect();
        // Rows split across reads and across a small buffer.
        let table = std::io::BufReader::with_capacity(5, Trickle(text.as_bytes()));
        let found = table::owners(table, &wanted).unwrap();
        let expected: Vec<Option<u32>> =
            (0..20).map(|i| (i % 2 == 0).then_some(1000 + i)).collect();
        assert_eq!(found, expected);
    }

    /// How long a test waits for something that must happen.
    const PATIENCE: Duration = Duration::from_secs(10);
    const LISTENER: u16 = 5555;

    /// Table reads the test lets end one at a time. Read n lists the connection from each
    /// port in 40000..40020 as owned by `uid(n, port)`, so an owner tells which read decided
    /// a lookup, and whether it was handed the row of its own connection.
    #[derive(Default)]
    struct Reads {
        begun: AtomicUsize,
        allowed: AtomicUsize,
        running: AtomicUsize,
        most: AtomicUsize,
        /// A read that lists every row and then fails.
        failing: usize,
    }

    impl Reads {
        fn open(self: &Arc<Self>) -> std::io::Result<OneRead> {
            let n = self.begun.fetch_add(1, Ordering::SeqCst) + 1;
            let at_once = self.running.fetch_add(1, Ordering::SeqCst) + 1;
            self.most.fetch_max(at_once, Ordering::SeqCst);
            let mut rows = vec![HEADER.to_string()];
            for port in 40000..40020 {
                let (peer, remote) = key(port);
                rows.push(row(u32::from(port), &peer, &remote, "01", uid(n, port)));
            }
            let read = OneRead {
                reads: self.clone(),
                text: std::io::Cursor::new(rows.join("\n").into_bytes()),
                fails: n == self.failing,
            };
            // A read the test never lets through fails, so a wrong implementation fails
            // the test instead of hanging it.
            let started = Instant::now();
            while self.allowed.load(Ordering::SeqCst) < n {
                if started.elapsed() > PATIENCE {
                    return Err(std::io::Error::other("read never let through"));
                }
                std::thread::yield_now();
            }
            Ok(read)
        }

        fn allow(&self, n: usize) {
            self.allowed.store(n, Ordering::SeqCst);
        }

        fn until_begun(&self, n: usize) {
            let started = Instant::now();
            while self.begun.load(Ordering::SeqCst) < n {
                assert!(started.elapsed() < PATIENCE, "read {n} never began");
                std::thread::yield_now();
            }
        }
    }

    /// The owner read `n` of `Reads` lists for the connection from `port`: different for
    /// every read and every connection.
    fn uid(n: usize, port: u16) -> u32 {
        n as u32 * 100_000 + u32::from(port)
    }

    /// One read under way; it ends when dropped.
    struct OneRead {
        reads: Arc<Reads>,
        text: std::io::Cursor<Vec<u8>>,
        fails: bool,
    }

    impl std::io::Read for OneRead {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            match std::io::Read::read(&mut self.text, buf)? {
                0 if self.fails => Err(std::io::Error::other("read failed")),
                n => Ok(n),
            }
        }
    }

    impl Drop for OneRead {
        fn drop(&mut self) {
            self.reads.running.fetch_sub(1, Ordering::SeqCst);
        }
    }

    /// Lets every read through when dropped, so no held read outlives a failed assertion.
    struct Release(Arc<Reads>);

    impl Drop for Release {
        fn drop(&mut self) {
            self.0.allow(usize::MAX);
        }
    }

    type Gated = table::Shared<Box<dyn Fn() -> std::io::Result<OneRead> + Send + Sync>>;

    fn gated(reads: &Arc<Reads>) -> Arc<Gated> {
        let reads = reads.clone();
        Arc::new(table::Shared::new(Box::new(move || reads.open())))
    }

    /// The connection from `port` to the listener, as the IPv4 table writes it.
    fn key(port: u16) -> (String, String) {
        (table::v4(addr(port)), table::v4(addr(LISTENER)))
    }

    fn ask(shared: &Gated, port: u16) -> table::Asked {
        let (peer, remote) = key(port);
        shared.ask(peer, remote)
    }

    /// Wait for the answer to `asked` on a thread of its own.
    fn answer(
        shared: &Arc<Gated>,
        asked: table::Asked,
    ) -> mpsc::Receiver<std::io::Result<Option<u32>>> {
        let (tx, rx) = mpsc::channel();
        let shared = shared.clone();
        std::thread::spawn(move || tx.send(shared.wait(asked)));
        rx
    }

    fn got(answer: mpsc::Receiver<std::io::Result<Option<u32>>>) -> Option<u32> {
        answer
            .recv_timeout(PATIENCE)
            .expect("no answer while it was due")
            .expect("table read")
    }

    #[test]
    fn a_lookup_is_answered_by_the_read_after_it_asked_even_while_a_later_read_runs() {
        let reads = Arc::new(Reads::default());
        let _release = Release(reads.clone());
        let shared = gated(&reads);
        // Read 1 is under way when W and X ask.
        let first = answer(&shared, ask(&shared, 40000));
        reads.until_begun(1);
        let w = ask(&shared, 40001);
        let x = ask(&shared, 40002);
        reads.allow(1);
        assert_eq!(got(first), Some(uid(1, 40000)));
        // X starts read 2, which looks for W's connection too. C asks while it runs.
        let x = answer(&shared, x);
        reads.until_begun(2);
        let c = ask(&shared, 40003);
        reads.allow(2);
        assert_eq!(
            got(x),
            Some(uid(2, 40002)),
            "a read that began before X asked"
        );
        // C, which arrived later, starts read 3. W was decided by read 2 and does not wait
        // for read 3, however long it runs.
        let c = answer(&shared, c);
        reads.until_begun(3);
        assert_eq!(got(answer(&shared, w)), Some(uid(2, 40001)));
        assert_eq!(reads.allowed.load(Ordering::SeqCst), 2, "read 3 had ended");
        reads.allow(3);
        assert_eq!(got(c), Some(uid(3, 40003)));
        assert_eq!(reads.most.load(Ordering::SeqCst), 1, "reads at once");
    }

    #[test]
    fn lookups_that_ask_during_a_read_all_share_the_next_one() {
        let reads = Arc::new(Reads::default());
        let _release = Release(reads.clone());
        let shared = gated(&reads);
        let first = answer(&shared, ask(&shared, 40000));
        reads.until_begun(1);
        // Fifteen more ask while read 1 is under way...
        let asked: Vec<_> = (40001..40016)
            .map(|port| (port, ask(&shared, port)))
            .collect();
        reads.allow(1);
        assert_eq!(got(first), Some(uid(1, 40000)));
        // ...and one read after it answers them all, each with its own connection's owner,
        // whichever of them starts it.
        let waiting: Vec<_> = asked
            .into_iter()
            .map(|(port, a)| (port, answer(&shared, a)))
            .collect();
        reads.until_begun(2);
        // Lookups that ask while read 2 runs are not looked up by it...
        let late: Vec<_> = (40016..40019)
            .map(|port| (port, ask(&shared, port)))
            .collect();
        reads.allow(2);
        for (port, lookup) in waiting {
            assert_eq!(got(lookup), Some(uid(2, port)), "port {port}");
        }
        // ...but by one more read, together.
        let late: Vec<_> = late
            .into_iter()
            .map(|(port, a)| (port, answer(&shared, a)))
            .collect();
        reads.until_begun(3);
        reads.allow(3);
        for (port, lookup) in late {
            assert_eq!(got(lookup), Some(uid(3, port)), "port {port}");
        }
        assert_eq!(
            reads.begun.load(Ordering::SeqCst),
            3,
            "reads for 19 lookups"
        );
        assert_eq!(reads.most.load(Ordering::SeqCst), 1, "reads at once");
    }

    #[test]
    fn a_failed_read_decides_nothing_and_its_lookups_wait_for_the_next() {
        let reads = Arc::new(Reads {
            failing: 2,
            ..Reads::default()
        });
        let _release = Release(reads.clone());
        let shared = gated(&reads);
        let first = answer(&shared, ask(&shared, 40000));
        reads.until_begun(1);
        let (one, two) = (ask(&shared, 40001), ask(&shared, 40002));
        reads.allow(1);
        assert_eq!(got(first), Some(uid(1, 40000)));
        let (one, two) = (answer(&shared, one), answer(&shared, two));
        // Read 2 lists both connections and then fails: the lookup that ran it gets the
        // error, the other one the next read.
        reads.until_begun(2);
        reads.allow(2);
        reads.until_begun(3);
        reads.allow(3);
        let answers: Vec<(u16, Option<Option<u32>>)> = [(40001, one), (40002, two)]
            .into_iter()
            .map(|(port, rx)| (port, rx.recv_timeout(PATIENCE).expect("no answer").ok()))
            .collect();
        let failed = answers
            .iter()
            .filter(|(_, answer)| answer.is_none())
            .count();
        assert_eq!(
            failed, 1,
            "only the lookup that ran read 2 fails: {answers:?}"
        );
        for (port, answer) in answers {
            if let Some(owner) = answer {
                assert_eq!(owner, Some(uid(3, port)), "port {port}");
            }
        }
        assert_eq!(reads.begun.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn a_later_lookup_never_uses_an_earlier_read() {
        let reads = Arc::new(Reads::default());
        reads.allow(usize::MAX);
        let shared = gated(&reads);
        let (peer, remote) = key(40000);
        assert_eq!(
            shared.owner(peer.clone(), remote.clone()).unwrap(),
            Some(uid(1, 40000))
        );
        // The same address pair again, as for a new connection from a reused port: only a
        // new read answers it.
        assert_eq!(shared.owner(peer, remote).unwrap(), Some(uid(2, 40000)));
    }

    #[test]
    fn a_shared_read_gives_each_connection_its_own_owner() {
        // The browser's connection (this account) and another account's connection are
        // looked up by the same read: each gets the owner of its own row, in either order
        // of asking, whichever of them runs the read.
        const ME: u32 = 1000;
        const OTHER: u32 = 1001;
        let (browser, other) = (key(40000), key(40001));
        let text = [
            HEADER.to_string(),
            row(0, &browser.0, &browser.1, "01", ME),
            row(1, &other.0, &other.1, "01", OTHER),
        ]
        .join("\n");
        let reads = AtomicUsize::new(0);
        let shared = table::Shared::new(|| {
            reads.fetch_add(1, Ordering::SeqCst);
            Ok(text.as_bytes())
        });
        // Both ask before either waits, so the first to wait reads for both.
        let both = |first: &(String, String), second: &(String, String), first_reads: bool| {
            let a = shared.ask(first.0.clone(), first.1.clone());
            let b = shared.ask(second.0.clone(), second.1.clone());
            let before = reads.load(Ordering::SeqCst);
            let owners = if first_reads {
                let a = shared.wait(a).unwrap();
                (a, shared.wait(b).unwrap())
            } else {
                let b = shared.wait(b).unwrap();
                (shared.wait(a).unwrap(), b)
            };
            assert_eq!(
                reads.load(Ordering::SeqCst),
                before + 1,
                "one read for both"
            );
            owners
        };
        for first_reads in [true, false] {
            assert_eq!(both(&browser, &other, first_reads), (Some(ME), Some(OTHER)));
            assert_eq!(both(&other, &browser, first_reads), (Some(OTHER), Some(ME)));
        }
    }

    #[test]
    fn a_read_that_panics_does_not_hold_up_the_lookups_it_was_reading_for() {
        let (mine, theirs) = (key(40000), key(40001));
        let text = [
            HEADER.to_string(),
            row(0, &mine.0, &mine.1, "01", 1000),
            row(1, &theirs.0, &theirs.1, "01", 1001),
        ]
        .join("\n");
        let panicked = AtomicBool::new(false);
        let shared = Arc::new(table::Shared::new(move || {
            if !panicked.swap(true, Ordering::SeqCst) {
                panic!("the first table read panics");
            }
            Ok(std::io::Cursor::new(text.clone().into_bytes()))
        }));
        let a = shared.ask(mine.0.clone(), mine.1.clone());
        let b = shared.ask(theirs.0.clone(), theirs.1.clone());
        // A runs the read for both, and it panics.
        let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| shared.wait(a)));
        assert!(ran.is_err());
        // B is not left waiting for that read: it runs the next one. Waited for on a thread
        // of its own, so a lookup left waiting fails the test instead of hanging it.
        let (tx, rx) = mpsc::channel();
        let waiting = shared.clone();
        std::thread::spawn(move || tx.send(waiting.wait(b).ok()));
        let answer = rx
            .recv_timeout(PATIENCE)
            .expect("left waiting after a panic");
        assert_eq!(answer, Some(Some(1001)));
        // And later lookups read as usual.
        assert_eq!(shared.owner(mine.0, mine.1).unwrap(), Some(1000));
    }

    #[test]
    fn a_failed_table_read_is_not_kept() {
        let (peer, remote) = key(40000);
        let text = [HEADER.to_string(), row(0, &peer, &remote, "01", 1000)].join("\n");
        let failed = AtomicBool::new(false);
        let shared = table::Shared::new(|| {
            if failed.swap(true, Ordering::SeqCst) {
                Ok(text.as_bytes())
            } else {
                Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
            }
        });
        assert!(shared.owner(peer.clone(), remote.clone()).is_err());
        assert_eq!(shared.owner(peer, remote).unwrap(), Some(1000));
    }

    #[test]
    fn looks_in_the_ipv6_table_only_for_a_connection_the_ipv4_table_lacks() {
        let (peer, listener) = (addr(40000), addr(5555));
        let tcp_text = [
            HEADER.to_string(),
            row(0, &table::v4(peer), &table::v4(listener), "01", 1001),
        ]
        .join("\n");
        let tcp6_text = [
            HEADER.to_string(),
            row(
                0,
                &table::v4_mapped(addr(40001)),
                &table::v4_mapped(listener),
                "01",
                1002,
            ),
        ]
        .join("\n");
        let tcp6_reads = AtomicUsize::new(0);
        let tcp = table::Shared::new(|| Ok(tcp_text.as_bytes()));
        let tcp6 = table::Shared::new(|| {
            tcp6_reads.fetch_add(1, Ordering::SeqCst);
            Ok(tcp6_text.as_bytes())
        });
        assert_eq!(
            table::owner_in(&tcp, &tcp6, peer, listener).unwrap(),
            Some(1001)
        );
        assert_eq!(tcp6_reads.load(Ordering::SeqCst), 0);
        // A dual-stack socket.
        let dual = table::owner_in(&tcp, &tcp6, addr(40001), listener).unwrap();
        assert_eq!(dual, Some(1002));
        // In neither table: gone, not this account's.
        assert_eq!(
            table::owner_in(&tcp, &tcp6, addr(40002), listener).unwrap(),
            None
        );
    }

    #[test]
    fn a_missing_ipv6_table_means_no_such_socket_but_other_failures_do_not() {
        let tcp = table::Shared::new(|| Ok(HEADER.as_bytes()));
        let missing = table::Shared::new(|| Err::<&[u8], _>(std::io::ErrorKind::NotFound.into()));
        assert_eq!(
            table::owner_in(&tcp, &missing, addr(40000), addr(5555)).unwrap(),
            None
        );
        let denied =
            table::Shared::new(|| Err::<&[u8], _>(std::io::ErrorKind::PermissionDenied.into()));
        assert!(table::owner_in(&tcp, &denied, addr(40000), addr(5555)).is_err());
    }

    /// A `sock_diag` answer about `peer` connected to `local`, as the kernel writes it.
    fn diag_answer(
        seq: u32,
        family: u8,
        state: u8,
        peer: SocketAddrV4,
        local: SocketAddrV4,
        uid: u32,
    ) -> Vec<u8> {
        let mut msg = vec![0u8; 16 + 72];
        let len = msg.len() as u32;
        msg[0..4].copy_from_slice(&len.to_ne_bytes());
        msg[4..6].copy_from_slice(&20u16.to_ne_bytes());
        msg[8..12].copy_from_slice(&seq.to_ne_bytes());
        msg[16] = family;
        msg[17] = state;
        msg[20..22].copy_from_slice(&peer.port().to_be_bytes());
        msg[22..24].copy_from_slice(&local.port().to_be_bytes());
        if family == 2 {
            msg[24..28].copy_from_slice(&peer.ip().octets());
            msg[40..44].copy_from_slice(&local.ip().octets());
        } else {
            msg[24..40].copy_from_slice(&peer.ip().to_ipv6_mapped().octets());
            msg[40..56].copy_from_slice(&local.ip().to_ipv6_mapped().octets());
        }
        msg[80..84].copy_from_slice(&uid.to_ne_bytes());
        msg
    }

    fn diag_error(seq: u32, errno: i32) -> Vec<u8> {
        let mut msg = vec![0u8; 16 + 20];
        let len = msg.len() as u32;
        msg[0..4].copy_from_slice(&len.to_ne_bytes());
        msg[4..6].copy_from_slice(&2u16.to_ne_bytes());
        msg[8..12].copy_from_slice(&seq.to_ne_bytes());
        msg[16..20].copy_from_slice(&(-errno).to_ne_bytes());
        msg
    }

    #[test]
    fn asks_the_kernel_about_the_connecting_end() {
        let request = diag::request(7, addr(40000), addr(5555));
        assert_eq!(request.len(), diag::REQUEST_LEN);
        assert_eq!(u32::from_ne_bytes(request[0..4].try_into().unwrap()), 72);
        // SOCK_DIAG_BY_FAMILY, a plain request (not a dump), sequence 7.
        assert_eq!(u16::from_ne_bytes([request[4], request[5]]), 20);
        assert_eq!(u16::from_ne_bytes([request[6], request[7]]), 1);
        assert_eq!(u32::from_ne_bytes(request[8..12].try_into().unwrap()), 7);
        // IPv4 TCP; the source is the connecting end, in network byte order.
        assert_eq!((request[16], request[17]), (2, 6));
        assert_eq!(request[24..26], 40000u16.to_be_bytes());
        assert_eq!(request[26..28], 5555u16.to_be_bytes());
        assert_eq!(request[28..32], [127, 0, 0, 1]);
        assert_eq!(request[44..48], [127, 0, 0, 1]);
        assert_eq!(request[64..72], [0xFF; 8]);
    }

    #[test]
    fn trusts_only_an_answer_about_exactly_that_connection() {
        let (peer, local) = (addr(40000), addr(5555));
        let answer = |msg: &[u8]| diag::answer(msg, 7, peer, local);
        assert_eq!(
            answer(&diag_answer(7, 2, 1, peer, local, 1000)),
            diag::Answer::Socket(Some(1000))
        );
        // A dual-stack socket answers with IPv4-mapped addresses.
        assert_eq!(
            answer(&diag_answer(7, 10, 1, peer, local, 1000)),
            diag::Answer::Socket(Some(1000))
        );
        // Another socket: the listener's own end, another port, or not established.
        assert_eq!(
            answer(&diag_answer(7, 2, 1, local, peer, 1000)),
            diag::Answer::Socket(None)
        );
        assert_eq!(
            answer(&diag_answer(7, 2, 1, addr(40001), local, 1000)),
            diag::Answer::Socket(None)
        );
        assert_eq!(
            answer(&diag_answer(7, 2, 10, peer, local, 1000)),
            diag::Answer::Socket(None)
        );
        assert_eq!(
            answer(&diag_answer(7, 2, 6, peer, local, 0)),
            diag::Answer::Socket(None)
        );
        // No such socket, a refusal, an earlier answer, and broken messages.
        assert_eq!(answer(&diag_error(7, 2)), diag::Answer::NotFound);
        assert_eq!(answer(&diag_error(7, 13)), diag::Answer::Refused(13));
        assert_eq!(
            answer(&diag_answer(6, 2, 1, peer, local, 1000)),
            diag::Answer::Stale
        );
        let whole = diag_answer(7, 2, 1, peer, local, 1000);
        assert_eq!(answer(&whole[..40]), diag::Answer::Malformed);
        let mut short = whole.clone();
        short[0..4].copy_from_slice(&40u32.to_ne_bytes());
        assert_eq!(answer(&short), diag::Answer::Malformed);
        assert_eq!(answer(&[]), diag::Answer::Malformed);
    }

    #[test]
    fn the_probe_asks_about_its_own_connection() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let record = seen.clone();
        let check: SameUser = Arc::new(move |peer, local| {
            record.lock().unwrap().push((peer, local));
            Ok(true)
        });
        assert_eq!(probe(&check), Ok(()));
        let seen = seen.lock().unwrap();
        let (peer, local) = seen[0];
        assert!(peer.ip().is_loopback() && local.ip().is_loopback());
        assert_ne!(peer.port(), local.port());
    }

    #[test]
    fn the_probe_fails_closed() {
        let unreadable: SameUser = Arc::new(|_, _| Err(Unchecked));
        assert_eq!(probe(&unreadable), Err(Unchecked));
        // A table that never lists the app's own connection would turn the browser away.
        let never_found: SameUser = Arc::new(|_, _| Ok(false));
        assert_eq!(probe(&never_found), Err(Unchecked));
    }

    #[test]
    fn the_first_lookup_that_works_here_is_chosen() {
        let unavailable: Lookup = Arc::new(|| Err(Unchecked));
        let blind = fixed(Arc::new(|_, _| Ok(false)));
        let works = fixed(Arc::new(|_, _| Ok(true)));
        let check = choose(&[unavailable.clone(), blind.clone(), works]).unwrap();
        assert_eq!(probe(&check), Ok(()));
        assert!(choose(&[unavailable, blind]).is_err());
        assert!(choose(&[]).is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_kernel_knows_this_account_owns_its_own_connection() {
        // Each lookup works here, and the preferred one is the exact-socket lookup.
        let lookups = for_this_platform();
        assert_eq!(lookups.len(), 2);
        for prepare in &lookups {
            let check = prepare().expect("lookup available");
            assert_eq!(probe(&check), Ok(()));
            let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let local = listener.local_addr().unwrap();
            let client = TcpStream::connect(local).unwrap();
            let (_accepted, peer) = listener.accept().unwrap();
            assert_eq!(check(peer, local), Ok(true));
            // A dual-stack client is found too.
            let mapped = SocketAddr::from((Ipv4Addr::LOCALHOST.to_ipv6_mapped(), local.port()));
            let dual = TcpStream::connect(mapped).unwrap();
            assert!(dual.local_addr().unwrap().ip().is_ipv6());
            let (_accepted6, peer6) = listener.accept().unwrap();
            assert_eq!(check(peer6, local), Ok(true));
            drop((client, dual));
            // A connection that is not there is not this account's.
            assert_eq!(check(SocketAddr::V4(addr(1)), local), Ok(false));
        }
    }
}
