use crate::positioning::{self, Point};
use std::process::Command;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::TrayIconBuilder,
    App, AppHandle, Manager,
};
use tauri_plugin_global_shortcut::GlobalShortcutExt;

pub(crate) struct TrayActions {
    pub(crate) on_bubble: fn(&AppHandle),
    pub(crate) on_main: fn(&AppHandle),
    pub(crate) on_toggle_idle: fn(&AppHandle) -> Option<bool>,
}

pub(crate) fn install_tray(
    app: &App,
    auto_hide: bool,
    shortcut: bool,
    actions: TrayActions,
) -> tauri::Result<()> {
    let pill = MenuItem::with_id(app, "pill", "显示 / 隐藏悬浮球", true, None::<&str>)?;
    let bubble = MenuItem::with_id(app, "bubble", "显示 / 隐藏最近回复气泡", true, None::<&str>)?;
    let main = MenuItem::with_id(app, "main", "打开完整主窗口", true, None::<&str>)?;
    let idle = CheckMenuItem::with_id(
        app,
        "idle",
        "空闲时自动收起回复气泡",
        true,
        auto_hide,
        None::<&str>,
    )?;
    let restart = MenuItem::with_id(
        app,
        "safe-restart",
        "安全模式重启（SAFE_MODE=1）",
        true,
        None::<&str>,
    )?;
    let exit = MenuItem::with_id(app, "exit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&pill, &bubble, &main, &idle, &restart, &exit])?;
    let mut tray = TrayIconBuilder::with_id("write-desktop")
        .tooltip("养只猫")
        .menu(&menu)
        .show_menu_on_left_click(true);
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.on_menu_event(move |app, event| match event.id.as_ref() {
        "pill" => {
            if let Some(pill) = app.get_webview_window("pill") {
                if pill.is_visible().unwrap_or(false) {
                    let _ = pill.hide();
                } else {
                    positioning::place_pill(
                        &pill,
                        pill.outer_position().ok().map(|point| Point {
                            x: point.x,
                            y: point.y,
                        }),
                    );
                    let _ = pill.show();
                }
            }
        }
        "bubble" => (actions.on_bubble)(app),
        "main" => (actions.on_main)(app),
        "idle" => {
            if let Some(next) = (actions.on_toggle_idle)(app) {
                let _ = idle.set_checked(next);
            }
        }
        "safe-restart" => restart_safe(app, shortcut),
        "exit" => {
            crate::stop_backend(app);
            app.exit(0);
        }
        _ => {}
    })
    .build(app)?;
    Ok(())
}

fn restart_safe(app: &AppHandle, shortcut: bool) {
    if let Ok(exe) = std::env::current_exe() {
        if shortcut {
            let _ = app.global_shortcut().unregister("Alt+Space");
        }
        crate::stop_backend(app);
        if let Err(error) = Command::new(exe).arg("--safe-mode").spawn() {
            eprintln!("安全模式启动失败：{error}");
        }
        app.exit(0);
    }
}
