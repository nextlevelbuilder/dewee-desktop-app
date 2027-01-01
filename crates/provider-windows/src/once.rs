//! A value made at the first ask that can make it.

use std::cell::OnceCell;

/// The value in `cell`, made by `make` when there is none yet. A failure to make it is not
/// kept, so a later ask tries again: a UI Automation client that could not be created once,
/// such as early in a session or on a busy computer, is not missing until the broker
/// restarts. The caller that got `None` still has nothing to answer with.
pub(crate) fn made_once<T>(cell: &OnceCell<T>, make: impl FnOnce() -> Option<T>) -> Option<&T> {
    if let Some(made) = cell.get() {
        return Some(made);
    }
    let made = make()?;
    Some(cell.get_or_init(|| made))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failure_is_asked_again_and_a_value_is_made_once() {
        let cell = OnceCell::new();
        assert_eq!(made_once(&cell, || None::<u32>), None);
        assert_eq!(made_once(&cell, || None), None);
        assert_eq!(made_once(&cell, || Some(1)), Some(&1));
        assert_eq!(made_once(&cell, || unreachable!()), Some(&1));
    }
}
