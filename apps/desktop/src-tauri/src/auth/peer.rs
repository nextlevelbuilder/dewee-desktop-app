//! Which OS account owns a connection to the sign-in listener.
//!
//! On Linux, other accounts on the same computer can connect to `127.0.0.1` too, so the
//! listener answers only connections owned by the app's own account, as recorded in the
//! kernel's socket table. On Windows and macOS every connection passes: there the
//! sign-in address does not reach other accounts.

use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::Arc;

/// The owner of a connection could not be looked up, so none can be trusted.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Unchecked;

/// Whether the connection from `peer` to the listener at `local` is owned by this app's
/// OS account. `Ok(false)` for another account, or for a connection that is gone.
pub type SameUser = Arc<dyn Fn(SocketAddr, SocketAddr) -> Result<bool, Unchecked> + Send + Sync>;

/// The check for this platform.
pub fn for_this_platform() -> SameUser {
    #[cfg(target_os = "linux")]
    {
        Arc::new(linux::same_user)
    }
    #[cfg(not(target_os = "linux"))]
    {
        Arc::new(|_, _| Ok(true))
    }
}

/// Prove that `check` works before the browser opens: a connection this process makes
/// to itself must be found and owned by this account. Without that, the browser's own
/// callback would be turned away too, so the sign-in must not start.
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

/// The kernel's TCP socket tables (`/proc/net/tcp` and `tcp6`), as text.
#[cfg(any(target_os = "linux", test))]
mod table {
    use std::net::SocketAddrV4;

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

    /// The uid that owns the socket at `peer` connected to `remote`. Each loopback
    /// connection has two rows, one per end; this is the row of the connecting end, so
    /// the listener's own end never answers for it.
    pub fn owner(table: &str, peer: &str, remote: &str) -> Option<u32> {
        table.lines().skip(1).find_map(|row| {
            let fields: Vec<&str> = row.split_whitespace().collect();
            let (local, rem, uid) = (fields.get(1)?, fields.get(2)?, fields.get(7)?);
            if local.eq_ignore_ascii_case(peer) && rem.eq_ignore_ascii_case(remote) {
                uid.parse().ok()
            } else {
                None
            }
        })
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::{table, Unchecked};
    use std::net::SocketAddr;

    pub fn same_user(peer: SocketAddr, local: SocketAddr) -> Result<bool, Unchecked> {
        let (SocketAddr::V4(peer), SocketAddr::V4(local)) = (peer, local) else {
            return Ok(false);
        };
        let tcp = std::fs::read_to_string("/proc/net/tcp").map_err(|_| Unchecked)?;
        let owner = table::owner(&tcp, &table::v4(peer), &table::v4(local)).or_else(|| {
            // A dual-stack socket is listed with the IPv6 sockets. Without IPv6 the
            // table is absent, and only the IPv4 one counts.
            let tcp6 = std::fs::read_to_string("/proc/net/tcp6").ok()?;
            table::owner(&tcp6, &table::v4_mapped(peer), &table::v4_mapped(local))
        });
        // SAFETY: `geteuid` takes no arguments, has no preconditions and cannot fail.
        let me = unsafe { libc::geteuid() };
        Ok(owner == Some(me))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, SocketAddrV4};
    use std::sync::Mutex;

    const HEADER: &str = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";

    fn addr(port: u16) -> SocketAddrV4 {
        SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)
    }

    fn row(sl: u32, local: &str, rem: &str, uid: u32) -> String {
        format!("{sl:4}: {local} {rem} 01 00000000:00000000 00:00000000 00000000 {uid:5}        0 1234 1 0000000000000000 20 4 30 10 -1")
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
            row(0, &listener, &any, 1000),
            row(1, &listener, &peer, 1000),
            // ...the connecting end to another account (1001).
            row(2, &peer, &listener, 1001),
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
    fn reads_a_dual_stack_row() {
        let (peer, listener) = (table::v4_mapped(addr(40000)), table::v4_mapped(addr(5555)));
        let text = [HEADER.to_string(), row(0, &peer, &listener, 1001)].join("\n");
        assert_eq!(table::owner(&text, &peer, &listener), Some(1001));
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

    #[cfg(target_os = "linux")]
    #[test]
    fn the_kernel_table_knows_this_account_owns_its_own_connection() {
        let check = for_this_platform();
        assert_eq!(probe(&check), Ok(()));
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let local = listener.local_addr().unwrap();
        let client = TcpStream::connect(local).unwrap();
        let (_accepted, peer) = listener.accept().unwrap();
        assert_eq!(check(peer, local), Ok(true));
        drop(client);
        // A connection that is not in the table is not this account's.
        assert_eq!(check(SocketAddr::V4(addr(1)), local), Ok(false));
    }
}
