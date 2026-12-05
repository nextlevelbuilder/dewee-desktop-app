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
