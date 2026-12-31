//! The order of a drag, the same on every OS: everything that can be checked is checked
//! before the button goes down; once it is down, a failure ends the drag back where it
//! started, except a stop or the person taking over, after which nothing but releases goes
//! out.

use dewee_desktop_control::{DisplayInfo, OsPoint, ProviderError};

/// Steps of a drag between its two ends.
pub const DRAG_STEPS: u32 = 10;

/// The points a drag passes: `from`, the `steps - 1` points between, and `to`.
pub fn drag_path(from: OsPoint, to: OsPoint, steps: u32) -> Vec<OsPoint> {
    let steps = steps.max(1);
    (0..=steps)
        .map(|step| {
            let t = f64::from(step) / f64::from(steps);
            OsPoint {
                x: from.x + (to.x - from.x) * t,
                y: from.y + (to.y - from.y) * t,
            }
        })
        .collect()
}

/// `at` lies on one of `displays`: not off them, nor in a gap between two of different
/// sizes.
pub fn on_a_display(displays: &[DisplayInfo], at: OsPoint) -> bool {
    displays.iter().any(|d| {
        let b = d.bounds;
        at.x >= b.x as f64
            && at.y >= b.y as f64
            && at.x < (b.x + i64::from(b.width)) as f64
            && at.y < (b.y + i64::from(b.height)) as f64
    })
}

/// What a provider does for each part of a drag; [`drag`] puts the parts in order.
pub trait Drag {
    /// The screens the pointer can be put on: the displays (on Wayland, the shared
    /// screens). Read once per drag.
    fn displays(&self) -> Vec<DisplayInfo>;
    /// Input may land at the drop point `to` now.
    fn drop_allowed(&mut self, to: OsPoint) -> Result<(), ProviderError>;
    /// Moves the pointer to `from` and presses the button, each event checked. On failure,
    /// everything held is already released.
    fn press(&mut self, from: OsPoint) -> Result<(), ProviderError>;
    /// Waits between two steps, so apps see a movement.
    fn pause(&mut self);
    /// The person stopped the lane.
    fn stopped(&self) -> bool;
    /// The person used the mouse or keyboard since the drag began. Where the provider
    /// cannot tell, never.
    fn taken_over(&mut self) -> bool {
        false
    }
    /// What must still hold between two steps besides no stop, such as no authentication
    /// prompt on screen.
    fn may_continue(&mut self) -> Result<(), ProviderError>;
    /// Moves the pointer, with the button held, to `at`. With the button held, the
    /// pointer belongs to the window the drag started in, so this is not checked.
    fn step(&mut self, at: OsPoint) -> Result<(), ProviderError>;
    /// Releases everything held where the pointer is; the error to return for `reason`.
    fn abort(&mut self, reason: ProviderError) -> ProviderError;
    /// Moves the pointer, with the button held, back to `from`, where the drag was
    /// allowed to start, then releases everything there; the error to return for `reason`.
    fn drop_back(&mut self, from: OsPoint, reason: ProviderError) -> ProviderError;
    /// Releases the button at `to`.
    fn release(&mut self, to: OsPoint) -> Result<(), ProviderError>;
}

/// Drags from `from` to `to` in [`DRAG_STEPS`] steps.
///
/// - Before the button goes down: every point of the path lies on one of the displays,
///   read once (none in a gap between two, or off them), and a drop at `to` is allowed, as a drop on another
///   app's window is input there. A refusal sends nothing.
/// - Between two steps: a stop, or the person using the mouse or keyboard, also while the
///   provider is asked whether to go on, releases the button where the pointer is, with no
///   move: the person may be holding the mouse.
///   Anything else that fails ends the drag back at `from`, unless the person has taken
///   over by then.
/// - Before the release: the person and then the drop are checked again, as another window
///   may have come under it; if it may not drop, the drag ends back at `from`.
pub fn drag(d: &mut impl Drag, from: OsPoint, to: OsPoint) -> Result<(), ProviderError> {
    let path = drag_path(from, to, DRAG_STEPS);
    let displays = d.displays();
    if !path.iter().all(|at| on_a_display(&displays, *at)) {
        return Err(d.abort(ProviderError::TargetGone));
    }
    if let Err(reason) = d.drop_allowed(to) {
        return Err(d.abort(reason));
    }
    d.press(from)?;
    for at in path.into_iter().skip(1) {
        d.pause();
        if d.stopped() {
            return Err(d.abort(ProviderError::TargetGone));
        }
        if d.taken_over() {
            return Err(d.abort(ProviderError::TakenOver));
        }
        let may = d.may_continue();
        // The answer can take a while on a loaded computer. A stop that landed meanwhile,
        // or the person taking over, ends the drag here, before another step.
        if d.stopped() {
            return Err(d.abort(ProviderError::TargetGone));
        }
        if d.taken_over() {
            return Err(d.abort(ProviderError::TakenOver));
        }
        if let Err(reason) = may.and_then(|()| d.step(at)) {
            return Err(give_up(d, from, reason));
        }
    }
    if d.taken_over() {
        return Err(d.abort(ProviderError::TakenOver));
    }
    if let Err(reason) = d.may_continue().and_then(|()| d.drop_allowed(to)) {
        return Err(give_up(d, from, reason));
    }
    d.release(to)
}

/// Ends a drag that failed after the press: back at `from`, unless the person has taken
/// over or a stop has landed, when the pointer is not moved.
fn give_up(d: &mut impl Drag, from: OsPoint, reason: ProviderError) -> ProviderError {
    if d.taken_over() {
        d.abort(ProviderError::TakenOver)
    } else if d.stopped() {
        d.abort(ProviderError::TargetGone)
    } else {
        d.drop_back(from, reason)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, Clone, PartialEq)]
    enum Sent {
        Press(OsPoint),
        Step(OsPoint),
        Back(OsPoint),
        Release(OsPoint),
        ReleaseAll,
    }

    /// A provider recording what goes out, with each check set by the test.
    #[derive(Default)]
    struct Fake {
        sent: Vec<Sent>,
        /// The right edge of the only screen.
        screen_width: f64,
        /// How often the displays were read.
        display_reads: std::cell::Cell<usize>,
        /// Drop checks that pass before one fails; `None` for all.
        drops_allowed: Option<usize>,
        /// Steps sent before the lane is stopped, or one fails, or a prompt comes.
        stop_after: Option<usize>,
        fail_step_after: Option<usize>,
        prompt_after: Option<usize>,
        /// Steps sent before the person takes over.
        person_after: Option<usize>,
        /// Steps sent before a stop lands while the provider is asked whether to go on.
        stops_while_asked_after: Option<usize>,
        stop_landed: bool,
        /// Steps sent before the person takes over while the provider is asked whether to
        /// go on.
        person_while_asked_after: Option<usize>,
        person_acted: bool,
        pauses: usize,
    }

    fn at(x: f64) -> OsPoint {
        OsPoint { x, y: 10.0 }
    }

    fn steps(sent: &[Sent]) -> usize {
        sent.iter().filter(|s| matches!(s, Sent::Step(_))).count()
    }

    impl Drag for Fake {
        fn displays(&self) -> Vec<DisplayInfo> {
            self.display_reads.set(self.display_reads.get() + 1);
            vec![DisplayInfo {
                id: dewee_desktop_control::DisplayId::new("1").unwrap(),
                bounds: dewee_desktop_control::Bounds {
                    x: 0,
                    y: 0,
                    width: self.screen_width as u32,
                    height: 1000,
                },
                scale_factor: 1.0,
                primary: true,
            }]
        }
        fn drop_allowed(&mut self, _to: OsPoint) -> Result<(), ProviderError> {
            match self.drops_allowed {
                Some(0) => Err(ProviderError::TargetGone),
                Some(n) => {
                    self.drops_allowed = Some(n - 1);
                    Ok(())
                }
                None => Ok(()),
            }
        }
        fn press(&mut self, from: OsPoint) -> Result<(), ProviderError> {
            self.sent.push(Sent::Press(from));
            Ok(())
        }
        fn pause(&mut self) {
            self.pauses += 1;
        }
        fn stopped(&self) -> bool {
            self.stop_landed || self.stop_after.is_some_and(|n| steps(&self.sent) >= n)
        }
        fn taken_over(&mut self) -> bool {
            self.person_acted || self.person_after.is_some_and(|n| steps(&self.sent) >= n)
        }
        fn may_continue(&mut self) -> Result<(), ProviderError> {
            self.stop_landed |= self
                .stops_while_asked_after
                .is_some_and(|n| steps(&self.sent) >= n);
            self.person_acted |= self
                .person_while_asked_after
                .is_some_and(|n| steps(&self.sent) >= n);
            match self.prompt_after {
                Some(n) if steps(&self.sent) >= n => Err(ProviderError::PermissionPrompt),
                _ => Ok(()),
            }
        }
        fn step(&mut self, at: OsPoint) -> Result<(), ProviderError> {
            if self.fail_step_after.is_some_and(|n| steps(&self.sent) >= n) {
                return Err(ProviderError::FailedAfterStart);
            }
            self.sent.push(Sent::Step(at));
            Ok(())
        }
        fn abort(&mut self, reason: ProviderError) -> ProviderError {
            if !self.sent.is_empty() {
                self.sent.push(Sent::ReleaseAll);
            }
            reason
        }
        fn drop_back(&mut self, from: OsPoint, reason: ProviderError) -> ProviderError {
            self.sent.push(Sent::Back(from));
            self.abort(reason)
        }
        fn release(&mut self, to: OsPoint) -> Result<(), ProviderError> {
            self.sent.push(Sent::Release(to));
            Ok(())
        }
    }

    fn fake() -> Fake {
        Fake {
            screen_width: 1000.0,
            ..Fake::default()
        }
    }

    #[test]
    fn a_point_is_on_a_display_only_inside_one() {
        use dewee_desktop_control::{Bounds, DisplayId};
        let display = |id: &str, x: i64, width: u32, height: u32| DisplayInfo {
            id: DisplayId::new(id).unwrap(),
            bounds: Bounds {
                x,
                y: 0,
                width,
                height,
            },
            scale_factor: 1.0,
            primary: false,
        };
        let displays = [display("1", 0, 1440, 900), display("2", 1440, 1280, 800)];
        let on = |x, y| on_a_display(&displays, OsPoint { x, y });
        assert!(on(0.0, 0.0) && on(1439.5, 899.5) && on(1440.0, 799.0));
        // Below the shorter display, beside the taller one: a gap.
        assert!(!on(1500.0, 850.0));
        assert!(!on(-1.0, 10.0) && !on(2720.0, 10.0) && !on(10.0, 900.0));
        assert!(!on_a_display(&[], OsPoint { x: 0.0, y: 0.0 }));
    }

    #[test]
    fn the_path_runs_from_one_end_to_the_other_in_even_steps() {
        let path = drag_path(at(0.0), at(100.0), 4);
        let xs: Vec<f64> = path.iter().map(|p| p.x).collect();
        assert_eq!(xs, [0.0, 25.0, 50.0, 75.0, 100.0]);
        assert_eq!(drag_path(at(5.0), at(5.0), 0).len(), 2);
    }

    #[test]
    fn a_drag_moves_in_steps_and_releases_at_the_drop_point() {
        let mut d = fake();
        drag(&mut d, at(100.0), at(200.0)).unwrap();
        assert_eq!(d.sent.first(), Some(&Sent::Press(at(100.0))));
        assert_eq!(steps(&d.sent), DRAG_STEPS as usize);
        assert_eq!(d.sent[d.sent.len() - 2], Sent::Step(at(200.0)));
        assert_eq!(d.sent.last(), Some(&Sent::Release(at(200.0))));
        assert_eq!(d.pauses, DRAG_STEPS as usize);
        assert_eq!(d.display_reads.get(), 1);
    }

    #[test]
    fn nothing_is_sent_unless_every_point_is_reachable_and_the_drop_allowed() {
        // Leaving the screen on the way, or ending off it.
        for to in [at(1500.0), at(-1.0)] {
            let mut d = fake();
            assert_eq!(drag(&mut d, at(100.0), to), Err(ProviderError::TargetGone));
            assert!(d.sent.is_empty());
        }
        let mut d = Fake {
            drops_allowed: Some(0),
            ..fake()
        };
        assert_eq!(
            drag(&mut d, at(100.0), at(200.0)),
            Err(ProviderError::TargetGone)
        );
        assert!(d.sent.is_empty());
    }

    #[test]
    fn a_stop_releases_where_the_pointer_is_without_moving_it() {
        let mut d = Fake {
            stop_after: Some(3),
            ..fake()
        };
        assert!(drag(&mut d, at(100.0), at(200.0)).is_err());
        assert_eq!(steps(&d.sent), 3);
        assert_eq!(d.sent.last(), Some(&Sent::ReleaseAll));
        assert!(!d.sent.iter().any(|s| matches!(s, Sent::Back(_))));
    }

    #[test]
    fn a_stop_that_lands_while_the_provider_is_asked_to_go_on_sends_no_move() {
        // Before a step, and after the last one, before the release.
        for n in [3, DRAG_STEPS as usize] {
            // Also when the answer would have dropped back.
            for prompt_after in [None, Some(n)] {
                let mut d = Fake {
                    stops_while_asked_after: Some(n),
                    prompt_after,
                    ..fake()
                };
                let result = drag(&mut d, at(100.0), at(200.0));
                assert_eq!(steps(&d.sent), n);
                assert!(!d.sent.iter().any(|s| matches!(s, Sent::Back(_))));
                // Every step was sent and the drop is allowed: releasing completes it.
                if n == DRAG_STEPS as usize && prompt_after.is_none() {
                    assert_eq!(result, Ok(()));
                    assert_eq!(d.sent.last(), Some(&Sent::Release(at(200.0))));
                } else {
                    assert_eq!(result, Err(ProviderError::TargetGone));
                    assert_eq!(d.sent.last(), Some(&Sent::ReleaseAll));
                }
            }
        }
    }

    #[test]
    fn a_takeover_while_the_provider_is_asked_to_go_on_sends_no_move() {
        // Before a step, also when the answer would have dropped back.
        for prompt_after in [None, Some(3)] {
            let mut d = Fake {
                person_while_asked_after: Some(3),
                prompt_after,
                ..fake()
            };
            let result = drag(&mut d, at(100.0), at(200.0));
            assert_eq!(result, Err(ProviderError::TakenOver));
            assert_eq!(steps(&d.sent), 3);
            assert!(!d.sent.iter().any(|s| matches!(s, Sent::Back(_))));
            assert_eq!(d.sent.last(), Some(&Sent::ReleaseAll));
        }
    }

    #[test]
    fn the_person_taking_over_releases_without_moving_the_pointer() {
        // Between two steps, and after the last one, before the release.
        for n in [3, DRAG_STEPS as usize] {
            // Also when something else would drop back at the same time.
            for prompt_after in [None, Some(n)] {
                let mut d = Fake {
                    person_after: Some(n),
                    prompt_after,
                    ..fake()
                };
                assert_eq!(
                    drag(&mut d, at(100.0), at(200.0)),
                    Err(ProviderError::TakenOver)
                );
                assert_eq!(steps(&d.sent), n);
                assert_eq!(d.sent.last(), Some(&Sent::ReleaseAll));
                assert!(!d
                    .sent
                    .iter()
                    .any(|s| matches!(s, Sent::Back(_) | Sent::Release(_))));
            }
        }
    }

    #[test]
    fn any_other_failure_after_the_press_drops_back_where_the_drag_started() {
        let failing = [
            Fake {
                fail_step_after: Some(2),
                ..fake()
            },
            Fake {
                prompt_after: Some(2),
                ..fake()
            },
            // The drop point is allowed before the press and refused before the release.
            Fake {
                drops_allowed: Some(1),
                ..fake()
            },
        ];
        for mut d in failing {
            assert!(drag(&mut d, at(100.0), at(200.0)).is_err());
            let n = d.sent.len();
            assert_eq!(d.sent[n - 2..], [Sent::Back(at(100.0)), Sent::ReleaseAll]);
            assert!(!d.sent.iter().any(|s| matches!(s, Sent::Release(_))));
        }
    }
}
