fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "desktop_reply",
        "desktop_action",
        "desktop_snapshot",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("Tauri desktop build configuration is invalid");
}
