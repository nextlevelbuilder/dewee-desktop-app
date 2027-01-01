//! How the relay's thread waits. It has two things to wait for, the Gateway's next message
//! and the broker's next answer, and a timed read of the socket can only see the first:
//! the answer would leave when the read timed out, which Windows does tens of milliseconds
//! late for a timeout of a few, and later still with the processors busy. So the thread
//! waits on the socket and on a waker the broker rings, and reads without blocking.

use mio::{Events, Interest, Poll, Registry, Token, Waker};
use std::io;
use std::net::TcpStream;
use std::sync::Arc;
use std::time::Duration;

const WAKE: Token = Token(0);
const SOCKET: Token = Token(1);

/// What the relay's thread waits on.
pub struct Waiter {
    poll: Poll,
    events: Events,
    /// Run once at the end of the next wait: a test holds the thread up there, as a busy
    /// computer does.
    #[cfg(test)]
    pub hold: Option<Box<dyn FnOnce() + Send>>,
}

impl Waiter {
    /// A waiter, and the waker that ends its wait from any thread. A wake that comes
    /// while nothing waits ends the next wait at once.
    pub fn new() -> io::Result<(Self, Arc<Waker>)> {
        let poll = Poll::new()?;
        let waker = Arc::new(Waker::new(poll.registry(), WAKE)?);
        let events = Events::with_capacity(8);
        let waiter = Self {
            poll,
            events,
            #[cfg(test)]
            hold: None,
        };
        Ok((waiter, waker))
    }

    /// Watches `socket` until what is returned is dropped. `None` when the system will
    /// not: the relay then reads the socket with a timeout.
    pub fn watch(&self, socket: &TcpStream) -> Option<Watched> {
        // Another handle on the same socket, for the poll alone.
        let mut source = mio::net::TcpStream::from_std(socket.try_clone().ok()?);
        let registry = self.poll.registry().try_clone().ok()?;
        registry
            .register(&mut source, SOCKET, Interest::READABLE)
            .ok()?;
        Some(Watched { source, registry })
    }

    /// Waits until the socket has something to read, the waker rings or `up_to` passes.
    pub fn wait(&mut self, up_to: Duration) {
        if let Err(e) = self.poll.poll(&mut self.events, Some(up_to)) {
            // Never a busy loop, whatever the system says.
            if e.kind() != io::ErrorKind::Interrupted {
                std::thread::sleep(up_to);
            }
        }
        #[cfg(test)]
        if let Some(hold) = self.hold.take() {
            hold();
        }
    }
}

/// A socket the [`Waiter`] watches.
pub struct Watched {
    source: mio::net::TcpStream,
    registry: Registry,
}

impl Watched {
    /// Runs `read`, which must not block and reads from the watched socket until it would:
    /// `WouldBlock` is what arms the next wake for the socket.
    pub fn read<T>(&self, read: impl FnOnce() -> io::Result<T>) -> io::Result<T> {
        self.source.try_io(read)
    }
}

impl Drop for Watched {
    fn drop(&mut self) {
        // The socket goes away with its last handle; this only forgets it sooner.
        let _ = self.registry.deregister(&mut self.source);
    }
}
