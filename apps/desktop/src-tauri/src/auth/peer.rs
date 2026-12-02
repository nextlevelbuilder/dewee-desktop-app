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
    use std::io;
    use std::net::SocketAddrV4;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};

    /// The state column of an established connection.
    const ESTABLISHED: &str = "01";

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

    /// The uid that owns the established socket at `peer` connected to `remote`. Each
    /// loopback connection has two rows, one per end; this is the row of the connecting
    /// end, so the listener's own end never answers for it. Rows in any other state are
    /// not the live connection. `None` when no row matches, or when matching rows
    /// disagree or cannot be read: nothing is trusted then.
    pub fn owner(table: &str, peer: &str, remote: &str) -> Option<u32> {
        let mut owner = None;
        for row in table.lines().skip(1) {
            let fields: Vec<&str> = row.split_whitespace().collect();
            let (Some(local), Some(rem), Some(state), Some(uid)) =
                (fields.get(1), fields.get(2), fields.get(3), fields.get(7))
            else {
                continue;
            };
            if !(local.eq_ignore_ascii_case(peer)
                && rem.eq_ignore_ascii_case(remote)
                && *state == ESTABLISHED)
            {
                continue;
            }
            let uid: u32 = uid.parse().ok()?;
            if owner.is_some_and(|seen| seen != uid) {
                return None;
            }
            owner = Some(uid);
        }
        owner
    }

    /// One table file, read by one lookup at a time, each read shared by every lookup that
    /// asked before it started. Generating the text costs the kernel time in proportion to
    /// the sockets on the computer; when every check read it on its own, a crowd of checks
    /// running at once slowed one another down past the check's time limit. Here a lookup
    /// waits for the read under way and the one after it, not for one read per check.
    pub struct Shared<R> {
        read: R,
        /// Reads started so far; the number of a read is this count once it has started.
        started: AtomicU64,
        /// The latest read that succeeded, and its number. Kept until a newer read
        /// replaces it or the sign-in ends.
        latest: Mutex<Option<(u64, Arc<str>)>>,
    }

    impl<R: Fn() -> io::Result<String>> Shared<R> {
        pub fn new(read: R) -> Self {
            Self {
                read,
                started: AtomicU64::new(0),
                latest: Mutex::new(None),
            }
        }

        /// The table as written by a read that started after this call did, so it lists
        /// every connection already accepted when the call was made. Reads only start while
        /// the lock is held, so a read numbered above the count seen on entry began after
        /// the entry.
        pub fn fresh(&self) -> io::Result<Arc<str>> {
            let asked = self.started.load(Ordering::SeqCst);
            let mut latest = self
                .latest
                .lock()
                .map_err(|_| io::Error::other("socket table lock poisoned"))?;
            if let Some((number, text)) = latest.as_ref() {
                if *number > asked {
                    return Ok(text.clone());
                }
            }
            let number = self.started.fetch_add(1, Ordering::SeqCst) + 1;
            let text: Arc<str> = (self.read)()?.into();
            *latest = Some((number, text.clone()));
            Ok(text)
        }
    }

    /// The uid that owns the established socket at `peer` connected to `local`, from
    /// `tcp`, or from `tcp6` for a dual-stack socket. `None` when neither lists it.
    pub fn owner_in<T, U>(
        tcp: &Shared<T>,
        tcp6: &Shared<U>,
        peer: SocketAddrV4,
        local: SocketAddrV4,
    ) -> io::Result<Option<u32>>
    where
        T: Fn() -> io::Result<String>,
        U: Fn() -> io::Result<String>,
    {
        if let Some(owner) = owner(&tcp.fresh()?, &v4(peer), &v4(local)) {
            return Ok(Some(owner));
        }
        // A dual-stack socket is listed with the IPv6 sockets. Only a kernel without IPv6
        // has no such table, and then no such socket either.
        match tcp6.fresh() {
            Ok(text) => Ok(owner(&text, &v4_mapped(peer), &v4_mapped(local))),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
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
        let tcp = table::Shared::new(|| std::fs::read_to_string("/proc/net/tcp"));
        let tcp6 = table::Shared::new(|| std::fs::read_to_string("/proc/net/tcp6"));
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
    use std::sync::Mutex;
    use std::time::Duration;

    const HEADER: &str = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";

    fn addr(port: u16) -> SocketAddrV4 {
        SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)
    }

    fn row(sl: u32, local: &str, rem: &str, state: &str, uid: u32) -> String {
        format!("{sl:4}: {local} {rem} {state} 00000000:00000000 00:00000000 00000000 {uid:5}        0 1234 1 0000000000000000 20 4 30 10 -1")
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
        assert_eq!(table::owner(&text, &peer, &listener), Some(1001));
        // Gone, or never there: no owner.
        let other = table::v4(addr(40001));
        assert_eq!(table::owner(&text, &other, &listener), None);
        // The header is never a row.
        assert_eq!(table::owner(HEADER, "local_address", "rem_address"), None);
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
        assert_eq!(table::owner(&text, &peer, &listener), Some(1000));
        // Only a leftover row: nobody owns a live connection.
        let leftover = [HEADER.to_string(), row(0, &peer, &listener, "08", 1000)].join("\n");
        assert_eq!(table::owner(&leftover, &peer, &listener), None);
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
        assert_eq!(table::owner(&disagree, &peer, &listener), None);
        let unreadable = [
            HEADER.to_string(),
            row(0, &peer, &listener, "01", 1000).replace(" 1000 ", " x "),
        ]
        .join("\n");
        assert_eq!(table::owner(&unreadable, &peer, &listener), None);
    }

    #[test]
    fn reads_a_dual_stack_row() {
        let (peer, listener) = (table::v4_mapped(addr(40000)), table::v4_mapped(addr(5555)));
        let text = [HEADER.to_string(), row(0, &peer, &listener, "01", 1001)].join("\n");
        assert_eq!(table::owner(&text, &peer, &listener), Some(1001));
    }

    /// A table read that answers `read <n>` for its n-th read, and blocks while `held`.
    fn counted_read(
        held: &Arc<AtomicBool>,
    ) -> (
        Arc<AtomicUsize>,
        impl Fn() -> std::io::Result<String> + Send + Sync + 'static,
    ) {
        let reads = Arc::new(AtomicUsize::new(0));
        let (count, hold) = (reads.clone(), held.clone());
        let read = move || {
            let n = count.fetch_add(1, Ordering::SeqCst) + 1;
            while hold.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(1));
            }
            Ok(format!("read {n}"))
        };
        (reads, read)
    }

    /// Opens `held` when dropped, so no blocked read outlives a failed assertion.
    struct Release(Arc<AtomicBool>);

    impl Drop for Release {
        fn drop(&mut self) {
            self.0.store(false, Ordering::SeqCst);
        }
    }

    #[test]
    fn checks_at_once_share_table_reads_that_started_after_they_asked() {
        let held = Arc::new(AtomicBool::new(true));
        let _release = Release(held.clone());
        let (reads, read) = counted_read(&held);
        let shared = Arc::new(table::Shared::new(read));
        // One check's read is under way...
        let first = {
            let shared = shared.clone();
            std::thread::spawn(move || shared.fresh().unwrap())
        };
        while reads.load(Ordering::SeqCst) == 0 {
            std::thread::yield_now();
        }
        // ...when fifteen more ask.
        let later: Vec<_> = (0..15)
            .map(|_| {
                let shared = shared.clone();
                std::thread::spawn(move || shared.fresh().unwrap())
            })
            .collect();
        std::thread::sleep(Duration::from_millis(200));
        held.store(false, Ordering::SeqCst);
        assert_eq!(&*first.join().unwrap(), "read 1");
        for check in later {
            // The read under way began before they asked, so none of them uses it.
            assert_ne!(&*check.join().unwrap(), "read 1");
        }
        // One read after it serves them all, not one read each.
        let total = reads.load(Ordering::SeqCst);
        assert!(total <= 3, "{total} reads for 16 checks");
    }

    #[test]
    fn a_later_check_never_uses_an_earlier_read() {
        let held = Arc::new(AtomicBool::new(false));
        let (reads, read) = counted_read(&held);
        let shared = table::Shared::new(read);
        assert_eq!(&*shared.fresh().unwrap(), "read 1");
        // A connection accepted since then is only in a new read.
        assert_eq!(&*shared.fresh().unwrap(), "read 2");
        assert_eq!(reads.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn a_failed_table_read_is_not_kept() {
        let failed = AtomicBool::new(false);
        let shared = table::Shared::new(|| {
            if failed.swap(true, Ordering::SeqCst) {
                Ok("read".to_string())
            } else {
                Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
            }
        });
        assert!(shared.fresh().is_err());
        assert_eq!(&*shared.fresh().unwrap(), "read");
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
        let tcp = table::Shared::new(|| Ok(tcp_text.clone()));
        let tcp6 = table::Shared::new(|| {
            tcp6_reads.fetch_add(1, Ordering::SeqCst);
            Ok(tcp6_text.clone())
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
        let tcp = table::Shared::new(|| Ok(HEADER.to_string()));
        let missing = table::Shared::new(|| Err(std::io::ErrorKind::NotFound.into()));
        assert_eq!(
            table::owner_in(&tcp, &missing, addr(40000), addr(5555)).unwrap(),
            None
        );
        let denied = table::Shared::new(|| Err(std::io::ErrorKind::PermissionDenied.into()));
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
