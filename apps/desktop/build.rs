fn main() {
    let windows = tauri_build::WindowsAttributes::new().window_icon_path("icons/procorbit.ico");
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&[
                "get_process_snapshot",
                "refresh_process_snapshot",
                "get_process_resource_aggregate",
            ]))
            .windows_attributes(windows),
    )
    .expect("Tauri fixture configuration and command allowlist must be valid");
}
