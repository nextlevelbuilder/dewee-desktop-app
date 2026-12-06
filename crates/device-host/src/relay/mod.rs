//! The Gateway relay: the `/ws` socket opened with the relay key, the attach signed with
//! the install key, heartbeats, and commands and grant requests passed to the broker.
//!
//! The relay is not part of this crate yet. Until it is, the broker reports its relay as
//! `offline`, receives no commands and no grant requests, and so runs nothing.
