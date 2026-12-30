//! The spare key codes characters the layout lacks are typed on.
//!
//! An app reads a key press with the key map as it is when the app gets round to the press,
//! not as it was when the key went down. So a spare key code keeps its character until the
//! app is known to have read its presses: a mapping is made once, reused while the
//! character is, and changed only after the windows typed into have answered a
//! `_NET_WM_PING`, which they do in order, after the presses sent before it. Mappings are
//! taken off when the backend is dropped. A broker that was killed leaves them on the key
//! map, so they are also recorded on the root window, and the next one takes them over.
//!
//! This also keeps changes to the key map few. Window managers grab their bindings again on
//! every change, and one busy doing that for each typed character answers its grab on a
//! mouse button late, which keeps a released button held.

use std::collections::{BTreeMap, BTreeSet};

/// What each spare key code holds, and which may not change yet.
#[derive(Debug, Default)]
pub(super) struct Table {
    /// The keysym this backend mapped on each key code.
    ours: BTreeMap<u8, u32>,
    /// Codes pressed since the windows typed into last answered.
    unread: BTreeSet<u8>,
}

/// Where a keysym can be typed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Slot {
    /// This code already holds it.
    Mapped(u8),
    /// This code can be given to it.
    Free(u8),
    /// Every spare code holds a character the app may not have read yet.
    Full,
    /// The layout leaves no key code unused.
    None,
}

impl Table {
    /// Forgets codes that no longer hold what was mapped on them, as after a new layout.
    pub(super) fn prune(&mut self, holds: impl Fn(u8, u32) -> bool) {
        self.ours.retain(|code, ks| holds(*code, *ks));
        let ours = &self.ours;
        self.unread.retain(|code| ours.contains_key(code));
    }

    /// Where `ks` can be typed: its own code, else `empty` (a code with no keysym), else
    /// one of this backend's whose presses were read and that is not in `held`.
    pub(super) fn slot(&self, ks: u32, empty: Option<u8>, held: &[u8]) -> Slot {
        if let Some((code, _)) = self.ours.iter().find(|(_, s)| **s == ks) {
            return Slot::Mapped(*code);
        }
        if let Some(code) = empty {
            return Slot::Free(code);
        }
        let reusable = self
            .ours
            .keys()
            .find(|c| !self.unread.contains(c) && !held.contains(c));
        match reusable {
            Some(code) => Slot::Free(*code),
            None if self.ours.is_empty() => Slot::None,
            None => Slot::Full,
        }
    }

    /// Takes over the mappings in `record` that the key map still `holds`.
    pub(super) fn adopt(
        &mut self,
        record: impl IntoIterator<Item = (u8, u32)>,
        holds: impl Fn(u8, u32) -> bool,
    ) {
        self.ours
            .extend(record.into_iter().filter(|(code, ks)| holds(*code, *ks)));
    }

    /// The codes mapped here and their keysyms.
    pub(super) fn entries(&self) -> impl Iterator<Item = (u8, u32)> + '_ {
        self.ours.iter().map(|(code, ks)| (*code, *ks))
    }

    pub(super) fn owns(&self, code: u8) -> bool {
        self.ours.contains_key(&code)
    }

    pub(super) fn mapped(&mut self, code: u8, ks: u32) {
        self.ours.insert(code, ks);
    }

    pub(super) fn pressed(&mut self, code: u8) {
        self.unread.insert(code);
    }

    /// The windows typed into have read every press.
    pub(super) fn all_read(&mut self) {
        self.unread.clear();
    }

    pub(super) fn any_unread(&self) -> bool {
        !self.unread.is_empty()
    }

    /// The codes mapped here and their keysyms, forgotten.
    pub(super) fn take(&mut self) -> Vec<(u8, u32)> {
        self.unread.clear();
        std::mem::take(&mut self.ours).into_iter().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_keeps_its_character_until_the_app_has_read_it() {
        let mut t = Table::default();
        assert_eq!(t.slot(1, Some(200), &[]), Slot::Free(200));
        t.mapped(200, 1);
        t.pressed(200);
        assert_eq!(t.slot(1, Some(199), &[]), Slot::Mapped(200));
        assert_eq!(t.slot(2, Some(199), &[]), Slot::Free(199));
        t.mapped(199, 2);
        t.pressed(199);
        // Both may still be waiting in the app's queue: neither changes.
        assert_eq!(t.slot(3, None, &[]), Slot::Full);
        t.all_read();
        assert_eq!(t.slot(3, None, &[]), Slot::Free(199));
        // A held key's code stays.
        assert_eq!(t.slot(3, None, &[199]), Slot::Free(200));
    }

    #[test]
    fn recorded_codes_are_taken_over_only_while_they_hold_their_character() {
        let mut t = Table::default();
        t.adopt([(200, 1), (199, 2)], |code, _| code == 200);
        assert_eq!(t.entries().collect::<Vec<_>>(), [(200, 1)]);
        assert_eq!(t.slot(3, None, &[]), Slot::Free(200));
    }

    #[test]
    fn a_layout_without_an_unused_code_has_no_slot_and_a_new_layout_is_forgotten() {
        let mut t = Table::default();
        assert_eq!(t.slot(1, None, &[]), Slot::None);
        t.mapped(200, 1);
        t.pressed(200);
        t.prune(|_, _| false);
        assert!(!t.any_unread() && !t.owns(200));
        t.mapped(200, 1);
        assert_eq!(t.take(), [(200, 1)]);
        assert!(!t.owns(200));
    }
}
