//! Lease generations: a per-resource fencing counter.

use dewee_device_protocol::ResourceRef;
use std::collections::HashMap;

/// PROPOSAL: the current lease generation of each resource. Fencing a resource advances
/// its generation, which makes every grant and command issued under an earlier one stale.
/// A generation is compared for equality: an older one and a newer one are both refused.
#[derive(Debug, Default)]
pub struct LeaseTable {
    generations: HashMap<ResourceRef, u64>,
}

impl LeaseTable {
    /// An empty table; every resource starts at generation 0.
    pub fn new() -> Self {
        Self::default()
    }

    /// The current generation of `resource`.
    pub fn current(&self, resource: &ResourceRef) -> u64 {
        self.generations.get(resource).copied().unwrap_or(0)
    }

    /// Advances the generation of `resource` and returns the new one. Saturates at
    /// `u64::MAX`, after which the resource stays fenced: no grant can match a generation
    /// that is never issued again.
    pub fn fence(&mut self, resource: &ResourceRef) -> u64 {
        let g = self.generations.entry(resource.clone()).or_insert(0);
        *g = g.saturating_add(1);
        *g
    }

    /// Raises the generation of `resource` to at least `generation`, one saved before a
    /// restart.
    pub(crate) fn restore(&mut self, resource: ResourceRef, generation: u64) {
        let g = self.generations.entry(resource).or_insert(0);
        *g = (*g).max(generation);
    }

    /// Every resource fenced at least once, with its generation.
    pub(crate) fn fenced(&self) -> impl Iterator<Item = (&ResourceRef, u64)> {
        self.generations.iter().map(|(r, g)| (r, *g))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fencing_advances_one_resource_only() {
        let mut leases = LeaseTable::new();
        let a = ResourceRef::new("r:a").unwrap();
        let b = ResourceRef::new("r:b").unwrap();
        assert_eq!(leases.current(&a), 0);
        assert_eq!(leases.fence(&a), 1);
        assert_eq!(leases.fence(&a), 2);
        assert_eq!(leases.current(&a), 2);
        assert_eq!(leases.current(&b), 0);
    }
}
