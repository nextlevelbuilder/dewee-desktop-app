//! Lease generations: a per-resource fencing counter over the installation's generation.

use dewee_device_protocol::ResourceRef;
use std::collections::HashMap;

/// PROPOSAL: the current lease generation of each resource. Fencing a resource advances
/// its generation, which makes every grant and command issued under an earlier one stale.
/// A generation is compared for equality: an older one and a newer one are both refused.
///
/// The Gateway keeps one lease per installation and issues grants and commands at its
/// generation. The table adopts that generation ([`LeaseTable::adopt`]) as a floor under
/// every resource, and it only ever goes up, so a local fence is never undone by it.
#[derive(Debug, Default)]
pub struct LeaseTable {
    generations: HashMap<ResourceRef, u64>,
    /// The installation's generation the Gateway last reported.
    installation: u64,
}

/// The Gateway reported an installation generation below the one already adopted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GenerationWentBack {
    /// The generation already adopted.
    pub current: u64,
    /// The lower one reported.
    pub reported: u64,
}

impl LeaseTable {
    /// An empty table; every resource starts at generation 0.
    pub fn new() -> Self {
        Self::default()
    }

    /// The current generation of `resource`: its own, or the installation's when that is
    /// higher.
    pub fn current(&self, resource: &ResourceRef) -> u64 {
        self.generations
            .get(resource)
            .copied()
            .unwrap_or(0)
            .max(self.installation)
    }

    /// Advances the generation of `resource` and returns the new one. Saturates at
    /// `u64::MAX`, after which the resource stays fenced: no grant can match a generation
    /// that is never issued again.
    pub fn fence(&mut self, resource: &ResourceRef) -> u64 {
        let floor = self.installation;
        let g = self.generations.entry(resource.clone()).or_insert(0);
        *g = (*g).max(floor).saturating_add(1);
        *g
    }

    /// The installation's generation as last adopted.
    pub fn installation(&self) -> u64 {
        self.installation
    }

    /// Adopts the installation's generation the Gateway reported. A generation below the
    /// adopted one is refused and changes nothing; the same one changes nothing.
    pub fn adopt(&mut self, generation: u64) -> Result<(), GenerationWentBack> {
        if generation < self.installation {
            return Err(GenerationWentBack {
                current: self.installation,
                reported: generation,
            });
        }
        self.installation = generation;
        Ok(())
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

    #[test]
    fn the_installation_generation_is_a_floor_that_only_rises() {
        let mut leases = LeaseTable::new();
        let a = ResourceRef::new("r:a").unwrap();
        let b = ResourceRef::new("r:b").unwrap();
        assert_eq!(leases.fence(&a), 1);
        assert_eq!(leases.adopt(4), Ok(()));
        assert_eq!(leases.current(&a), 4);
        assert_eq!(leases.current(&b), 4);
        // A fence after adopting starts from the floor.
        assert_eq!(leases.fence(&b), 5);
        assert_eq!(
            leases.adopt(3),
            Err(GenerationWentBack {
                current: 4,
                reported: 3
            })
        );
        assert_eq!(leases.installation(), 4);
        assert_eq!(leases.current(&a), 4);
        // The same generation again changes nothing, and a resource fenced above the
        // installation stays there.
        assert_eq!(leases.adopt(4), Ok(()));
        assert_eq!(leases.current(&b), 5);
    }
}
