//! Tests of the store's journal: what survives a restart, and what an unclean one refuses.

use crate::fixtures::{command, context, grant, resource, NOW};
use crate::grants::{ConsentError, GrantError, GrantStore, MAX_GRANT_DURATION_MS};
use crate::journal::{
    JournalRecord, LoadError, LoadOutcome, MemoryJournal, PersistedLane, StoreJournal,
};
use crate::policy::{
    Approval, ApproverKind, GovernanceMode, Policy, PolicyLayer, PolicyRequest, Risk,
    MAX_APPROVAL_LIFETIME_MS,
};
use crate::stop::LaneState;
use dewee_device_protocol::{
    params_digest, CommandId, FailureCode, GrantId, PrincipalId, MAX_DEADLINE_WINDOW_MS,
};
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

/// A store opened cleanly on `journal`, holding the fixture grant, and the consent it was
/// created from.
fn granted(journal: &Arc<MemoryJournal>) -> (GrantStore, String) {
    let (mut s, outcome) = open(journal, NOW);
    assert_eq!(outcome, LoadOutcome::Clean);
    let consent = consent(&mut s, "grant-1");
    s.insert(grant(), &consent, &context()).unwrap();
    (s, consent)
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

/// Asserts that the grant was refused for its consent: unknown, expired or used.
fn consent_refused(r: Result<(), GrantError>) {
    assert_eq!(
        r,
        Err(GrantError::Invalid("consent unknown, expired or used"))
    );
}

/// The fixture grant, renamed `id`.
fn named(id: &str) -> crate::grants::Grant {
    let mut g = grant();
    g.grant_id = GrantId::new(id).unwrap();
    g
}

/// A consent minted now for the fixture grant renamed `id`.
fn consent(s: &mut GrantStore, id: &str) -> String {
    s.consent_for(&named(id), NOW).unwrap().as_str().to_string()
}

/// Inserts the fixture grant, renamed `id`, through a fresh consent.
fn insert_consented(s: &mut GrantStore, id: &str) -> Result<(), GrantError> {
    let consent = consent(s, id);
    s.insert(named(id), &consent, &context())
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
    let (mut s, consent) = granted(&journal);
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
    let mut again = named("grant-gone");
    again.lease_generation = 1;
    assert_eq!(
        refused(s.insert_fresh(again, &context())),
        FailureCode::GrantRevoked
    );
    // Grants are not kept: the Gateway sends the old one again, with its consent, and the
    // stop that came after that consent refuses it.
    let mut g = grant();
    g.lease_generation = 1;
    assert_eq!(
        refused(s.insert(g, &consent, &context())),
        FailureCode::Stopped
    );
}

#[test]
fn consents_survive_a_clean_restart_and_a_used_one_serves_only_its_grant() {
    let journal = clean_journal();
    let (mut s, used) = granted(&journal);
    let unused = consent(&mut s, "grant-2");
    let mut s = restart(s, &journal, NOW + 1);
    let mut ctx = context();
    ctx.now_ms = NOW + 1;
    // The Gateway sends the grant again after the restart, with the consent it used.
    s.insert(grant(), &used, &ctx).unwrap();
    assert!(s.admit(&command()).is_ok());
    consent_refused(s.insert(named("grant-3"), &used, &ctx));
    // A consent minted before the restart and not yet used can still be used, once.
    s.insert(named("grant-2"), &unused, &ctx).unwrap();
    consent_refused(s.insert(named("grant-3"), &unused, &ctx));
}

#[test]
fn a_crash_forgets_every_consent_so_no_grant_from_before_it_returns() {
    let journal = clean_journal();
    let (s, consent) = granted(&journal);
    s.session_lane(&command().session_id).unwrap().stop();
    // The process dies without shutting down.
    drop(s);
    let (mut s, outcome) = open(&journal, NOW + 1);
    assert_eq!(outcome, LoadOutcome::NotShutDownCleanly);
    consent_refused(s.insert(grant(), &consent, &context()));
    // With no consent from before the stop left, the stopped lane is forgotten.
    assert!(s.session_lane(&command().session_id).is_none());
    // A consent given now is accepted, and runs.
    insert_consented(&mut s, "grant-new").unwrap();
    let mut cmd = command();
    cmd.grant_id = GrantId::new("grant-new").unwrap();
    assert!(s.admit(&cmd).is_ok());
}

#[test]
fn a_crash_after_a_stop_and_before_its_write_accepts_only_consented_grants() {
    let journal = clean_journal();
    let (s, consent) = granted(&journal);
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
    // The stop is lost, and so is every consent, so no grant from before the restart is
    // accepted again.
    assert!(s.session_lane(&command().session_id).is_none());
    consent_refused(s.insert(grant(), &consent, &context()));
    // A grant the person consents to now is accepted, and runs.
    let new = self::consent(&mut s, "grant-new");
    s.insert(named("grant-new"), &new, &context()).unwrap();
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

    // The consent given after the crash outlives a clean restart, for its grant.
    let mut s = restart(s, &journal, NOW + 3);
    s.insert(named("grant-new"), &new, &context()).unwrap();
}

#[test]
fn a_missing_or_corrupt_journal_is_unclean() {
    let missing = Arc::new(MemoryJournal::new());
    let (s, outcome) = open(&missing, NOW);
    assert_eq!(outcome, LoadOutcome::Missing);
    // The first run marked the journal running, so it now loads as not shut down.
    drop(s);
    assert_eq!(open(&missing, NOW).1, LoadOutcome::NotShutDownCleanly);

    let corrupt = clean_journal();
    let (s, consent) = granted(&corrupt);
    let s = restart(s, &corrupt, NOW);
    drop(s);
    let before = corrupt.records();
    corrupt.corrupt_at(2);
    // A corrupt journal that cannot be set aside is not written over.
    corrupt.fail_writes(true);
    assert!(GrantStore::open(corrupt.clone(), NOW).is_err());
    assert!(corrupt.set_aside().is_empty());
    corrupt.fail_writes(false);
    let (mut s, outcome) = open(&corrupt, NOW);
    // It was kept, unchanged, before the new one was written.
    assert_eq!(corrupt.set_aside(), [(NOW, before)]);
    assert_eq!(
        outcome,
        LoadOutcome::Corrupt(LoadError::Corrupt { line: 2 })
    );
    // Nothing was read, the consent included.
    consent_refused(s.insert(grant(), &consent, &context()));
    // Opening rewrote it whole.
    s.shutdown(NOW).unwrap();
    assert_eq!(open(&corrupt, NOW).1, LoadOutcome::Clean);
}

#[test]
fn a_used_approval_stays_used_across_a_restart() {
    let journal = clean_journal();
    let (s, consent) = granted(&journal);
    let a = approval(NOW + 60_000);
    decide(&s, &a, NOW).unwrap();
    assert_eq!(decide(&s, &a, NOW), Err(FailureCode::ApprovalRequired));
    let mut s = restart(s, &journal, NOW + 1);
    s.insert(grant(), &consent, &context()).unwrap();
    assert_eq!(decide(&s, &a, NOW + 1), Err(FailureCode::ApprovalRequired));
}

#[test]
fn an_approval_whose_use_cannot_be_recorded_is_not_used() {
    let journal = clean_journal();
    let (mut s, _) = granted(&journal);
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
fn a_consent_that_cannot_be_recorded_is_not_minted() {
    let journal = clean_journal();
    let (mut s, _) = open(&journal, NOW);
    journal.fail_writes(true);
    assert_eq!(s.consent_for(&grant(), NOW), Err(ConsentError::NotRecorded));
    journal.fail_writes(false);
    s.compact(NOW).unwrap();
    assert!(!journal
        .records()
        .iter()
        .any(|r| matches!(r, JournalRecord::Consent { .. })));
}

#[test]
fn a_failed_write_refuses_every_command_until_a_compaction() {
    let journal = clean_journal();
    let (mut s, _) = granted(&journal);
    let second = consent(&mut s, "grant-2");
    journal.fail_writes(true);
    s.revoke(&GrantId::new("grant-other").unwrap());
    let unavailable = FailureCode::BrokerStateUnavailable;
    assert_eq!(s.admit(&command()), Err(unavailable));
    assert_eq!(
        refused(s.insert(named("grant-2"), &second, &context())),
        unavailable
    );
    assert!(s.compact(NOW).is_err());
    assert_eq!(s.admit(&command()), Err(unavailable));
    journal.fail_writes(false);
    s.compact(NOW).unwrap();
    let admission = s.admit(&command()).unwrap();
    assert_eq!(s.lanes_running(&command(), &admission), Ok(()));
    // The refused grant did not use its consent.
    s.insert(named("grant-2"), &second, &context()).unwrap();
    // The revocation made while the journal failed was written by the compaction.
    let mut other = restart(s, &journal, NOW);
    assert_eq!(
        refused(other.insert_fresh(named("grant-other"), &context())),
        FailureCode::GrantRevoked
    );
}

#[test]
fn a_device_stop_revokes_and_fences_and_the_next_load_is_unclean() {
    let journal = clean_journal();
    let (mut s, consent) = granted(&journal);
    // A consent minted before the device stop, for a grant that arrives after it.
    let early = self::consent(&mut s, "grant-2");
    s.stop_device();
    assert_eq!(s.generation(&resource()), 1);
    let mut g = named("grant-2");
    g.lease_generation = 1;
    assert_eq!(
        refused(s.insert(g.clone(), &early, &context())),
        FailureCode::Stopped
    );
    s.shutdown(NOW).unwrap();
    drop(s);
    // A restart is not a resume: the device is still stopped, however often it restarts.
    let (mut s, outcome) = open(&journal, NOW + 1);
    assert_eq!(outcome, LoadOutcome::DeviceStopped);
    assert_eq!(s.device_lane().state(), LaneState::Stopped);
    assert!(matches!(s.admit(&command()), Err(FailureCode::Stopped)));
    s.shutdown(NOW + 1).unwrap();
    drop(s);
    let (mut s, outcome) = GrantStore::open_resumed(journal.clone(), NOW + 1).unwrap();
    assert_eq!(outcome, LoadOutcome::DeviceStopped);
    assert_eq!(s.device_lane().state(), LaneState::Running);
    assert_eq!(s.generation(&resource()), 1);
    // The grant held at the stop is revoked, and every consent from before it is gone.
    let mut old = grant();
    old.lease_generation = 1;
    assert_eq!(
        refused(s.insert_fresh(old.clone(), &context())),
        FailureCode::GrantRevoked
    );
    consent_refused(s.insert(old, &consent, &context()));
    consent_refused(s.insert(g.clone(), &early, &context()));
    // A grant the person consents to again is accepted, and runs.
    s.insert_fresh(g, &context()).unwrap();
    let mut cmd = command();
    cmd.grant_id = GrantId::new("grant-2").unwrap();
    assert!(s.admit(&cmd).is_ok());
}

#[test]
fn a_grant_consented_before_a_stop_is_refused_after_any_restart_and_reopen() {
    let journal = clean_journal();
    let (mut s, consent) = granted(&journal);
    // Consented before the stop, sent by the Gateway only after it.
    let early = self::consent(&mut s, "grant-2");
    s.session_lane(&command().session_id).unwrap().stop();
    let mut s = restart(s, &journal, NOW);
    // The Gateway sends the old grant again; the stop came after its consent.
    assert_eq!(
        refused(s.insert(grant(), &consent, &context())),
        FailureCode::Stopped
    );
    assert_eq!(
        refused(s.insert(named("grant-2"), &early, &context())),
        FailureCode::Stopped
    );
    // A consent given after the restart is later than the stop, and reopens the lane.
    insert_consented(&mut s, "grant-new").unwrap();
    assert_eq!(
        s.session_lane(&command().session_id).unwrap().state(),
        LaneState::Running
    );
    // The lane runs again, but nothing consented before its stop does, in this run or
    // after a clean restart or a crash.
    for _ in 0..2 {
        assert_eq!(
            refused(s.insert(grant(), &consent, &context())),
            FailureCode::Stopped
        );
        assert_eq!(
            refused(s.insert(named("grant-2"), &early, &context())),
            FailureCode::Stopped
        );
        s = restart(s, &journal, NOW);
    }
    drop(s);
    let (mut s, outcome) = open(&journal, NOW);
    assert_eq!(outcome, LoadOutcome::NotShutDownCleanly);
    consent_refused(s.insert(grant(), &consent, &context()));
    consent_refused(s.insert(named("grant-2"), &early, &context()));
}

#[test]
fn an_expired_grant_answers_grant_expired_while_a_command_under_it_can_arrive() {
    let mut s = GrantStore::new();
    s.insert_fresh(grant(), &context()).unwrap();
    let expiry = grant().expires_at_ms;
    let mut ctx = context();
    ctx.now_ms = expiry + MAX_DEADLINE_WINDOW_MS - 1;
    s.compact(ctx.now_ms).unwrap();
    assert_eq!(
        s.check(&command(), &ctx).map(|_| ()),
        Err(FailureCode::GrantExpired)
    );
    ctx.now_ms += 1;
    s.compact(ctx.now_ms).unwrap();
    assert_eq!(
        s.check(&command(), &ctx).map(|_| ()),
        Err(FailureCode::GrantUnknown)
    );
}

#[test]
fn expired_state_is_pruned_but_a_stopped_lane_waits_for_its_consents_and_handles() {
    let journal = clean_journal();
    let (mut s, _) = granted(&journal);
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
    // The consent the revoked grant was created from is kept until that grant expires,
    // and the stopped lane with it.
    let expiry = grant().expires_at_ms;
    s.compact(expiry - 1).unwrap();
    assert!(s.session_lane(&cmd.session_id).is_some());
    s.compact(expiry).unwrap();
    assert_eq!(revoked_ids(&journal), ["grant-unknown"]);
    // The session lane is gone; the agent lane stays while someone holds its handle.
    assert!(s.session_lane(&cmd.session_id).is_none());
    assert!(s.agent_lane(&cmd.agent_id).is_some());
    drop(held);
    s.compact(expiry).unwrap();
    assert!(s.agent_lane(&cmd.agent_id).is_none());
    // The revocation of the grant never held counts from the first time seen after it.
    let late = expiry - 1 + MAX_GRANT_DURATION_MS;
    s.compact(late - 1).unwrap();
    assert_eq!(revoked_ids(&journal), ["grant-unknown"]);
    s.compact(late).unwrap();
    assert!(revoked_ids(&journal).is_empty());
}

#[test]
fn a_stopped_lane_is_kept_while_a_grant_is_held_on_it_or_an_older_consent_is_kept() {
    let journal = clean_journal();
    let (mut s, _) = granted(&journal);
    let cmd = command();
    let unused = consent(&mut s, "grant-2");
    s.session_lane(&cmd.session_id).unwrap().stop();
    // The held grant expires first; the unused consent later, and a restart keeps it.
    let expiry = grant().expires_at_ms + MAX_DEADLINE_WINDOW_MS;
    s.compact(expiry).unwrap();
    let mut s = restart(s, &journal, expiry);
    assert_eq!(
        s.session_lane(&cmd.session_id).unwrap().state(),
        LaneState::Stopped
    );
    assert!(journal.records().iter().any(|r| matches!(
        r,
        JournalRecord::Consent { consent_id, .. } if *consent_id == unused
    )));
    let consent_expiry = NOW + crate::grants::CONSENT_TTL_MS;
    s.compact(consent_expiry - 1).unwrap();
    assert!(s.session_lane(&cmd.session_id).is_some());
    s.compact(consent_expiry).unwrap();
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

    fn set_aside_corrupt(&self, now_ms: u64) -> Result<(), crate::journal::JournalError> {
        self.inner.set_aside_corrupt(now_ms)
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
    s.insert_fresh(grant(), &context()).unwrap();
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
    // The stop's record comes after the rewrite, so the next load sees it.
    let records = journal.inner.records();
    let rewrite = records
        .iter()
        .rposition(|r| matches!(r, JournalRecord::Running));
    let stopped = records.iter().rposition(|r| {
        matches!(
            r,
            JournalRecord::Lane {
                state: PersistedLane::Stopped,
                ..
            }
        )
    });
    assert!(stopped > rewrite, "{records:?}");
}

#[test]
fn an_unreadable_journal_fails_the_open_and_is_not_written_over() {
    let journal = clean_journal();
    let (s, consent) = granted(&journal);
    let mut s = restart(s, &journal, NOW);
    s.shutdown(NOW).unwrap();
    drop(s);
    let before = journal.records();
    journal.fail_loads(true);
    assert!(GrantStore::open(journal.clone(), NOW).is_err());
    assert_eq!(journal.records(), before);
    assert!(journal.set_aside().is_empty());
    // Once it reads again, nothing was lost: the load is clean and the consent kept.
    journal.fail_loads(false);
    let (mut s, outcome) = open(&journal, NOW);
    assert_eq!(outcome, LoadOutcome::Clean);
    s.insert(grant(), &consent, &context()).unwrap();
}

#[test]
fn a_grant_sent_again_keeps_the_expiry_it_was_first_accepted_with() {
    let journal = clean_journal();
    let (s, consent) = granted(&journal);
    let mut s = restart(s, &journal, NOW);
    let mut longer = grant();
    longer.expires_at_ms += 1;
    assert_eq!(
        s.insert(longer, &consent, &context()),
        Err(GrantError::IdReused)
    );
    let mut shorter = grant();
    shorter.expires_at_ms -= 1;
    assert_eq!(
        s.insert(shorter, &consent, &context()),
        Err(GrantError::IdReused)
    );
    s.insert(grant(), &consent, &context()).unwrap();
}

#[test]
fn the_approval_floor_counts_from_the_latest_time_seen_when_the_clock_stepped_back() {
    // The previous run saw a later time than the clock reads now, and did not shut down
    // cleanly.
    let ahead = 600_000;
    let journal = Arc::new(MemoryJournal::new());
    journal
        .replace(&[
            JournalRecord::Running,
            JournalRecord::ApprovalClock {
                latest_ms: NOW + ahead,
            },
        ])
        .unwrap();
    let (mut s, outcome) = open(&journal, NOW);
    assert_eq!(outcome, LoadOutcome::NotShutDownCleanly);
    insert_consented(&mut s, "grant-1").unwrap();
    let with_id = |id: &str, expires_at_ms| {
        let mut a = approval(expires_at_ms);
        a.command_id = CommandId::new(id).unwrap();
        a
    };
    let floor = NOW + ahead + MAX_APPROVAL_LIFETIME_MS;
    let at = NOW + ahead + 1;
    assert_eq!(
        decide(&s, &with_id("cmd-2", floor), at),
        Err(FailureCode::ApprovalRequired)
    );
    decide(&s, &with_id("cmd-3", floor + 1), at).unwrap();
}
