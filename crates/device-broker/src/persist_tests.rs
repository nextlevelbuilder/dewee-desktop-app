//! Tests of the store's journal: what survives a restart, and what an unclean one refuses.

use crate::fixtures::{command, context, grant, resource, NOW};
use crate::grants::{ConsentScope, GrantError, GrantStore, MAX_GRANT_DURATION_MS};
use crate::journal::{JournalRecord, LoadError, LoadOutcome, MemoryJournal, StoreJournal};
use crate::policy::{
    Approval, ApproverKind, GovernanceMode, Policy, PolicyLayer, PolicyRequest, Risk,
    MAX_APPROVAL_LIFETIME_MS,
};
use crate::stop::LaneState;
use dewee_device_protocol::{params_digest, CommandId, FailureCode, GrantId, PrincipalId};
use std::sync::Arc;

/// A journal left by a run that shut down cleanly with nothing to keep.
fn clean_journal() -> Arc<MemoryJournal> {
    let journal = Arc::new(MemoryJournal::new());
    journal
        .replace(&[JournalRecord::Running, JournalRecord::CleanShutdown])
        .unwrap();
    journal
}

fn open(journal: &Arc<MemoryJournal>, now_ms: u64) -> (GrantStore, LoadOutcome) {
    GrantStore::open(journal.clone(), now_ms).unwrap()
}

/// A store opened cleanly on `journal`, holding the fixture grant.
fn granted(journal: &Arc<MemoryJournal>) -> GrantStore {
    let (mut s, outcome) = open(journal, NOW);
    assert_eq!(outcome, LoadOutcome::Clean);
    s.insert(grant(), &context()).unwrap();
    s
}

/// Shuts `s` down cleanly and opens the journal again at `now_ms`.
fn restart(mut s: GrantStore, journal: &Arc<MemoryJournal>, now_ms: u64) -> GrantStore {
    s.shutdown(now_ms).unwrap();
    drop(s);
    let (s, outcome) = open(journal, now_ms);
    assert_eq!(outcome, LoadOutcome::Clean);
    s
}

fn refused(r: Result<(), GrantError>) -> FailureCode {
    match r.unwrap_err() {
        GrantError::Refused(code) => code,
        other => panic!("not a refusal: {other:?}"),
    }
}

fn scope() -> ConsentScope {
    let g = grant();
    ConsentScope {
        agent: g.agent_id,
        session: g.session_id,
        resource: g.resource,
        mode: g.mode,
        actions: g.actions,
        max_ttl_ms: g.expires_at_ms - g.issued_at_ms,
    }
}

/// Inserts the fixture grant, renamed `id`, through a fresh consent.
fn insert_consented(s: &mut GrantStore, id: &str) -> Result<(), GrantError> {
    let window = s.consent_window().unwrap();
    let consent = s.mint_consent(&window, scope(), NOW).unwrap();
    let mut g = grant();
    g.grant_id = GrantId::new(id).unwrap();
    s.insert_consented(g, consent.as_str(), &context())
}

fn strict() -> Policy {
    Policy {
        epoch: 7,
        layers: vec![PolicyLayer {
            mode: Some(GovernanceMode::Strict),
            ..Default::default()
        }],
    }
}

fn request() -> PolicyRequest {
    let cmd = command();
    PolicyRequest {
        command_id: cmd.command_id,
        workspace: cmd.tenant_id,
        agent: cmd.agent_id,
        device: cmd.device_id,
        resource: cmd.resource,
        action: cmd.action,
        risk: Risk::High,
        params_digest: params_digest(&cmd.args),
        within_session_grant: false,
    }
}

fn approval(expires_at_ms: u64) -> Approval {
    let r = request();
    Approval {
        approver_id: PrincipalId::new("user-1").unwrap(),
        approver_kind: ApproverKind::Human,
        command_id: r.command_id,
        step_up: false,
        workspace: r.workspace,
        agent: r.agent,
        device: r.device,
        resource: r.resource,
        action: r.action,
        params_digest: r.params_digest,
        policy_epoch: 7,
        expires_at_ms,
    }
}

/// Decides the fixture command with `approval` at `now_ms`.
fn decide(s: &GrantStore, approval: &Approval, now_ms: u64) -> Result<(), FailureCode> {
    let admission = s.admit(&command())?;
    let mut r = request();
    r.command_id = approval.command_id.clone();
    s.decide(&strict(), &r, &admission, Some(approval), now_ms)
        .map(|_| ())
}

#[test]
fn revocations_fences_and_lanes_survive_a_clean_restart() {
    let journal = clean_journal();
    let mut s = granted(&journal);
    let cmd = command();
    let revoked = GrantId::new("grant-gone").unwrap();
    s.revoke(&revoked);
    assert_eq!(s.fence(&resource()), 1);
    s.session_lane(&cmd.session_id).unwrap().stop();
    s.agent_lane(&cmd.agent_id).unwrap().pause();
    s.device_lane().pause();

    let mut s = restart(s, &journal, NOW + 1);
    assert_eq!(s.generation(&resource()), 1);
    assert_eq!(
        s.session_lane(&cmd.session_id).unwrap().state(),
        LaneState::Stopped
    );
    assert_eq!(
        s.agent_lane(&cmd.agent_id).unwrap().state(),
        LaneState::Paused
    );
    assert!(s.resource_lane(&cmd.resource).is_none());
    assert_eq!(s.device_lane().state(), LaneState::Paused);
    let mut again = grant();
    again.grant_id = revoked;
    again.lease_generation = 1;
    assert_eq!(
        refused(s.insert(again, &context())),
        FailureCode::GrantRevoked
    );
    // Grants are not kept: the Gateway sends them again, and the stopped lane refuses.
    let mut g = grant();
    g.lease_generation = 1;
    s.insert(g, &context()).unwrap();
    assert_eq!(s.admit(&command()), Err(FailureCode::Paused));
    s.device_lane().resume();
    assert_eq!(s.admit(&command()), Err(FailureCode::Stopped));
}

#[test]
fn a_stop_recorded_before_a_crash_survives_it_and_the_load_is_unclean() {
    let journal = clean_journal();
    let s = granted(&journal);
    s.session_lane(&command().session_id).unwrap().stop();
    // The process dies without shutting down.
    drop(s);
    let (s, outcome) = open(&journal, NOW + 1);
    assert_eq!(outcome, LoadOutcome::NotShutDownCleanly);
    assert_eq!(
        s.session_lane(&command().session_id).unwrap().state(),
        LaneState::Stopped
    );
}

#[test]
fn a_crash_after_a_stop_and_before_its_write_accepts_only_consented_grants() {
    let journal = clean_journal();
    let s = granted(&journal);
    let used = approval(NOW + 60_000);
    // An approval used before the crash, with its record written.
    decide(&s, &used, NOW).unwrap();
    // The stop lands in memory; its record never reaches the disk.
    journal.fail_writes(true);
    s.session_lane(&command().session_id).unwrap().stop();
    drop(s);
    journal.fail_writes(false);

    let (mut s, outcome) = open(&journal, NOW + 1);
    assert_eq!(outcome, LoadOutcome::NotShutDownCleanly);
    assert!(outcome.is_unclean());
    // The stop is lost, so no grant from before the restart is accepted again.
    assert!(s.session_lane(&command().session_id).is_none());
    assert_eq!(
        refused(s.insert(grant(), &context())),
        FailureCode::GrantRevoked
    );
    // A grant the person consents to now is accepted, and runs.
    insert_consented(&mut s, "grant-new").unwrap();
    let mut cmd = command();
    cmd.grant_id = GrantId::new("grant-new").unwrap();
    assert!(s.admit(&cmd).is_ok());
    // Any approval that could have been used before the restart is refused, recorded
    // or not; one valid beyond that is not.
    assert_eq!(
        decide(&s, &used, NOW + 2),
        Err(FailureCode::ApprovalRequired)
    );
    let with_id = |id: &str, expires_at_ms| {
        let mut a = approval(expires_at_ms);
        a.command_id = CommandId::new(id).unwrap();
        a
    };
    let floor = NOW + 1 + MAX_APPROVAL_LIFETIME_MS;
    assert_eq!(
        decide(&s, &with_id("cmd-2", floor), NOW + 2),
        Err(FailureCode::ApprovalRequired)
    );
    decide(&s, &with_id("cmd-3", floor + 1), NOW + 2).unwrap();

    // The window outlives a clean restart, and ends once every older grant has expired.
    let mut s = restart(s, &journal, NOW + 3);
    let later = NOW + 1 + MAX_GRANT_DURATION_MS;
    let mut g = grant();
    g.issued_at_ms = later;
    g.expires_at_ms = later + 60_000;
    let mut ctx = context();
    ctx.now_ms = later - 1;
    assert_eq!(
        refused(s.insert(g.clone(), &ctx)),
        FailureCode::GrantRevoked
    );
    ctx.now_ms = later;
    s.insert(g, &ctx).unwrap();
}

#[test]
fn a_missing_or_corrupt_journal_is_unclean() {
    let missing = Arc::new(MemoryJournal::new());
    let (mut s, outcome) = open(&missing, NOW);
    assert_eq!(outcome, LoadOutcome::Missing);
    assert_eq!(
        refused(s.insert(grant(), &context())),
        FailureCode::GrantRevoked
    );
    // The first run marked the journal running, so it now loads as not shut down.
    drop(s);
    assert_eq!(open(&missing, NOW).1, LoadOutcome::NotShutDownCleanly);

    let corrupt = clean_journal();
    corrupt.corrupt_at(2);
    let (mut s, outcome) = open(&corrupt, NOW);
    assert_eq!(
        outcome,
        LoadOutcome::Corrupt(LoadError::Corrupt { line: 2 })
    );
    assert_eq!(
        refused(s.insert(grant(), &context())),
        FailureCode::GrantRevoked
    );
    // Opening rewrote it whole.
    s.shutdown(NOW).unwrap();
    assert_eq!(open(&corrupt, NOW).1, LoadOutcome::Clean);
}

#[test]
fn a_used_approval_stays_used_across_a_restart() {
    let journal = clean_journal();
    let s = granted(&journal);
    let a = approval(NOW + 60_000);
    decide(&s, &a, NOW).unwrap();
    assert_eq!(decide(&s, &a, NOW), Err(FailureCode::ApprovalRequired));
    let mut s = restart(s, &journal, NOW + 1);
    s.insert(grant(), &context()).unwrap();
    assert_eq!(decide(&s, &a, NOW + 1), Err(FailureCode::ApprovalRequired));
}

#[test]
fn an_approval_whose_use_cannot_be_recorded_is_not_used() {
    let journal = clean_journal();
    let mut s = granted(&journal);
    let a = approval(NOW + 60_000);
    journal.fail_writes(true);
    assert_eq!(
        decide(&s, &a, NOW),
        Err(FailureCode::BrokerStateUnavailable)
    );
    journal.fail_writes(false);
    s.compact(NOW).unwrap();
    decide(&s, &a, NOW).unwrap();
}

#[test]
fn a_failed_write_refuses_every_command_until_a_compaction() {
    let journal = clean_journal();
    let mut s = granted(&journal);
    journal.fail_writes(true);
    s.revoke(&GrantId::new("grant-other").unwrap());
    let unavailable = FailureCode::BrokerStateUnavailable;
    assert_eq!(s.admit(&command()), Err(unavailable));
    let mut g = grant();
    g.grant_id = GrantId::new("grant-2").unwrap();
    assert_eq!(refused(s.insert(g.clone(), &context())), unavailable);
    assert!(s.compact(NOW).is_err());
    assert_eq!(s.admit(&command()), Err(unavailable));
    journal.fail_writes(false);
    s.compact(NOW).unwrap();
    let admission = s.admit(&command()).unwrap();
    assert_eq!(s.lanes_running(&command(), &admission), Ok(()));
    s.insert(g, &context()).unwrap();
    // The revocation made while the journal failed was written by the compaction.
    let mut other = restart(s, &journal, NOW);
    let mut g = grant();
    g.grant_id = GrantId::new("grant-other").unwrap();
    assert_eq!(
        refused(other.insert(g, &context())),
        FailureCode::GrantRevoked
    );
}

#[test]
fn a_device_stop_revokes_and_fences_and_the_next_load_is_unclean() {
    let journal = clean_journal();
    let mut s = granted(&journal);
    s.stop_device();
    assert_eq!(s.generation(&resource()), 1);
    s.shutdown(NOW).unwrap();
    drop(s);
    let (mut s, outcome) = open(&journal, NOW + 1);
    assert_eq!(outcome, LoadOutcome::DeviceStopped);
    assert_eq!(s.device_lane().state(), LaneState::Running);
    assert_eq!(s.generation(&resource()), 1);
    let mut g = grant();
    g.lease_generation = 1;
    // The grant held at the stop is revoked; any other is accepted only with a consent.
    assert_eq!(
        refused(s.insert(g.clone(), &context())),
        FailureCode::GrantRevoked
    );
    g.grant_id = GrantId::new("grant-2").unwrap();
    assert_eq!(refused(s.insert(g, &context())), FailureCode::GrantRevoked);
}

#[test]
fn a_reopen_after_a_restart_revokes_the_old_grants_before_the_lane_runs() {
    let journal = clean_journal();
    let s = granted(&journal);
    s.session_lane(&command().session_id).unwrap().stop();
    let mut s = restart(s, &journal, NOW);
    // The Gateway sends the old grant again; the stopped lane holds it.
    s.insert(grant(), &context()).unwrap();
    assert_eq!(s.admit(&command()), Err(FailureCode::Stopped));
    // A consent given after the restart is later than the stop from before it.
    insert_consented(&mut s, "grant-new").unwrap();
    assert_eq!(
        s.session_lane(&command().session_id).unwrap().state(),
        LaneState::Running
    );
    // A crash right after the reopen keeps both the reopen and the revocation.
    drop(s);
    let (s, outcome) = open(&journal, NOW);
    assert_eq!(outcome, LoadOutcome::NotShutDownCleanly);
    assert!(s.session_lane(&command().session_id).is_none());
    assert!(journal.records().iter().any(|r| matches!(
        r,
        JournalRecord::Revoked { grant_id, .. } if grant_id.as_str() == "grant-1"
    )));
}

#[test]
fn expired_state_is_pruned_but_a_stopped_lane_waits_for_its_grants_and_handles() {
    let journal = clean_journal();
    let mut s = granted(&journal);
    let cmd = command();
    // A revoked held grant is kept until it expires; one never held for the longest
    // grant lifetime.
    s.revoke(&GrantId::new("grant-1").unwrap());
    s.revoke(&GrantId::new("grant-unknown").unwrap());
    s.session_lane(&cmd.session_id).unwrap().stop();
    let held = Arc::clone(s.agent_lane(&cmd.agent_id).unwrap());
    held.stop();
    let revoked_ids = |j: &MemoryJournal| {
        j.records()
            .iter()
            .filter_map(|r| match r {
                JournalRecord::Revoked { grant_id, .. } => Some(grant_id.as_str().to_string()),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    s.compact(NOW + 60_000).unwrap();
    assert_eq!(revoked_ids(&journal), ["grant-unknown"]);
    let late = NOW + 60_000 + MAX_GRANT_DURATION_MS;
    s.compact(late - 1).unwrap();
    assert!(s.session_lane(&cmd.session_id).is_some());
    s.compact(late).unwrap();
    assert!(revoked_ids(&journal).is_empty());
    // The session lane is gone; the agent lane stays while someone holds its handle.
    assert!(s.session_lane(&cmd.session_id).is_none());
    assert!(s.agent_lane(&cmd.agent_id).is_some());
    drop(held);
    s.compact(late).unwrap();
    assert!(s.agent_lane(&cmd.agent_id).is_none());
}

#[test]
fn a_stopped_lane_is_kept_while_a_grant_held_on_it_can_be_sent_again() {
    let journal = clean_journal();
    let mut s = granted(&journal);
    let cmd = command();
    s.session_lane(&cmd.session_id).unwrap().stop();
    s.compact(NOW).unwrap();
    // A grant accepted on the stopped lane long after the stop.
    let at = NOW + MAX_GRANT_DURATION_MS - 1;
    let mut g = grant();
    g.grant_id = GrantId::new("grant-late").unwrap();
    g.issued_at_ms = at;
    g.expires_at_ms = at + 60_000;
    let mut ctx = context();
    ctx.now_ms = at;
    s.insert(g, &ctx).unwrap();
    // A restart forgets the grant, but not how long the lane must stay stopped.
    let mut s = restart(s, &journal, at);
    s.compact(at + 59_999).unwrap();
    assert_eq!(
        s.session_lane(&cmd.session_id).unwrap().state(),
        LaneState::Stopped
    );
    s.compact(at + 60_000).unwrap();
    assert!(s.session_lane(&cmd.session_id).is_none());
}

/// A journal whose replace, once armed, lets another thread stop `lane` and waits until
/// the stop has landed in memory before it writes.
#[derive(Debug, Default)]
struct GatedJournal {
    inner: MemoryJournal,
    lane: std::sync::Mutex<Option<Arc<crate::stop::StopLane>>>,
    go: std::sync::Mutex<Option<std::sync::mpsc::Sender<()>>>,
}

impl StoreJournal for GatedJournal {
    fn load(&self) -> Result<Vec<JournalRecord>, LoadError> {
        self.inner.load()
    }

    fn append(&self, record: &JournalRecord) -> Result<(), crate::journal::JournalError> {
        self.inner.append(record)
    }

    fn replace(&self, records: &[JournalRecord]) -> Result<(), crate::journal::JournalError> {
        if let Some(go) = self.go.lock().unwrap().take() {
            go.send(()).unwrap();
            let lane = self.lane.lock().unwrap().clone().unwrap();
            while lane.state() != LaneState::Stopped {
                std::thread::yield_now();
            }
        }
        self.inner.replace(records)
    }
}

#[test]
fn a_stop_that_lands_during_a_compaction_is_not_erased_by_it() {
    let journal = Arc::new(GatedJournal::default());
    journal
        .inner
        .replace(&[JournalRecord::Running, JournalRecord::CleanShutdown])
        .unwrap();
    let (mut s, _) = GrantStore::open(journal.clone(), NOW).unwrap();
    s.insert(grant(), &context()).unwrap();
    let lane = Arc::clone(s.session_lane(&command().session_id).unwrap());
    *journal.lane.lock().unwrap() = Some(Arc::clone(&lane));
    let (go, wait) = std::sync::mpsc::channel();
    *journal.go.lock().unwrap() = Some(go);
    let stopper = std::thread::spawn(move || {
        wait.recv().unwrap();
        lane.stop();
    });
    // The snapshot is taken before the stop; the stop's record must still come after it.
    s.compact(NOW).unwrap();
    stopper.join().unwrap();
    drop(s);
    let (s, _) = GrantStore::open(journal, NOW).unwrap();
    assert_eq!(
        s.session_lane(&command().session_id).unwrap().state(),
        LaneState::Stopped
    );
}
