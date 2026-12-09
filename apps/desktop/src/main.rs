mod commands;
mod fixture;
mod isolation;
mod navigation;
mod source;

#[cfg(not(test))]
use std::sync::Arc;

#[cfg(not(test))]
fn main() {
    let (verification_id, profile_root) =
        isolation::VerificationId::parse_launch_args(std::env::args_os().skip(1))
            .expect("fixture launch requires a verification token and disposable profile root");
    let _instance_guard = isolation::InstanceGuard::acquire(&verification_id)
        .expect("verification instance namespace must be exclusively owned");
    let data_directory = isolation::prepare_runtime_profile(&profile_root, &verification_id)
        .expect("a fresh isolated WebView data directory must be established");
    let coordinator = Arc::new(
        fixture::initialized_coordinator()
            .expect("controlled fixture scans must initialize successfully"),
    );

    let app = tauri::Builder::default()
        .manage(Arc::clone(&coordinator))
        .invoke_handler(tauri::generate_handler![
            commands::get_process_snapshot,
            commands::refresh_process_snapshot,
            commands::get_process_resource_aggregate
        ])
        .setup(move |app| {
            let windows = &app.config().app.windows;
            if windows.len() != 1 || windows[0].label != "main" || windows[0].create {
                return Err("fixture requires one manually created main window".into());
            }
            tauri::WebviewWindowBuilder::from_config(app.handle(), &windows[0])?
                .data_directory(data_directory)
                .on_navigation(navigation::allows_fixture_navigation)
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Tauri fixture application must initialize");
    let exit_code = app.run_return(|_, _| {});
    coordinator.shutdown_and_wait();
    drop(_instance_guard);

    if exit_code != 0 {
        std::process::exit(exit_code);
    }
}
