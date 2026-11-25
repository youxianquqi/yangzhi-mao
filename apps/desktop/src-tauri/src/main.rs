#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backend;
mod commands;
mod positioning;
mod tray;
mod windows;

use backend::Backend;
use std::sync::Mutex;
use tauri::{Manager, RunEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

fn main() {
    let safe_mode = std::env::args_os().any(|arg| arg == "--safe-mode")
        || std::env::var_os("SAFE_MODE").is_some_and(|value| value == "1");
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            commands::desktop_action,
            commands::desktop_reply,
            commands::desktop_snapshot,
        ])
        .setup(move |app| {
            let backend = Backend::start(app.handle(), safe_mode)?;
            let port = backend.port();
            app.manage(Mutex::new(backend));
            let shortcut = tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _, event| {
                    if event.state() == ShortcutState::Pressed {
                        let _ = windows::toggle_mini(app);
                    }
                })
                .build();
            let registered = app.handle().plugin(shortcut).is_ok()
                && app.global_shortcut().register("Alt+Space").is_ok();
            if !registered {
                eprintln!("Alt+Space 无法注册；请点击悬浮球，或通过系统托盘打开窗口。");
            }
            windows::setup(app, port, registered)?;
            Ok(())
        })
        .build(tauri::generate_context!());
    match app {
        Ok(app) => app.run(|app, event| {
            if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
                stop_backend(app);
            }
        }),
        Err(error) => {
            eprintln!("桌面应用启动失败：{error}");
            std::process::exit(1);
        }
    }
}

pub(crate) fn stop_backend(app: &tauri::AppHandle) {
    if let Some(backend) = app.try_state::<Mutex<Backend>>() {
        if let Ok(mut backend) = backend.lock() {
            backend.stop();
        }
    }
}
