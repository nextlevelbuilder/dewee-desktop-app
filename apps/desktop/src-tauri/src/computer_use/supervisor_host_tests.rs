//! Keeping the computer awake, unenrolling this computer, pause and certificate pins.

use super::*;
use crate::computer_use::view::{KeepAwakeEnded, PausedBy};

const ACCOUNT: &str = "acct_lan";

impl Harness {
    fn held(&self) -> usize {
        self.power.held.load(Ordering::SeqCst)
    }

    async fn until_held(&self, holds: usize) {
        self.wait("the holds", |v| {
            self.held() == holds && v.keep_awake.is_some_and(|k| k.holding == (holds > 0))
        })
        .await;
    }

    async fn ended(&self, why: Option<KeepAwakeEnded>) {
        self.wait("keep awake ended", |v| {
            v.keep_awake.is_none() && v.keep_awake_ended == why && self.held() == 0
        })
        .await;
    }

    fn choose(&self, minutes: u32) {
        self.handle.send(Command::KeepAwake(Some(minutes)));
    }

    /// A broker with access live and the computer held awake for it.
    async fn awake(&mut self) -> FakeBroker {
        let broker = self.with_access().await;
        self.choose(60);
        self.until_held(1).await;
        broker
    }

    fn removals(&self) -> Vec<(String, String, String)> {
        self.server.lock().unwrap().unenrolled.clone()
    }

    async fn until_removed(&self) {
        self.wait("unenrolled", |_| {
            !self.removals().is_empty() && self.enrolments.to_remove(ACCOUNT, None).is_empty()
        })
        .await;
    }

    async fn settle(&self) {
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

fn this_computer() -> (String, String, String) {
    (ACCOUNT.into(), WORKSPACE.into(), DEVICE.into())
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_is_held_until_the_person_chooses_it() {
    let mut h = harness(Setup::default());
    let _broker = h.with_access().await;
    h.settle().await;
    assert_eq!(h.power.taken.load(Ordering::SeqCst), 0);
    assert_eq!(h.handle.view().keep_awake, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_time_that_is_not_offered_or_a_choice_while_not_running_is_ignored() {
    let mut h = harness(Setup::default());
    h.choose(60);
    h.settle().await;
    assert_eq!(h.handle.view().keep_awake, None);
    let _broker = h.with_access().await;
    for minutes in [0, 1, 61, u32::MAX] {
        h.choose(minutes);
    }
    h.settle().await;
    assert_eq!((h.handle.view().keep_awake, h.held()), (None, 0));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_choice_made_first_holds_once_an_agent_has_access_and_ends_with_it() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    h.wait("running", |v| v.status == Status::Running).await;
    h.choose(30);
    h.wait("chosen", |v| v.keep_awake.is_some()).await;
    h.settle().await;
    assert_eq!(h.held(), 0, "no agent has access");
    broker.send(state(Some("g-1"), false)).await;
    h.until_held(1).await;
    broker.send(state(None, false)).await;
    h.ended(None).await;
    // The next access is not held for: the choice was for that one.
    broker.send(state(Some("g-2"), false)).await;
    h.settle().await;
    assert_eq!((h.held(), h.power.taken.load(Ordering::SeqCst)), (0, 1));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_paused_agent_holds_nothing_until_it_resumes() {
    let mut h = harness(Setup::default());
    let mut broker = h.awake().await;
    let mut paused = state(Some("g-1"), false);
    paused["paused"] = json!(true);
    broker.send(paused).await;
    h.until_held(0).await;
    broker.send(state(Some("g-1"), false)).await;
    h.until_held(1).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_releases_at_once_and_a_resume_does_not_take_it_again() {
    let mut h = harness(Setup::default());
    let mut broker = h.awake().await;
    h.handle.send(Command::Stop);
    // Before the broker says it stopped.
    h.ended(None).await;
    broker.send(state(Some("g-1"), false)).await;
    h.settle().await;
    assert_eq!(h.held(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_brokers_own_stop_releases() {
    let mut h = harness(Setup::default());
    let mut broker = h.awake().await;
    broker.send(state(None, true)).await;
    h.ended(None).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_locked_screen_releases_and_says_so() {
    let mut h = harness(Setup::default());
    let _broker = h.awake().await;
    *h.power.locked.lock().unwrap() = Some(true);
    h.ended(Some(KeepAwakeEnded::Locked)).await;
    *h.power.locked.lock().unwrap() = Some(false);
    h.settle().await;
    assert_eq!(h.held(), 0, "not taken again after unlock");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_system_that_does_not_say_when_it_locks_is_never_held() {
    let mut h = harness(Setup::default());
    let _broker = h.with_access().await;
    *h.power.locked.lock().unwrap() = None;
    h.choose(60);
    h.ended(Some(KeepAwakeEnded::Unavailable)).await;
    assert_eq!(h.power.taken.load(Ordering::SeqCst), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_system_that_refuses_says_so() {
    let mut h = harness(Setup::default());
    let _broker = h.with_access().await;
    h.power.refuse.store(true, Ordering::SeqCst);
    h.choose(60);
    h.ended(Some(KeepAwakeEnded::Unavailable)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_chosen_time_ends_the_hold() {
    let mut h = harness(Setup {
        // 60 minutes of the chosen time are 1.2 s here.
        keep_awake_minute: Duration::from_millis(20),
        ..Setup::default()
    });
    let _broker = h.awake().await;
    h.ended(Some(KeepAwakeEnded::Expired)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_grant_past_its_expiry_is_not_held_for_though_the_broker_says_nothing() {
    let mut h = harness(Setup::default());
    let mut broker = h.awake().await;
    let mut ending = state(Some("g-1"), false);
    let at = u64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis(),
    )
    .unwrap();
    ending["active_grant"]["expires_at_ms"] = json!(at + 400);
    broker.send(ending).await;
    h.until_held(0).await;
    assert_eq!(h.power.taken.load(Ordering::SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lock_read_that_never_answers_releases() {
    let mut h = harness(Setup {
        lock_read_limit: Duration::from_millis(100),
        ..Setup::default()
    });
    let _broker = h.awake().await;
    h.power.silent.store(true, Ordering::SeqCst);
    h.ended(Some(KeepAwakeEnded::Unavailable)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_person_turns_it_off() {
    let mut h = harness(Setup::default());
    let _broker = h.awake().await;
    h.handle.send(Command::KeepAwake(None));
    h.ended(None).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn turning_computer_use_off_or_signing_out_releases() {
    let mut h = harness(Setup::default());
    let _broker = h.awake().await;
    h.opt_in(false).await;
    h.ended(None).await;

    let mut h = harness(Setup::default());
    let _broker = h.awake().await;
    h.server.lock().unwrap().session = None;
    h.ended(None).await;

    let mut h = harness(Setup::default());
    let _broker = h.awake().await;
    h.server.lock().unwrap().switch_on = false;
    h.ended(None).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_broker_that_ends_releases() {
    let mut h = harness(Setup::default());
    let broker = h.awake().await;
    drop(broker);
    h.ended(None).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn turning_the_opt_in_off_unenrols_this_computer() {
    let mut h = harness(Setup::default());
    let _broker = h.connected().await;
    assert!(h.removals().is_empty());
    h.opt_in(false).await;
    h.until_removed().await;
    assert_eq!(h.removals(), [this_computer()]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_switch_off_unenrols_nothing() {
    let mut h = harness(Setup::default());
    let _broker = h.connected().await;
    h.server.lock().unwrap().switch_on = false;
    h.wait("off", |v| v.status == Status::Off).await;
    h.settle().await;
    assert!(h.removals().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_removal_that_fails_is_tried_again() {
    let mut h = harness(Setup::default());
    let _broker = h.connected().await;
    h.server.lock().unwrap().unenroll_failure = Some(GatewayFailure::Unavailable {
        retry_after_ms: None,
    });
    h.opt_in(false).await;
    h.wait("tried twice", |_| h.removals().len() >= 2).await;
    assert_eq!(h.enrolments.to_remove(ACCOUNT, None).len(), 1, "still kept");
    h.server.lock().unwrap().unenroll_failure = None;
    h.until_removed().await;
    let asked = h.removals().len();
    h.settle().await;
    assert_eq!(h.removals().len(), asked, "nothing left to remove");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_removal_left_by_an_earlier_run_is_made_once_signed_in() {
    let h = harness(Setup {
        left_to_remove: vec![(ACCOUNT, WORKSPACE, DEVICE), ("acct_other", "ws_b", DEVICE)],
        ..Setup::default()
    });
    h.until_removed().await;
    // Another account's waits for its own sign-in.
    assert_eq!(h.removals(), [this_computer()]);
    assert_eq!(h.enrolments.to_remove("acct_other", None).len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn removing_this_computer_in_the_app_turns_the_opt_in_off_and_never_enrols_it_again() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    // The server closes the socket before it answers the removal.
    assert!(h.enrolments.removing(DEVICE));
    h.server.lock().unwrap().ticket_failure = Some(GatewayFailure::DeviceUnknown);
    broker.send(json!({"type": "need_ticket"})).await;
    h.wait("asked for a key", |_| h.server.lock().unwrap().tickets == 2)
        .await;
    h.settle().await;
    assert_eq!(h.server.lock().unwrap().enrolled_keys.len(), 1);
    h.handle.send(Command::DeviceRemoved {
        device_id: DEVICE.into(),
    });
    let view = h.wait("off", |v| v.removed_here).await;
    assert!(!view.opt_in);
    assert_eq!(view.status, Status::Off);
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    h.settle().await;
    assert_eq!(h.launches(), 1);
    assert!(h.removals().is_empty(), "the server already removed it");
    // Turning it on again is a new choice.
    h.server.lock().unwrap().ticket_failure = None;
    h.opt_in(true).await;
    h.wait("on", |v| !v.removed_here && v.opt_in).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_removal_in_the_app_that_failed_leaves_the_computer_connected() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    assert!(h.enrolments.removing(DEVICE));
    h.handle.send(Command::DeviceKept {
        device_id: DEVICE.into(),
    });
    assert_eq!(broker.recv().await["type"], "connect");
    let view = h.handle.view();
    assert!(view.opt_in && !view.removed_here);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_older_installation_of_the_open_workspace_is_removed_while_the_new_one_stays() {
    let mut h = harness(Setup::default());
    let old = "11111111-2222-4333-8444-555555555555";
    h.enrolments.record(ACCOUNT, WORKSPACE, old, true);
    let _broker = h.connected().await;
    h.wait("the old one removed", |_| !h.removals().is_empty())
        .await;
    h.settle().await;
    assert_eq!(
        h.removals(),
        [(ACCOUNT.to_string(), WORKSPACE.to_string(), old.to_string())]
    );
}

impl Harness {
    fn repin(&self, pins: &[&str]) {
        let mut server = self.server.lock().unwrap();
        server.pins = pins.iter().map(ToString::to_string).collect();
        server.pins_changed.send_replace(());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn pause_reaches_the_broker_releases_the_hold_and_says_who_paused() {
    let mut h = harness(Setup::default());
    let mut broker = h.awake().await;
    h.handle.send(Command::Pause);
    assert_eq!(broker.recv().await, json!({"type": "pause"}));
    let mut paused = state(Some("g-1"), false);
    paused["paused"] = json!(true);
    paused["paused_by"] = json!("person");
    broker.send(paused.clone()).await;
    h.wait("paused by the person", |v| {
        v.paused && v.paused_by == Some(PausedBy::Person)
    })
    .await;
    h.until_held(0).await;
    h.wait("the indicator says the person paused it", |_| {
        h.indicator
            .words()
            .is_some_and(|w| w.note.starts_with("You paused it."))
    })
    .await;
    h.handle.send(Command::Resume);
    loop {
        if broker.recv().await == json!({"type": "resume"}) {
            break;
        }
    }
    paused["paused_by"] = json!("takeover");
    broker.send(paused.clone()).await;
    h.wait("paused by taking over", |v| {
        v.paused_by == Some(PausedBy::Takeover)
    })
    .await;
    paused["paused_by"] = json!("something_new");
    broker.send(paused).await;
    h.wait("paused, by nobody known", |v| {
        v.paused && v.paused_by.is_none()
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_socket_is_pinned_as_its_server_is_and_follows_a_change() {
    let mut h = harness(Setup::default());
    h.repin(&["sha256/AAAA"]);
    let mut broker = h.switch_on().await;
    broker.start().await;
    broker
        .send(json!({"type": "public_key", "key": "ed25519:KEY="}))
        .await;
    let connect = broker.recv().await;
    assert_eq!(connect["type"], "connect");
    assert_eq!(connect["pins"], json!(["sha256/AAAA"]));
    // Another server's pins changing says nothing to this socket.
    h.repin(&["sha256/AAAA"]);
    assert!(broker.quiet().await);
    h.repin(&["sha256/BBBB"]);
    assert_eq!(
        broker.recv().await,
        json!({"type": "pins", "pins": ["sha256/BBBB"]})
    );
    h.repin(&[]);
    assert_eq!(broker.recv().await, json!({"type": "pins", "pins": []}));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_that_is_not_pinned_is_connected_without_pins() {
    let mut h = harness(Setup::default());
    let mut broker = h.switch_on().await;
    broker.start().await;
    broker
        .send(json!({"type": "public_key", "key": "ed25519:KEY="}))
        .await;
    let connect = broker.recv().await;
    assert_eq!(connect["type"], "connect");
    assert!(connect.get("pins").is_none(), "{connect}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_certificate_that_does_not_match_is_said_until_the_socket_is_back() {
    let mut h = harness(Setup::default());
    let mut broker = h.connected().await;
    let mut refused = state(None, false);
    refused["relay"] = json!("offline");
    refused["relay_refusal"] = json!("certificate_pin");
    broker.send(refused).await;
    h.wait("refused", |v| v.certificate_refused).await;
    broker.send(state(None, false)).await;
    h.wait("back", |v| !v.certificate_refused).await;
}
