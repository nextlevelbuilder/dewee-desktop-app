fn main() {
    // Declaring the app commands makes them permission-gated: a window can call
    // a command only when its capability file grants `allow-<command>`.
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["open_external"])),
    )
    .expect("failed to run tauri build script");
}
