//! One background element command in three parts, so that its provider work can run on an
//! element lane's own thread while the broker's thread goes on handling stops, revokes and
//! other commands:
//!
//! 1. [`crate::ControlSession::prepare_elements`], on the broker's thread: every check that
//!    needs no call to the application.
//! 2. [`ElementJob::run`], on the lane: the provider's own checks, then
//!    [`ElementJob::gate`], answered by the broker's thread with the store's policy and
//!    grant checks as they are then, then the effect.
//! 3. [`crate::ControlSession::finish_elements`], back on the broker's thread.
//!
//! [`crate::ControlSession::run`] does all three on one thread.

use crate::action::{combine_risk, AppId, ImageFormat, WindowId};
use crate::elements::{ElementAction, ElementNode, ElementQuery, Recorded};
use crate::provider::{DesktopProvider, Picture, ProviderError, WindowBinding};
use crate::session::{
    provider_failure, refusal, Clock, RunError, JPEG_QUALITIES, MAX_RECAPTURES, MIN_CAPTURE_WIDTH,
};
use dewee_device_broker::{
    execute_guarded, Admission, AdmittedLanes, Approval, AuthorityContext, ControlTicket,
    GrantStore, Policy, PolicyRequest, ResolveTarget, Resolved, Risk, TargetState,
};
use dewee_device_protocol::{
    params_digest, CommandEnvelope, FailureCode, TargetId, MAX_CAPTURE_IMAGE_BYTES,
};
use std::fmt;

/// A background element command that passed the checks which need nothing from the
/// application, ready to run on a lane. It holds the command's place in the control slot
/// until it is dropped.
pub struct ElementJob {
    pub(crate) cmd: CommandEnvelope,
    pub(crate) action: ElementAction,
    pub(crate) app: AppId,
    pub(crate) recorded: Option<Recorded>,
    pub(crate) admission: Admission,
    pub(crate) lanes: AdmittedLanes,
    /// The policy in force when the command was prepared, and the same with the rules on
    /// the application applied.
    pub(crate) policy: Policy,
    pub(crate) rules: Policy,
    pub(crate) approval: Option<Approval>,
    pub(crate) gateway_risk: Risk,
    pub(crate) within_session_grant: bool,
    pub(crate) clock: Clock,
    pub(crate) received_at_ms: u64,
    /// When it was prepared.
    pub(crate) now_ms: u64,
    pub(crate) _control: Option<ControlTicket>,
}

impl fmt::Debug for ElementJob {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Not the arguments: a value to set is the person's.
        f.debug_struct("ElementJob")
            .field("command_id", &self.cmd.command_id)
            .field("app", &self.app)
            .finish_non_exhaustive()
    }
}

/// What an element command's effect returns, before the elements get the broker's ids.
#[derive(Debug)]
pub enum ElementOutcome {
    /// `elements.find`: the elements, and whether more match.
    Found(Vec<ElementNode>, bool),
    /// `elements.read`: the element.
    Read(ElementNode),
    /// `elements.capture`: the window shown and its picture.
    Pictured(WindowId, Picture),
    /// A press or a new value.
    Done,
}

/// The target as the lane resolved it, for the gate.
struct AsResolved(TargetState);

impl ResolveTarget for AsResolved {
    fn resolve(&self, target: &TargetId) -> TargetState {
        if self.0.target_id == *target {
            return self.0.clone();
        }
        TargetState {
            target_id: target.clone(),
            resolved: Resolved::Missing,
        }
    }
}

impl ElementJob {
    /// The command.
    pub fn command(&self) -> &CommandEnvelope {
        &self.cmd
    }

    /// The application it acts on or reads.
    pub fn app(&self) -> &AppId {
        &self.app
    }

    /// True for a press or a new value.
    pub fn is_control(&self) -> bool {
        self.action.access() == dewee_device_protocol::Access::Control
    }

    /// `stopped` or `paused` once a stop lane the command was admitted on no longer runs,
    /// and `deadline_exceeded` past its deadline. Takes no lock.
    pub fn still_allowed(&self) -> Result<(), FailureCode> {
        self.lanes.check()?;
        if self.clock.now_ms() > self.cmd.local_deadline_ms(self.received_at_ms) {
            return Err(FailureCode::DeadlineExceeded);
        }
        Ok(())
    }

    /// The application named as its own target, else a window as the provider resolves it
    /// now.
    fn resolve<P: DesktopProvider + ?Sized>(&self, provider: &P) -> TargetState {
        let target = &self.cmd.target_id;
        if target.as_str().strip_prefix("app:") == Some(self.app.as_str()) {
            return TargetState {
                target_id: target.clone(),
                resolved: Resolved::App {
                    app_id: self.app.as_str().to_owned(),
                },
            };
        }
        provider.resolve(target)
    }

    /// The command's provider work: the provider's preflight (permissions, lock screen,
    /// permission prompts); for a picture, that the window can be pictured, before any
    /// approval is used; that the person is not using the application they would be
    /// acted on in (the retryable `busy`, so they come first); `gate`, which must answer
    /// with [`ElementJob::gate`] on the thread that owns the store; then, immediately before
    /// the effect, the stop lanes, the person and the element read again, unchanged.
    /// Nothing falls back to the pointer, the keyboard or the foreground.
    pub fn run<P: DesktopProvider + ?Sized>(
        &self,
        provider: &mut P,
        gate: &mut dyn FnMut(TargetState) -> Result<(), RunError>,
    ) -> Result<ElementOutcome, RunError> {
        let control = self.is_control();
        provider.preflight_elements(&self.app).map_err(refusal)?;
        // The preflight asks the OS about the application, and so does what follows.
        self.still_allowed()?;
        let bound = match &self.action {
            ElementAction::Capture { window, .. } => {
                Some(provider.bind_window(&self.app, window).map_err(refusal)?)
            }
            _ => None,
        };
        if control && provider.person_using(&self.app) {
            return Err(FailureCode::Busy.into());
        }
        gate(self.resolve(provider))?;
        self.still_allowed()?;
        if control && provider.person_using(&self.app) {
            return Err(FailureCode::Busy.into());
        }
        match (&self.action, bound) {
            (
                ElementAction::Capture {
                    window,
                    max_width,
                    format,
                },
                Some(bound),
            ) => self
                .picture(provider, window, bound, *max_width, *format)
                .map(|p| ElementOutcome::Pictured(window.clone(), p)),
            _ => self.perform(provider),
        }
    }

    /// The broker's checks immediately before the effect, against the store and the policy
    /// as they are now: the policy is the one the command was prepared under (else the
    /// retryable `busy`); local policy with the stricter of the Gateway's risk and the
    /// local floor, over the digest of the command's `args`; the pass and any approval for
    /// these exact `args`; the full grant recheck; the stop lanes; and `target`, resolved on
    /// the lane, inside the granted resource.
    pub fn gate(
        &self,
        store: &GrantStore,
        policy: &Policy,
        ctx: &AuthorityContext,
        target: TargetState,
    ) -> Result<(), RunError> {
        let cmd = &self.cmd;
        store.lanes_running(cmd, &self.admission)?;
        if *policy != self.policy {
            return Err(FailureCode::Busy.into());
        }
        let now = self.clock.now_ms();
        let pass = store.decide(
            &self.rules,
            &PolicyRequest {
                command_id: cmd.command_id.clone(),
                workspace: cmd.tenant_id.clone(),
                agent: cmd.agent_id.clone(),
                device: cmd.device_id.clone(),
                resource: cmd.resource.clone(),
                action: cmd.action.clone(),
                risk: combine_risk(self.gateway_risk, self.action.risk_floor()),
                params_digest: params_digest(&cmd.args),
                within_session_grant: self.within_session_grant,
            },
            &self.admission,
            self.approval.as_ref(),
            now,
        )?;
        let mut ctx = ctx.clone();
        ctx.received_at_ms = self.received_at_ms;
        ctx.now_ms = now;
        ctx.target = target.clone();
        execute_guarded(store, pass, &AsResolved(target), cmd, &ctx, |_grant| {})?;
        Ok(())
    }

    /// Takes the picture of `window`, kept only when it is bound as `bound`, the same
    /// process, and is still the application's both before and after it, with the command
    /// still allowed. A picture over [`MAX_CAPTURE_IMAGE_BYTES`] is taken again as JPEG,
    /// lower in quality and then narrower, as a capture is.
    fn picture<P: DesktopProvider + ?Sized>(
        &self,
        provider: &mut P,
        window: &WindowId,
        bound: WindowBinding,
        max_width: Option<u32>,
        format: ImageFormat,
    ) -> Result<Picture, RunError> {
        let app = &self.app;
        let same = |provider: &mut P| -> Result<(), RunError> {
            self.still_allowed()?;
            let now = provider.bind_window(app, window).map_err(refusal)?;
            if now != bound || !window_of(provider, window, app) {
                return Err(FailureCode::TargetUnavailable.into());
            }
            Ok(())
        };
        let fits = |p: &Picture| (1..=MAX_CAPTURE_IMAGE_BYTES).contains(&p.data.len());
        same(provider)?;
        let mut taken = provider
            .picture_window(app, &bound, max_width, format, 100)
            .map_err(refusal)?;
        let first_width = taken.width;
        for attempt in 0..MAX_RECAPTURES {
            let width = first_width >> (attempt / JPEG_QUALITIES.len());
            if fits(&taken) || width < MIN_CAPTURE_WIDTH {
                break;
            }
            same(provider)?;
            let quality = JPEG_QUALITIES[attempt % JPEG_QUALITIES.len()];
            taken = provider
                .picture_window(app, &bound, Some(width), ImageFormat::Jpeg, quality)
                .map_err(refusal)?;
        }
        if !fits(&taken) {
            return Err(refusal(ProviderError::CaptureTooLarge));
        }
        // The window the picture shows is still the one that was granted.
        same(provider)?;
        Ok(taken)
    }

    /// Carries out the element action. An element is read again first and refused when it
    /// is gone or changed, when a secure field would be pressed or written, or when it does
    /// not accept the action now.
    fn perform<P: DesktopProvider + ?Sized>(
        &self,
        provider: &mut P,
    ) -> Result<ElementOutcome, RunError> {
        let app = &self.app;
        if let ElementAction::Find {
            window,
            role,
            name,
            limit,
        } = &self.action
        {
            let query = ElementQuery {
                window: window.clone(),
                role: *role,
                name: name.clone(),
                limit: *limit,
            };
            let found = provider.find_elements(app, &query).map_err(refusal)?;
            // Nothing outside the application, or the window asked for, is handed out.
            // Each window is asked about once: the OS lists the screen again for every
            // answer, and one window holds many elements. A stop ends the asking.
            let mut asked: Vec<(WindowId, bool)> = Vec::new();
            let mut nodes = Vec::new();
            for node in found.elements {
                if window.as_ref().is_some_and(|w| node.window != *w) {
                    continue;
                }
                let of_app = match asked.iter().find(|(w, _)| *w == node.window) {
                    Some((_, of_app)) => *of_app,
                    None => {
                        self.still_allowed()?;
                        let of_app = window_of(provider, &node.window, app);
                        asked.push((node.window.clone(), of_app));
                        of_app
                    }
                };
                if of_app {
                    nodes.push(node);
                }
            }
            let truncated = found.truncated || nodes.len() > *limit;
            nodes.truncate(*limit);
            return Ok(ElementOutcome::Found(nodes, truncated));
        }
        let gone = RunError::Refused(FailureCode::TargetUnavailable);
        let recorded = self.recorded.as_ref().ok_or(gone)?;
        let node = provider
            .read_element(app, &recorded.handle)
            .map_err(refusal)?;
        if !recorded.still(&node) || !window_of(provider, &node.window, app) {
            return Err(gone);
        }
        let effect: Result<(), ProviderError> = match &self.action {
            ElementAction::Read { .. } => return Ok(ElementOutcome::Read(node)),
            _ if node.secure => return Err(FailureCode::SecureInput.into()),
            ElementAction::Press { .. } if node.enabled && node.press => {
                // Reading the element can take a while: asked again before the change.
                self.still_allowed()?;
                provider.press_element(app, &recorded.handle)
            }
            ElementAction::SetValue { value, .. } if node.enabled && node.set_value => {
                self.still_allowed()?;
                provider.set_element_value(app, &recorded.handle, value)
            }
            _ => return Err(gone),
        };
        effect.map_err(provider_failure)?;
        Ok(ElementOutcome::Done)
    }
}

/// Whether `window` belongs to `app` right now.
pub(crate) fn window_of<P: DesktopProvider + ?Sized>(
    provider: &P,
    window: &WindowId,
    app: &AppId,
) -> bool {
    let Ok(target) = TargetId::new(format!("window:{}", window.as_str())) else {
        return false;
    };
    matches!(
        provider.resolve(&target).resolved,
        Resolved::Window { app_id } if app_id == app.as_str()
    )
}
