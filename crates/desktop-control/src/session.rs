//! The control session: the only path from a command to a provider.

use crate::action::{combine_risk, AppId, DesktopAction, ImageFormat, WindowId};
use crate::capture::CaptureRegistry;
use crate::command::check_command;
use crate::elements::{
    check_elements_command, is_elements_command, ElementAction, ElementNode, ElementQuery,
    ElementRegistry, ElementTarget, ElementView, Recorded,
};
use crate::files::{check_files_command, is_files_command, FolderProvider};
use crate::provider::{
    ActionOutput, DesktopProvider, FocusConstraint, Frame, Picture, ProviderError, WindowBinding,
};
use crate::workspace_rules::{keep_out, AppRules};
use dewee_device_broker::{
    execute_guarded, Admission, Approval, AuthorityContext, GrantStore, Policy, PolicyRequest,
    ResolveTarget, Resolved, Risk, TargetState,
};
use dewee_device_protocol::{
    params_digest, Access, CommandEnvelope, FailureCode, ResourceRef, TargetId,
    MAX_CAPTURE_IMAGE_BYTES,
};
use std::cell::{Ref, RefCell};
use std::fmt;
use std::sync::Arc;

/// The three conditions that must all hold before any provider is used. The host derives
/// each from its own sources, never from the WebView or a command:
///
/// - `staging_build`: this is a beta build compiled against a non-production issuer;
/// - `server_switch_on`: the server's capability read for the open workspace reports
///   `computer_use` as `on` (unread, failed or offline counts as off);
/// - `device_consent`: the person gave consent on this device, in the trusted native UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Enablement {
    /// Beta build against a non-production issuer.
    pub staging_build: bool,
    /// `computer_use` reported `on` by the server for the open workspace.
    pub server_switch_on: bool,
    /// Consent given on this device.
    pub device_consent: bool,
}

impl Enablement {
    /// True only when all three hold. Use it for [`AuthorityContext::capability_enabled`].
    pub fn allows(&self) -> bool {
        self.staging_build && self.server_switch_on && self.device_consent
    }
}

/// The broker's own clock, Unix milliseconds. One clock stamps when a command arrives
/// ([`Clock::receive`]) and is read again while it runs, so the command's deadline and the
/// current time always come from the same source.
#[derive(Clone)]
pub struct Clock(Arc<dyn Fn() -> u64 + Send + Sync>);

impl Clock {
    /// The system clock. A clock before 1970 reads as 0, which never passes a deadline
    /// early.
    pub fn system() -> Self {
        Self::new(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        })
    }

    /// A clock that reads `now`, for example a monotonic source mapped to Unix time.
    pub fn new(now: impl Fn() -> u64 + Send + Sync + 'static) -> Self {
        Self(Arc::new(now))
    }

    /// Now, Unix milliseconds.
    pub fn now_ms(&self) -> u64 {
        (self.0)()
    }

    /// Stamps a command as received now. Call it when the command arrives.
    pub fn receive(&self) -> Received {
        Received {
            at_ms: self.now_ms(),
            clock: self.clone(),
        }
    }
}

impl fmt::Debug for Clock {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Clock")
    }
}

/// When a command arrived, with the clock that stamped it. Only [`Clock::receive`] makes
/// one.
#[derive(Debug, Clone)]
pub struct Received {
    at_ms: u64,
    clock: Clock,
}

impl Received {
    /// When the command arrived, Unix milliseconds.
    pub fn at_ms(&self) -> u64 {
        self.at_ms
    }
}

/// Everything the broker knows about one command at the moment it runs. Build it then,
/// never at dispatch time.
pub struct Request<'a> {
    /// The command.
    pub cmd: &'a CommandEnvelope,
    /// When the command arrived. Its clock is the only time source of the run: the session
    /// sets `ctx`'s `received_at_ms` from it and `now_ms` from reading the clock.
    pub received: &'a Received,
    /// Authority from the broker's own sources, built now. Its `target` is replaced by the
    /// provider's own resolution of the command's `target_id` at the moment of the run,
    /// and its times by `received`.
    pub ctx: &'a AuthorityContext,
    /// Grants, with the device-wide stop lane.
    pub store: &'a GrantStore,
    /// The effective policy the Gateway sent.
    pub policy: &'a Policy,
    /// A trusted human approval for this exact command, if any. It binds to the digest of
    /// the command's own `args`, which the session computes.
    pub approval: Option<&'a Approval>,
    /// The Gateway's verified risk classification for this request.
    pub gateway_risk: Risk,
    /// True when an approved session grant covers this exact resource and action.
    pub within_session_grant: bool,
    /// True when the person was told that using the mouse or keyboard pauses the agent, or
    /// what they were told is not known. Input then runs only while the provider can tell.
    pub takeover_promised: bool,
}

/// Why a command did not complete.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunError {
    /// Refused before any effect.
    Refused(FailureCode),
    /// The provider started the action and failed, so part of it may have happened.
    /// Report `outcome_unknown` and observe again; never retry it blindly.
    OutcomeUnknown,
}

impl From<FailureCode> for RunError {
    fn from(code: FailureCode) -> Self {
        Self::Refused(code)
    }
}

/// The provider as the broker's [`ResolveTarget`]. It borrows the provider only for the
/// duration of one resolution, so the effect can borrow it mutably afterwards.
struct Desktop<'a, P>(&'a RefCell<P>);

impl<P: DesktopProvider> ResolveTarget for Desktop<'_, P> {
    fn resolve(&self, target: &TargetId) -> TargetState {
        match self.0.try_borrow() {
            Ok(p) => p.resolve(target),
            // Never reached: nothing holds the provider mutably while the broker resolves.
            // Failing closed keeps it that way.
            Err(_) => TargetState {
                target_id: target.clone(),
                resolved: Resolved::Missing,
            },
        }
    }
}

/// The [`ResolveTarget`] of an element command on `app`: the application named as its own
/// target, else a window as the provider resolves it now.
struct Elements<'a, P> {
    desktop: Desktop<'a, P>,
    app: &'a AppId,
}

impl<P: DesktopProvider> ResolveTarget for Elements<'_, P> {
    fn resolve(&self, target: &TargetId) -> TargetState {
        if target.as_str().strip_prefix("app:") == Some(self.app.as_str()) {
            return TargetState {
                target_id: target.clone(),
                resolved: Resolved::App {
                    app_id: self.app.as_str().to_owned(),
                },
            };
        }
        self.desktop.resolve(target)
    }
}

/// One control session over one provider.
///
/// [`ControlSession::run`] is the only way to reach the provider. In order, it checks:
/// that the device lane and the command's session, agent and resource lanes are running
/// (admitting the command on them); enablement; the action table and the command's mode (a control action needs control
/// access in the foreground); where its input may land, from its resource and target (a
/// [`FocusConstraint`] the provider checks before every input event); that the provider
/// supports the action; that no other control
/// command is in flight on the installation (else the retryable `busy`); the
/// provider's preflight (permissions, lock screen, secure input, permission prompts); that
/// a pointer action's capture is live and its points lie in it; local policy with the
/// stricter of the Gateway's risk and the local floor, over the digest of the command's
/// `args`; and then, immediately before the effect, the stop lanes again, that policy's
/// pass and any approval are for these exact `args`, the full grant recheck, the target
/// resolving inside the granted resource and, for input, takeover: only input that may run
/// otherwise pauses the device for the person, and the first input since they handed over
/// control is refused as the retryable `busy` while they still use the mouse or keyboard.
/// Held input is released after every action, on every stop, pause,
/// takeover and uncertain failure, when enablement turns off, and when the session is
/// dropped.
pub struct ControlSession<P: DesktopProvider> {
    pub(crate) provider: RefCell<P>,
    /// Folder access, when this broker offers it. Reached only through [`Self::run`].
    folders: Option<Box<dyn FolderProvider + Send>>,
    enablement: Enablement,
    captures: CaptureRegistry,
    elements: ElementRegistry,
    /// Clock time at which this session last began sending input, since the person last
    /// handed over control ([`Self::hand_over`]).
    last_input_ms: Option<u64>,
}

impl<P: DesktopProvider> ControlSession<P> {
    /// A session over `provider` under `enablement`.
    pub fn new(provider: P, enablement: Enablement) -> Self {
        Self {
            provider: RefCell::new(provider),
            folders: None,
            enablement,
            captures: CaptureRegistry::new(),
            elements: ElementRegistry::default(),
            last_input_ms: None,
        }
    }

    /// Adds folder access: folder commands then run through [`Self::run`] under the same
    /// lanes, enablement, policy and grant checks as desktop commands. Without it every
    /// folder command is refused with `unsupported_environment`.
    pub fn with_folders(mut self, folders: Box<dyn FolderProvider + Send>) -> Self {
        self.set_folders(folders);
        self
    }

    /// Gives the session folder access, as [`Self::with_folders`] does.
    pub fn set_folders(&mut self, folders: Box<dyn FolderProvider + Send>) {
        self.folders = Some(folders);
    }

    /// Folder access, when the session has it.
    pub fn folders(&self) -> Option<&(dyn FolderProvider + Send)> {
        self.folders.as_deref()
    }

    /// Folder access, to open a folder a grant names. Opening reads nothing in it; every
    /// action still runs through [`Self::run`].
    pub fn folders_mut(&mut self) -> Option<&mut (dyn FolderProvider + Send + 'static)> {
        self.folders.as_deref_mut()
    }

    /// The provider, for capability discovery.
    pub fn provider(&self) -> Ref<'_, P> {
        self.provider.borrow()
    }

    /// The captures this session has taken.
    pub fn captures(&self) -> &CaptureRegistry {
        &self.captures
    }

    /// Updates enablement, for example when the server switch or consent changes. Turning
    /// any condition off releases held input at once.
    pub fn set_enablement(&mut self, enablement: Enablement) {
        self.enablement = enablement;
        if !enablement.allows() {
            self.provider.get_mut().release_all();
        }
    }

    /// Releases held input. The host calls it on every stop, pause and revoke, in
    /// addition to the lanes refusing further dispatch.
    pub fn halt(&mut self) {
        self.provider.get_mut().release_all();
    }

    /// The person handed over control: they resumed, or allowed input anew. What they did
    /// with the mouse and keyboard until this session's next input is part of that (the
    /// click, and the pointer coming to rest), so it takes nothing over; that input waits
    /// until they have been still for a second, as the very first one does. Whatever they do
    /// after it does take over. Mostly the agent has no work to interrupt here. The exception
    /// is allowing one agent while another works: that also clears what the person did
    /// since the other's last input, and the other's next input waits in the same way.
    /// Never call it without a fresh act of the person.
    pub fn hand_over(&mut self) {
        self.last_input_ms = None;
    }

    /// Runs one command. It is admitted on the device lane and on its session, agent and
    /// resource lanes of `req.store` before anything else, and those lanes are checked again
    /// immediately before the effect.
    pub fn run(&mut self, req: Request<'_>) -> Result<ActionOutput, RunError> {
        let result = self.run_inner(req);
        if matches!(
            result,
            Err(RunError::OutcomeUnknown)
                | Err(RunError::Refused(
                    FailureCode::Stopped | FailureCode::Paused | FailureCode::TakenOver
                ))
        ) {
            self.provider.get_mut().release_all();
        }
        result
    }

    fn run_inner(&mut self, req: Request<'_>) -> Result<ActionOutput, RunError> {
        let Request {
            cmd,
            received,
            ctx,
            store,
            policy,
            approval,
            gateway_risk,
            within_session_grant,
            takeover_promised,
        } = req;
        let clock = &received.clock;
        let mut ctx = ctx.clone();
        ctx.received_at_ms = received.at_ms;
        let now = clock.now_ms();
        // Lanes first, so a stop is reported before anything else.
        let admission = store.admit(cmd)?;
        if !self.enablement.allows() || !ctx.capability_enabled {
            return Err(FailureCode::CapabilityOff.into());
        }
        if is_elements_command(cmd) {
            let run = GuardedRun {
                store,
                policy,
                approval,
                gateway_risk,
                within_session_grant,
                admission,
                clock,
                now,
            };
            return self.run_elements(cmd, ctx, run);
        }
        if is_files_command(cmd) {
            let folder = GuardedRun {
                store,
                policy,
                approval,
                gateway_risk,
                within_session_grant,
                admission,
                clock,
                now,
            };
            return self.run_folder(cmd, ctx, folder);
        }
        let action = check_command(cmd)?;
        let focus = FocusConstraint::for_command(cmd)?;
        let provider = self.provider.get_mut();
        let AppRules { policy, excluded } =
            AppRules::for_command(policy, cmd, &action, |apps| provider.app_aliases(apps));
        let except = (!excluded.is_empty()).then_some(FocusConstraint::Except(excluded));
        let focus = match (&except, focus) {
            (Some(except), FocusConstraint::Device) => except.clone(),
            (_, focus) => focus,
        };
        if !provider.info().actions.contains(&action.name()) {
            return Err(FailureCode::UnsupportedEnvironment.into());
        }
        // One control command in flight per installation, held until after the effect.
        // Taken before policy, so a busy refusal uses up no approval.
        let _control = match action.access() {
            Access::Control => Some(store.control_slot().begin(&cmd.command_id)?),
            Access::Observe => None,
        };
        let provider = self.provider.get_mut();
        provider.preflight(&action).map_err(refusal)?;
        let generation = provider.display_generation();
        let points = match action.capture_points() {
            Some((id, pixels)) => self
                .captures
                .map(id, &cmd.resource, &pixels, now, generation)
                .map_err(|e| RunError::Refused(e.code()))?,
            None => Vec::new(),
        };
        // A rule keeps an application out only where its windows can be told apart.
        if let Some(except) = &except {
            let provider = self.provider.get_mut();
            if !provider.info().reads_window_owners {
                return Err(FailureCode::PolicyDenied.into());
            }
            keep_out(provider, &action, &points, &focus, except)?;
        }
        let pass = store.decide(
            policy.as_ref(),
            &PolicyRequest {
                command_id: cmd.command_id.clone(),
                workspace: cmd.tenant_id.clone(),
                agent: cmd.agent_id.clone(),
                device: cmd.device_id.clone(),
                resource: cmd.resource.clone(),
                action: cmd.action.clone(),
                risk: combine_risk(gateway_risk, action.risk_floor()),
                params_digest: params_digest(&cmd.args),
                within_session_grant,
            },
            &admission,
            approval,
            now,
        )?;

        ctx.target = self.provider.get_mut().resolve(&cmd.target_id);
        ctx.now_ms = clock.now_ms();
        let cell = &self.provider;
        let last_input = &mut self.last_input_ms;
        let deadline = cmd.local_deadline_ms(ctx.received_at_ms);
        // Before each recapture: the lanes still run at the admission's epochs and the
        // command's deadline has not passed.
        let keep_going = || {
            store.lanes_running(cmd, &admission)?;
            if clock.now_ms() > deadline {
                return Err(FailureCode::DeadlineExceeded);
            }
            Ok(())
        };
        // The admission comes from the pass, which was decided under it.
        let outcome = execute_guarded(store, pass, &Desktop(cell), cmd, &ctx, |_grant| {
            let provider = &mut *cell.borrow_mut();
            if !action.uses_input() {
                return perform(provider, &action, &points, &focus, &keep_going);
            }
            let began = clock.now_ms();
            let idle = provider.ms_since_human_input();
            if taken_over(idle, began, *last_input, takeover_promised) {
                store.device_lane().pause();
                return Err(FailureCode::TakenOver.into());
            }
            if still_active(idle, *last_input) {
                return Err(FailureCode::Busy.into());
            }
            let result = perform(provider, &action, &points, &focus, &keep_going);
            // The person may have taken over while it ran, whether or not the provider cut
            // it short for that. A watch that ended during it counts the same.
            let acted = match &result {
                Err(RunError::Refused(code)) => *code == FailureCode::TakenOver,
                _ => taken_over(
                    provider.ms_since_human_input(),
                    clock.now_ms(),
                    Some(began),
                    idle.is_some(),
                ),
            };
            if acted {
                store.device_lane().pause();
            }
            // Part of an input that failed may have been sent.
            if !matches!(result, Err(RunError::Refused(_))) {
                *last_input = Some(began);
            }
            result
        })?;
        let output = outcome?;
        match (&action, output) {
            (DesktopAction::Capture { .. }, ActionOutput::Frame(frame)) => {
                if let Some(except) = &except {
                    keep_out(self.provider.get_mut(), &action, &points, &focus, except)?;
                }
                // A capture id comes from the OS's secure random source; without one the
                // capture cannot be named, and it had no effect.
                let capture_id = self
                    .captures
                    .record(
                        cmd.resource.clone(),
                        frame.transform.clone(),
                        now,
                        generation,
                    )
                    .ok_or(RunError::Refused(FailureCode::ProviderFailed))?;
                Ok(ActionOutput::Capture { capture_id, frame })
            }
            // A capture must come back as a frame. Anything else is a provider fault after
            // the provider ran, so the outcome is unknown.
            (DesktopAction::Capture { .. }, _) | (_, ActionOutput::Frame(_)) => {
                Err(RunError::OutcomeUnknown)
            }
            (_, ActionOutput::Windows(mut windows)) => {
                if let Some(except) = &except {
                    windows.retain(|w| !except.excludes(&w.app));
                }
                Ok(ActionOutput::Windows(windows))
            }
            (_, output) => Ok(output),
        }
    }

    /// The rest of [`Self::run`] for a background element command, admitted and enabled:
    /// the action table and mode; that the provider offers the action in the background;
    /// the control slot for a press or a new value; that an element named was handed out
    /// under this resource; the provider's preflight; that the person is not using the
    /// application they would be acted on in (the retryable `busy`, so they come first);
    /// local policy with the stricter of the Gateway's risk and the local floor, over the
    /// digest of the command's `args`; and then, immediately before the effect, the lanes
    /// again, the pass and any approval for these exact `args`, the full grant recheck, the
    /// window still belonging to the application, the person again and the element read
    /// again, unchanged. None of it takes the foreground or sends input, so takeover and
    /// held input do not apply, and nothing falls back to them.
    fn run_elements(
        &mut self,
        cmd: &CommandEnvelope,
        mut ctx: AuthorityContext,
        run: GuardedRun<'_>,
    ) -> Result<ActionOutput, RunError> {
        let (action, app) = check_elements_command(cmd)?;
        let control = action.access() == Access::Control;
        let provider = self.provider.get_mut();
        if !provider.background_support().supports(action.name()) {
            return Err(FailureCode::UnsupportedEnvironment.into());
        }
        let _control = if control {
            Some(run.store.control_slot().begin(&cmd.command_id)?)
        } else {
            None
        };
        // An element this broker did not hand out under this application is refused before
        // anything is asked of the provider or an approval is used.
        let recorded = match action.element() {
            Some((window, id)) => Some(
                self.elements
                    .get(&cmd.resource, window, id, run.now)
                    .ok_or(RunError::Refused(FailureCode::TargetUnavailable))?,
            ),
            None => None,
        };
        let provider = self.provider.get_mut();
        provider.preflight_elements(&app).map_err(refusal)?;
        // A window that cannot be pictured is refused before the person is asked anything.
        let bound = match &action {
            ElementAction::Capture { window, .. } => {
                Some(provider.bind_window(&app, window).map_err(refusal)?)
            }
            _ => None,
        };
        if control && provider.person_using(&app) {
            return Err(FailureCode::Busy.into());
        }
        // Under a grant of one application, its rules apply as they stand.
        let rules = AppRules::for_command(
            run.policy,
            cmd,
            &DesktopAction::OpenApp { app: app.clone() },
            |apps| provider.app_aliases(apps),
        );
        let pass = run.store.decide(
            rules.policy.as_ref(),
            &PolicyRequest {
                command_id: cmd.command_id.clone(),
                workspace: cmd.tenant_id.clone(),
                agent: cmd.agent_id.clone(),
                device: cmd.device_id.clone(),
                resource: cmd.resource.clone(),
                action: cmd.action.clone(),
                risk: combine_risk(run.gateway_risk, action.risk_floor()),
                params_digest: params_digest(&cmd.args),
                within_session_grant: run.within_session_grant,
            },
            &run.admission,
            run.approval,
            run.now,
        )?;
        let cell = &self.provider;
        let resolver = Elements {
            desktop: Desktop(cell),
            app: &app,
        };
        ctx.target = resolver.resolve(&cmd.target_id);
        ctx.now_ms = run.clock.now_ms();
        let deadline = cmd.local_deadline_ms(ctx.received_at_ms);
        // Before and after a picture: the lanes still run and the deadline has not passed.
        let keep_going = || {
            run.store.lanes_running(cmd, &run.admission)?;
            if run.clock.now_ms() > deadline {
                return Err(FailureCode::DeadlineExceeded);
            }
            Ok(())
        };
        let outcome = execute_guarded(run.store, pass, &resolver, cmd, &ctx, |_grant| {
            let provider = &mut *cell.borrow_mut();
            if control && provider.person_using(&app) {
                return Err(FailureCode::Busy.into());
            }
            if let (
                ElementAction::Capture {
                    window,
                    max_width,
                    format,
                },
                Some(bound),
            ) = (&action, bound)
            {
                let shot = PictureRequest {
                    app: &app,
                    window,
                    bound,
                    max_width: *max_width,
                    format: *format,
                };
                return picture(provider, &shot, &keep_going)
                    .map(|p| ElementOutcome::Pictured(window.clone(), p));
            }
            perform_element(provider, &app, &action, recorded.as_ref())
        })?;
        match outcome? {
            ElementOutcome::Done => Ok(ActionOutput::Done),
            ElementOutcome::Pictured(window, picture) => {
                Ok(ActionOutput::WindowPicture { window, picture })
            }
            ElementOutcome::Read(node) => {
                let id = self.record_element(&cmd.resource, &node, run.now)?;
                Ok(ActionOutput::Element(ElementView::of(id, &node)))
            }
            ElementOutcome::Found(nodes, truncated) => {
                let elements = nodes
                    .iter()
                    .map(|node| {
                        let id = self.record_element(&cmd.resource, node, run.now)?;
                        Ok(ElementView::of(id, node))
                    })
                    .collect::<Result<_, RunError>>()?;
                Ok(ActionOutput::Elements {
                    elements,
                    truncated,
                })
            }
        }
    }

    /// What the element `element_id` of the application `resource` names is, read from the
    /// element now, for the person who is asked to approve an action on it. Refused when
    /// this broker did not hand the id out under that application, when the element is gone
    /// or no longer what was found, when it is a secure field, or when the provider cannot
    /// read it now: the person is never asked to approve what cannot be named. Nothing is
    /// sent anywhere and nothing is acted on.
    pub fn element_target(
        &mut self,
        resource: &ResourceRef,
        element_id: &str,
        now_ms: u64,
    ) -> Result<ElementTarget, FailureCode> {
        let app = resource
            .as_str()
            .strip_prefix("app:")
            .and_then(|a| AppId::new(a).ok())
            .ok_or(FailureCode::InvalidCommand)?;
        let provider = self.provider.get_mut();
        if !provider.background_support().supports("elements.read") {
            return Err(FailureCode::UnsupportedEnvironment);
        }
        let recorded = self
            .elements
            .named(resource, element_id, now_ms)
            .ok_or(FailureCode::TargetUnavailable)?;
        provider.preflight_elements(&app).map_err(|e| e.code())?;
        let node = provider
            .read_element(&app, &recorded.handle)
            .map_err(|e| e.code())?;
        if !recorded.still(&node) || !window_of(provider, &node.window, &app) {
            return Err(FailureCode::TargetUnavailable);
        }
        if node.secure {
            return Err(FailureCode::SecureInput);
        }
        Ok(ElementTarget::of(&node))
    }

    /// The broker's id for `node`. It comes from the OS's secure random source; without one
    /// the element cannot be named, and reading it had no effect.
    fn record_element(
        &mut self,
        resource: &ResourceRef,
        node: &ElementNode,
        now: u64,
    ) -> Result<String, RunError> {
        self.elements
            .record(resource, node, now)
            .ok_or(RunError::Refused(FailureCode::ProviderFailed))
    }

    /// The rest of [`Self::run`] for a folder command, admitted and enabled: the action
    /// table and mode; that the session has folder access; the control slot for a write;
    /// local policy with the stricter of the Gateway's risk and the local floor, over the
    /// digest of the command's `args`; and then, immediately before the effect, the lanes
    /// again, the pass and any approval for these exact `args`, the full grant recheck and
    /// the folder resolving as the folder the person picked. A folder command presses no
    /// input, so takeover and held input do not apply.
    fn run_folder(
        &mut self,
        cmd: &CommandEnvelope,
        mut ctx: AuthorityContext,
        run: GuardedRun<'_>,
    ) -> Result<ActionOutput, RunError> {
        let action = check_files_command(cmd)?;
        let folders = self
            .folders
            .as_deref()
            .ok_or(RunError::Refused(FailureCode::UnsupportedEnvironment))?;
        let _control = match action.access() {
            Access::Control => Some(run.store.control_slot().begin(&cmd.command_id)?),
            Access::Observe => None,
        };
        let pass = run.store.decide(
            run.policy,
            &PolicyRequest {
                command_id: cmd.command_id.clone(),
                workspace: cmd.tenant_id.clone(),
                agent: cmd.agent_id.clone(),
                device: cmd.device_id.clone(),
                resource: cmd.resource.clone(),
                action: cmd.action.clone(),
                risk: combine_risk(run.gateway_risk, action.risk_floor()),
                params_digest: params_digest(&cmd.args),
                within_session_grant: run.within_session_grant,
            },
            &run.admission,
            run.approval,
            run.now,
        )?;
        ctx.target = folders.resolve(&cmd.target_id);
        ctx.now_ms = run.clock.now_ms();
        let resolver = Folders(folders);
        let outcome = execute_guarded(run.store, pass, &resolver, cmd, &ctx, |_grant| {
            folders.perform(&cmd.resource, &action)
        })?;
        let output = outcome.map_err(provider_failure)?;
        // The provider must answer the action it was given; anything else is a fault after
        // it ran.
        let matches = matches!(
            (&action, &output),
            (
                crate::FilesAction::List { .. },
                ActionOutput::FolderEntries { .. }
            ) | (
                crate::FilesAction::Read { .. },
                ActionOutput::FileContent { .. }
            ) | (
                crate::FilesAction::Write { .. },
                ActionOutput::Written { .. }
            )
        );
        if !matches {
            return Err(match action.access() {
                Access::Observe => RunError::Refused(FailureCode::ProviderFailed),
                Access::Control => RunError::OutcomeUnknown,
            });
        }
        Ok(output)
    }
}

/// Whether the person has taken over: they used the mouse or keyboard, `idle_ms` ago, after
/// this session's last input. While the provider cannot tell, they may be using it unseen,
/// so if they were promised that this pauses the agent, it counts as if they had.
fn taken_over(
    idle_ms: Option<u64>,
    now_ms: u64,
    last_input_ms: Option<u64>,
    promised: bool,
) -> bool {
    match idle_ms {
        None => promised,
        Some(idle) => last_input_ms.is_some_and(|last| now_ms.saturating_sub(idle) > last),
    }
}

/// How long the person must have left the mouse and keyboard alone before the first input
/// after they handed over control.
const STILL_MS: u64 = 1_000;

/// Whether the person is still using the mouse or keyboard before this session's first input
/// since they handed over control, so that input could land in the middle of theirs. It is
/// no takeover, since what they do then may still be part of handing over: the input is
/// refused as retryable and nothing pauses.
fn still_active(idle_ms: Option<u64>, last_input_ms: Option<u64>) -> bool {
    last_input_ms.is_none() && idle_ms.is_some_and(|idle| idle < STILL_MS)
}

/// What a folder or element command's run carries from its admission to its effect.
struct GuardedRun<'a> {
    store: &'a GrantStore,
    policy: &'a Policy,
    approval: Option<&'a Approval>,
    gateway_risk: Risk,
    within_session_grant: bool,
    admission: Admission,
    clock: &'a Clock,
    now: u64,
}

/// Folder access as the broker's [`ResolveTarget`].
struct Folders<'a>(&'a (dyn FolderProvider + Send));

impl ResolveTarget for Folders<'_> {
    fn resolve(&self, target: &TargetId) -> TargetState {
        self.0.resolve(target)
    }
}

/// What an element command's effect returns, before the elements get the broker's ids.
enum ElementOutcome {
    Found(Vec<ElementNode>, bool),
    Read(ElementNode),
    Pictured(WindowId, Picture),
    Done,
}

/// One `elements.capture`: the window of `app` to picture and its binding as preflight saw
/// it.
struct PictureRequest<'a> {
    app: &'a AppId,
    window: &'a WindowId,
    bound: WindowBinding,
    max_width: Option<u32>,
    format: ImageFormat,
}

/// Takes the picture `shot` asks for, kept only when the window is bound to the same
/// process and is still `app`'s both before and after it. A picture over
/// [`MAX_CAPTURE_IMAGE_BYTES`] is taken again as JPEG, lower in quality and then narrower,
/// as a capture is (see [`fit_capture`]).
fn picture<P: DesktopProvider>(
    provider: &mut P,
    shot: &PictureRequest<'_>,
    keep_going: &dyn Fn() -> Result<(), FailureCode>,
) -> Result<Picture, RunError> {
    let PictureRequest {
        app,
        window,
        bound,
        max_width,
        format,
    } = *shot;
    let same = |provider: &mut P| -> Result<(), RunError> {
        keep_going()?;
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

/// Whether `window` belongs to `app` right now.
fn window_of<P: DesktopProvider>(provider: &P, window: &WindowId, app: &AppId) -> bool {
    let Ok(target) = TargetId::new(format!("window:{}", window.as_str())) else {
        return false;
    };
    matches!(
        provider.resolve(&target).resolved,
        Resolved::Window { app_id } if app_id == app.as_str()
    )
}

/// Carries out an element action on `app`. An element is read again first and refused when
/// it is gone or changed, when a secure field would be pressed or written, or when it does
/// not accept the action now.
fn perform_element<P: DesktopProvider>(
    provider: &mut P,
    app: &AppId,
    action: &ElementAction,
    recorded: Option<&Recorded>,
) -> Result<ElementOutcome, RunError> {
    if let ElementAction::Find {
        window,
        role,
        name,
        limit,
    } = action
    {
        let query = ElementQuery {
            window: window.clone(),
            role: *role,
            name: name.clone(),
            limit: *limit,
        };
        let found = provider.find_elements(app, &query).map_err(refusal)?;
        let mut nodes = found.elements;
        // Nothing outside the application, or the window asked for, is handed out.
        nodes.retain(|n| {
            window.as_ref().map_or(true, |w| n.window == *w) && window_of(provider, &n.window, app)
        });
        let truncated = found.truncated || nodes.len() > *limit;
        nodes.truncate(*limit);
        return Ok(ElementOutcome::Found(nodes, truncated));
    }
    let gone = RunError::Refused(FailureCode::TargetUnavailable);
    let recorded = recorded.ok_or(gone)?;
    let node = provider
        .read_element(app, &recorded.handle)
        .map_err(refusal)?;
    if !recorded.still(&node) || !window_of(provider, &node.window, app) {
        return Err(gone);
    }
    let effect = match action {
        ElementAction::Read { .. } => return Ok(ElementOutcome::Read(node)),
        _ if node.secure => return Err(FailureCode::SecureInput.into()),
        ElementAction::Press { .. } if node.enabled && node.press => {
            provider.press_element(app, &recorded.handle)
        }
        ElementAction::SetValue { value, .. } if node.enabled && node.set_value => {
            provider.set_element_value(app, &recorded.handle, value)
        }
        _ => return Err(gone),
    };
    effect.map_err(provider_failure)?;
    Ok(ElementOutcome::Done)
}

/// Performs `action` and then releases anything the provider may still hold. A capture
/// over the size limit is fitted with [`fit_capture`], checking `keep_going` before each
/// recapture.
fn perform<P: DesktopProvider>(
    provider: &mut P,
    action: &DesktopAction,
    points: &[crate::capture::OsPoint],
    focus: &FocusConstraint,
    keep_going: &dyn Fn() -> Result<(), FailureCode>,
) -> Result<ActionOutput, RunError> {
    let result = provider
        .perform(action, points, focus)
        .map_err(provider_failure)
        .and_then(|output| match output {
            ActionOutput::Frame(frame) => {
                fit_capture(provider, action, frame, keep_going).map(ActionOutput::Frame)
            }
            other => Ok(other),
        });
    provider.release_all();
    result
}

/// JPEG qualities tried, at each width, for a capture over the size limit.
const JPEG_QUALITIES: [u8; 3] = [80, 60, 40];
/// Widths tried: the capture's own, then half of it, then a quarter.
const CAPTURE_ROUNDS: u32 = 3;
/// The most recaptures one command makes: every quality at every width.
pub(crate) const MAX_RECAPTURES: usize = JPEG_QUALITIES.len() * CAPTURE_ROUNDS as usize;
/// The narrowest capture tried before giving up.
const MIN_CAPTURE_WIDTH: u32 = 160;

fn fits(frame: &Frame) -> bool {
    (1..=MAX_CAPTURE_IMAGE_BYTES).contains(&frame.data.len())
}

/// Keeps a capture within [`MAX_CAPTURE_IMAGE_BYTES`], which the Gateway enforces: an
/// image over it is captured again as JPEG at qualities 80, 60 and 40, at its own width,
/// then half and a quarter of it, never narrower than [`MIN_CAPTURE_WIDTH`]: at most
/// [`MAX_RECAPTURES`] recaptures. Before each one, and before returning one that fits,
/// `keep_going` must pass: a stop, pause or
/// passed deadline ends the ladder at once with its own code. A capture that still does not
/// fit fails with `provider_failed` instead of a result the Gateway would refuse. The frame
/// returned is the one recorded, so its transform matches the image actually sent.
fn fit_capture<P: DesktopProvider>(
    provider: &mut P,
    action: &DesktopAction,
    first: Frame,
    keep_going: &dyn Fn() -> Result<(), FailureCode>,
) -> Result<Frame, RunError> {
    if fits(&first) {
        return Ok(first);
    }
    for attempt in 0..MAX_RECAPTURES {
        // Halve the width once every quality has been tried at it.
        let width = first.transform.width >> (attempt / JPEG_QUALITIES.len());
        if width < MIN_CAPTURE_WIDTH {
            break;
        }
        keep_going()?;
        let quality = JPEG_QUALITIES[attempt % JPEG_QUALITIES.len()];
        let frame = provider
            .recapture(action, width, quality)
            .map_err(provider_failure)?;
        if fits(&frame) {
            // A stop or deadline that landed during this recapture still wins.
            keep_going()?;
            return Ok(frame);
        }
    }
    Err(refusal(ProviderError::CaptureTooLarge))
}

/// A provider error as the command's result: an unknown outcome when part of the action
/// may have happened, else a refusal with its code.
fn provider_failure(e: ProviderError) -> RunError {
    if e.effect_possible() {
        RunError::OutcomeUnknown
    } else {
        refusal(e)
    }
}

fn refusal(e: ProviderError) -> RunError {
    RunError::Refused(e.code())
}

impl<P: DesktopProvider> Drop for ControlSession<P> {
    fn drop(&mut self) {
        self.provider.get_mut().release_all();
    }
}
