//! The virtual screen: its own supervisor, gated by the desktop's, started afresh when its
//! access ends, and tied to the desktop's by stop, opt-in and held prompts.

use super::*;
use crate::computer_use::virtual_screen::{HeldPrompter, Link};

fn virtual_setup() -> Setup {
    Setup {
        screen: Screen::Virtual,
        ..Setup::default()
    }
}

/// The virtual screen turned on and let run, with its broker just started.
async fn let_run(h: &mut Harness) -> FakeBroker {
    h.opt_in(true).await;
    h.sync(Some(WORKSPACE));
    h.handle.send(Command::Gate(true));
    h.next_broker().await
}

/// A connected virtual broker with `g-1` live, whose indicator the person can see.
async fn with_access(h: &mut Harness) -> FakeBroker {
    let mut broker = let_run(h).await;
    broker.start().await;
    broker
        .send(json!({"type": "public_key", "key": "ed25519:KEY="}))
        .await;
    assert_eq!(broker.recv().await["type"], "connect");
    broker.send(state(Some("g-1"), false)).await;
    h.indicator_says("can use the virtual screen until").await;
    h.indicator.emit(Event::Seen(Seen::Yes));
    assert_eq!(broker.recv().await, told("g-1", 1, 1));
    broker
}

async fn settle() {
    tokio::time::sleep(Duration::from_millis(150)).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn it_runs_only_while_the_desktop_lets_it() {
    let mut h = harness(virtual_setup());
    h.opt_in(true).await;
    h.sync(Some(WORKSPACE));
    h.wait("switched on", |v| v.server_switch == ServerSwitch::On)
        .await;
    settle().await;
    assert_eq!(h.launches(), 0, "opted in, but not let run");
    assert_eq!(h.handle.view().status, Status::Off);

    h.handle.send(Command::Gate(true));
    let mut broker = h.next_broker().await;
    broker.start().await;
    h.handle.send(Command::Gate(false));
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    h.wait("off", |v| v.status == Status::Off).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn when_its_access_ends_the_broker_is_started_afresh() {
    let mut h = harness(virtual_setup());
    let mut broker = with_access(&mut h).await;
    broker.send(state(None, false)).await;
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    // The next waits for the old one's process to end: it holds the grant journal.
    settle().await;
    assert_eq!(h.launches(), 1);
    drop(broker);
    let mut next = h.next_broker().await;
    next.start().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_desktops_access_ending_leaves_its_broker_running() {
    let mut h = harness(Setup::default());
    let mut broker = h.with_access().await;
    broker.send(state(None, false)).await;
    h.indicator_hidden().await;
    assert!(broker.quiet().await);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_before_it_is_ready_reaches_it_once_it_is() {
    let mut h = harness(virtual_setup());
    let mut broker = let_run(&mut h).await;
    h.handle.send(Command::Stop);
    h.handle.send(Command::Pause);
    settle().await;
    broker.start().await;
    // A pause does not lift the stop.
    assert_eq!(broker.recv().await, json!({"type": "stop", "scope": "all"}));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_stays_when_ending_its_access_starts_the_broker_afresh() {
    let mut h = harness(virtual_setup());
    let mut broker = with_access(&mut h).await;
    h.handle.send(Command::Stop);
    assert_eq!(broker.recv().await, json!({"type": "stop", "scope": "all"}));
    // The stop revokes the grant, so the access ends and the screen is closed.
    broker.send(state(None, true)).await;
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    drop(broker);
    let mut next = h.next_broker().await;
    next.start().await;
    assert_eq!(next.recv().await, json!({"type": "stop", "scope": "all"}));
}

#[tokio::test(flavor = "multi_thread")]
async fn turning_it_off_and_on_again_does_not_lift_a_stop() {
    let mut h = harness(virtual_setup());
    let broker = let_run(&mut h).await;
    h.opt_in(false).await;
    drop(broker);
    // Stopped while no virtual broker runs, so no journal of its own holds the stop.
    h.handle.send(Command::Stop);
    h.opt_in(true).await;
    let mut next = h.next_broker().await;
    next.start().await;
    assert_eq!(next.recv().await, json!({"type": "stop", "scope": "all"}));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_of_the_desktop_before_its_broker_is_ready_is_not_lost() {
    let mut h = harness(Setup::default());
    let mut broker = h.switch_on().await;
    h.handle.send(Command::Stop);
    settle().await;
    broker.start().await;
    assert_eq!(broker.recv().await, json!({"type": "stop", "scope": "all"}));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pause_stays_over_a_broker_that_ended_until_the_person_resumes() {
    let mut h = harness(virtual_setup());
    let mut broker = with_access(&mut h).await;
    h.handle.send(Command::Pause);
    assert_eq!(broker.recv().await, json!({"type": "pause"}));
    broker.send(state(None, false)).await;
    assert_eq!(broker.recv().await, json!({"type": "shutdown"}));
    drop(broker);
    let mut next = h.next_broker().await;
    next.start().await;
    assert_eq!(next.recv().await, json!({"type": "pause"}));
    h.handle.send(Command::Resume);
    assert_eq!(next.recv().await, json!({"type": "resume"}));
    h.handle.send(Command::Gate(false));
    assert_eq!(next.recv().await, json!({"type": "shutdown"}));
    drop(next);
    h.handle.send(Command::Gate(true));
    let mut last = h.next_broker().await;
    last.start().await;
    assert!(last.quiet().await);
}

#[tokio::test(flavor = "multi_thread")]
async fn its_prompt_says_which_screen_and_what_it_does_not_protect() {
    let mut h = harness(virtual_setup());
    let mut broker = with_access(&mut h).await;
    broker.send(consent_request("req-1")).await;
    h.wait("the prompt", |_| {
        !h.prompter.shown.lock().unwrap().is_empty()
    })
    .await;
    let prompt = h.prompter.shown.lock().unwrap()[0].clone();
    assert_eq!(prompt.title, "Allow a virtual screen?");
    assert!(prompt.message.contains("separate from yours"));
    assert!(prompt.message.contains("It is not a security sandbox."));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_missing_x_server_is_said() {
    let mut h = harness(virtual_setup());
    let mut broker = let_run(&mut h).await;
    assert_eq!(broker.recv().await["type"], "hello");
    broker
        .send(
            json!({"type": "error", "code": "virtual_display_unavailable",
            "message": "virtual display unavailable"}),
        )
        .await;
    let view = h
        .wait("unavailable", |v| v.status == Status::Unavailable)
        .await;
    assert_eq!(view.unavailable, Some(Unavailable::VirtualDisplayMissing));
}

#[tokio::test(flavor = "multi_thread")]
async fn its_prompt_waits_until_the_desktop_presses_nothing() {
    let mut h = harness(Setup::default());
    let mut broker = h.with_access().await;
    let shown = Arc::new(FakePrompter::default());
    let prompter = HeldPrompter {
        inner: shown.clone(),
        desktop: h.handle.clone(),
    };
    let dismiss = prompter.ask(
        Prompt {
            title: "t".into(),
            message: "m".into(),
            allow: "a".into(),
            deny: "d".into(),
        },
        Box::new(|_| {}),
    );
    assert_eq!(broker.recv().await, json!({"type": "hold", "on": true}));
    settle().await;
    assert_eq!(shown.events(), Vec::<String>::new());
    broker.send(json!({"type": "held", "on": true})).await;
    h.wait("the prompt", |_| !shown.events().is_empty()).await;
    drop(dismiss);
    assert_eq!(shown.events(), ["show 1", "close 1"]);
    assert_eq!(broker.recv().await, json!({"type": "hold", "on": false}));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_prompt_closed_before_the_desktop_answered_never_shows() {
    let mut h = harness(Setup::default());
    let mut broker = h.with_access().await;
    let shown = Arc::new(FakePrompter::default());
    let prompter = HeldPrompter {
        inner: shown.clone(),
        desktop: h.handle.clone(),
    };
    let dismiss = prompter.ask(
        Prompt {
            title: "t".into(),
            message: "m".into(),
            allow: "a".into(),
            deny: "d".into(),
        },
        Box::new(|_| {}),
    );
    assert_eq!(broker.recv().await, json!({"type": "hold", "on": true}));
    drop(dismiss);
    assert_eq!(broker.recv().await, json!({"type": "hold", "on": false}));
    broker.send(json!({"type": "held", "on": true})).await;
    settle().await;
    assert_eq!(shown.events(), Vec::<String>::new());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_desktop_leads_it_stop_and_opt_out_included() {
    let mut desktop = harness(Setup::default());
    let mut screen = harness(virtual_setup());
    let views = Arc::new(Mutex::new(Vec::new()));
    let seen = views.clone();
    let link = Link::new(move |view: &ComputerUseView| seen.lock().unwrap().push(view.clone()));
    link.set_desktop(desktop.handle.clone());
    link.set_screen(screen.handle.clone());
    screen.opt_in(true).await;
    screen.sync(Some(WORKSPACE));

    let mut desktop_broker = desktop.with_access().await;
    desktop
        .wait("running", |v| v.status == Status::Running)
        .await;
    link.changed();
    let mut screen_broker = screen.next_broker().await;
    screen_broker.start().await;
    let merged = link.view().unwrap();
    assert!(merged.virtual_screen.unwrap().opt_in);

    // The global stop hotkey reaches only the desktop's broker.
    desktop_broker.send(state(None, true)).await;
    desktop.wait("stopped", |v| v.stopped).await;
    link.changed();
    assert_eq!(
        screen_broker.recv().await,
        json!({"type": "stop", "scope": "all"})
    );

    desktop.opt_in(false).await;
    desktop.wait("opted out", |v| !v.opt_in).await;
    link.changed();
    screen
        .wait("off with the desktop", |v| {
            !v.opt_in && v.status == Status::Off
        })
        .await;
    assert!(!views.lock().unwrap().is_empty());
}
