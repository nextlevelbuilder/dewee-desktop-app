fn main() {
    // As in the app: declaring the app commands makes them permission-gated, so a webview
    // can call one only when a capability grants `allow-<command>`.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&["auth_session", "lane4_post", "lane4_reply"]),
    ))
    .expect("failed to run tauri build script");
}
