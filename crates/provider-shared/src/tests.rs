use super::*;
use dewee_device_protocol::ResourceRef;

#[test]
fn an_unbundled_app_s_id_fits_the_contract_s_app_resource() {
    let id = unbundled_app_id(4242, 1_765_000_000).unwrap();
    assert_eq!(id.as_str(), "pid.4242.1765000000");
    assert!(ResourceRef::new(format!("app:{id}")).is_ok());
    // The same pid launched later is another app.
    assert_ne!(unbundled_app_id(4242, 1_765_000_001), Some(id));
}

#[test]
fn a_bundle_id_never_passes_for_a_generated_id() {
    let id = |b: Option<&str>| app_id(b, 7, || Some(9)).unwrap();
    assert_eq!(
        id(Some("com.example.editor")).as_str(),
        "com.example.editor"
    );
    for bundle in [
        None,
        Some("pid.7.9"),
        Some("PID.1.2"),
        Some("Pid.x"),
        Some("bad id"),
    ] {
        assert_eq!(id(bundle).as_str(), "pid.7.9", "{bundle:?}");
        assert!(is_unbundled(&id(bundle)));
    }
    assert!(!is_unbundled(&id(Some("pidgin.app"))));
}

#[test]
fn a_generated_id_needs_the_process_start_time_and_a_real_pid() {
    // A bundle id needs neither.
    let bundled = app_id(Some("com.example.editor"), -1, || panic!("not asked"));
    assert_eq!(bundled.unwrap().as_str(), "com.example.editor");
    assert_eq!(app_id(None, 7, || None), None);
    assert_eq!(app_id(None, -1, || Some(9)), None);
    assert_eq!(app_id(None, 0, || Some(9)), None);
}

#[test]
fn a_pointer_hit_under_a_window_constraint_needs_that_window_and_a_known_owner() {
    let id = WindowId::new("42").unwrap();
    let app = AppId::new("com.example.editor").unwrap();
    let hit = |id: &str, app: Option<&AppId>| StackedWindow {
        id: WindowId::new(id).unwrap(),
        app: app.cloned(),
        bounds: Bounds {
            x: 0,
            y: 0,
            width: 10,
            height: 10,
        },
    };
    let on_window = FocusConstraint::Window(id);
    // The constrained window with a known owner is allowed.
    assert!(hit_allowed(&on_window, Some(&hit("42", Some(&app)))));
    // The constrained window whose owner cannot be identified is refused.
    assert!(!hit_allowed(&on_window, Some(&hit("42", None))));
    // Another window, or nothing, is refused.
    assert!(!hit_allowed(&on_window, Some(&hit("43", Some(&app)))));
    assert!(!hit_allowed(&on_window, None));
    // The whole computer allows any of them.
    assert!(hit_allowed(
        &FocusConstraint::Device,
        Some(&hit("42", None))
    ));
    assert!(hit_allowed(&FocusConstraint::Device, None));
}

#[test]
fn the_own_processes_are_this_broker_and_its_app() {
    let own = OwnProcesses::of_this_process();
    assert!(own.contains(std::process::id() as i32));
    #[cfg(unix)]
    assert!(own.contains(std::os::unix::process::parent_id() as i32));
    let listed = OwnProcesses::new(&[0, 1, 42]);
    assert!(listed.contains(42));
    assert!(!listed.contains(1) && !listed.contains(0) && !listed.contains(43));
}
