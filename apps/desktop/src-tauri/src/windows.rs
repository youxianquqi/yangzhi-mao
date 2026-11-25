use crate::{
    positioning::{self, Layout},
    tray::{self, TrayActions},
};
use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf, sync::Mutex, thread, time::Duration};
use tauri::{
    webview::{NewWindowResponse, PermissionResponse},
    App, AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

const PILL: (u32, u32) = (116, 48);
const MINI: (u32, u32) = (380, 560);
const BUBBLE: (u32, u32) = (320, 214);
const IDLE: Duration = Duration::from_secs(12);
pub(crate) const MINI_LABEL: &str = "mini-chat";
pub(crate) const BUBBLE_LABEL: &str = "latest-bubble";

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Reply {
    pub(crate) character_name: String,
    pub(crate) text: String,
    pub(crate) streaming: bool,
    pub(crate) notify: bool,
}

#[derive(Default)]
pub(crate) struct DesktopView {
    pub(crate) layout: Layout,
    pub(crate) reply: Option<Reply>,
    pub(crate) generation: u64,
    pub(crate) bubble_active: bool,
}

pub(crate) struct Shell {
    pub(crate) port: u16,
    pub(crate) shortcut: bool,
    pub(crate) file: PathBuf,
    pub(crate) view: Mutex<DesktopView>,
}

pub(crate) fn setup(app: &mut App, port: u16, shortcut: bool) -> tauri::Result<()> {
    let file = app.path().app_config_dir()?.join("desktop-layout.json");
    let layout: Layout = fs::read(&file)
        .ok()
        .filter(|value| value.len() <= 16_384)
        .and_then(|value| serde_json::from_slice(&value).ok())
        .unwrap_or_default();
    let auto_hide = layout.auto_hide;
    app.manage(Shell {
        port,
        shortcut,
        file,
        view: Mutex::new(DesktopView {
            layout,
            ..Default::default()
        }),
    });

    let main = chat_window(app, "main", port, "养只猫", (1040, 760))?
        .min_inner_size(650.0, 480.0)
        .build()?;
    let mini = chat_window(app, MINI_LABEL, port, "养只猫 · 轻聊", MINI)?
        .always_on_top(true)
        .skip_taskbar(true)
        .decorations(false)
        .shadow(false)
        .transparent(true)
        .resizable(false)
        .build()?;
    let pill = utility_window(app, "pill", PILL)?.build()?;
    let bubble = utility_window(app, BUBBLE_LABEL, BUBBLE)?.build()?;
    for window in [&main, &mini, &pill, &bubble] {
        let handle = window.clone();
        window.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if handle.label() == BUBBLE_LABEL {
                    let _ = mute_bubble(handle.app_handle());
                } else {
                    let _ = handle.hide();
                }
            }
        });
    }

    let preferred = app
        .state::<Shell>()
        .view
        .lock()
        .ok()
        .and_then(|view| view.layout.pill);
    positioning::place_pill(&pill, preferred);
    positioning::watch_position(&pill, |owner, pill, position| {
        let shell = owner.state::<Shell>();
        if let Ok(mut view) = shell.view.lock() {
            view.layout.pill = position;
            positioning::save_layout(&shell.file, &view.layout);
        };
        if let Ok(bubble) = get(owner, BUBBLE_LABEL) {
            if bubble.is_visible().unwrap_or(false) {
                positioning::place_near(&bubble, pill, BUBBLE);
            }
        }
    });
    tray::install_tray(
        app,
        auto_hide,
        shortcut,
        TrayActions {
            on_bubble: |app| {
                let _ = toggle_bubble(app);
            },
            on_main: |app| {
                let _ = show_main(app);
            },
            on_toggle_idle: toggle_auto_hide,
        },
    )?;
    pill.show()?;
    Ok(())
}

fn chat_window<'a>(
    app: &'a App,
    label: &'static str,
    port: u16,
    title: &'static str,
    dimensions: (u32, u32),
) -> tauri::Result<WebviewWindowBuilder<'a, tauri::Wry, App>> {
    let (mode, query) = if label == MINI_LABEL {
        ("mini", "?mode=mini")
    } else {
        ("main", "")
    };
    let origin = format!("http://127.0.0.1:{port}");
    let url = Url::parse(&format!("{origin}/{query}")).expect("numeric local origin");
    let bridge = include_str!("../../ui/bridge.js")
        .replace("__WRITE_ORIGIN__", &origin)
        .replace("__WRITE_WINDOW__", mode);
    Ok(
        WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
            .title(title)
            .inner_size(dimensions.0.into(), dimensions.1.into())
            .visible(false)
            .on_navigation(move |url| chat_url(url, port, label))
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_permission_request(|_, _| PermissionResponse::Deny)
            .initialization_script(bridge),
    )
}

fn utility_window<'a>(
    app: &'a App,
    label: &'static str,
    dimensions: (u32, u32),
) -> tauri::Result<WebviewWindowBuilder<'a, tauri::Wry, App>> {
    Ok(
        WebviewWindowBuilder::new(app, label, WebviewUrl::App(utility_asset(label).into()))
            .title("养只猫")
            .inner_size(dimensions.0.into(), dimensions.1.into())
            .visible(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .decorations(false)
            .shadow(false)
            .transparent(true)
            .resizable(false)
            .on_navigation(move |url| utility_url(url, label))
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_permission_request(|_, _| PermissionResponse::Deny),
    )
}

pub(crate) fn chat_url(url: &Url, port: u16, label: &str) -> bool {
    let expected = if label == MINI_LABEL {
        Some("mode=mini")
    } else {
        None
    };
    matches!(label, "main" | MINI_LABEL)
        && url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port_or_known_default() == Some(port)
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/"
        && url.query() == expected
}

pub(crate) fn utility_url(url: &Url, label: &str) -> bool {
    matches!(label, "pill" | BUBBLE_LABEL)
        && (matches!(
            (url.scheme(), url.host_str()),
            ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
        ))
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path().strip_prefix('/') == Some(utility_asset(label))
        && url.query().is_none()
}

fn utility_asset(label: &str) -> &'static str {
    if label == "pill" {
        "pill.html"
    } else {
        "bubble.html"
    }
}

pub(crate) fn toggle_mini(app: &AppHandle) -> Result<(), String> {
    let mini = get(app, MINI_LABEL)?;
    if mini.is_visible().map_err(string_error)? {
        mini.hide().map_err(string_error)
    } else {
        show_mini(app)
    }
}

pub(crate) fn show_mini(app: &AppHandle) -> Result<(), String> {
    let mini = get(app, MINI_LABEL)?;
    if let Ok(pill) = get(app, "pill") {
        positioning::place_near(&mini, &pill, MINI);
    }
    mini.show().map_err(string_error)?;
    mini.set_focus().map_err(string_error)?;
    // A load-time show may precede parsing; the initializer also handles focus after DOMContentLoaded.
    mini.eval("document.getElementById('message')?.focus({preventScroll:true})")
        .map_err(string_error)
}

pub(crate) fn show_main(app: &AppHandle) -> Result<(), String> {
    let main = get(app, "main")?;
    main.unminimize().map_err(string_error)?;
    main.show().map_err(string_error)?;
    main.set_focus().map_err(string_error)
}

pub(crate) fn show_bubble(app: &AppHandle) -> Result<(), String> {
    let bubble = get(app, BUBBLE_LABEL)?;
    let pill = get(app, "pill")?;
    positioning::place_near(&bubble, &pill, BUBBLE);
    bubble.show().map_err(string_error)
}

pub(crate) fn toggle_bubble(app: &AppHandle) -> Result<(), String> {
    if get(app, BUBBLE_LABEL)?.is_visible().map_err(string_error)? {
        return mute_bubble(app);
    }
    let shell = app.state::<Shell>();
    let (timer, generation) = {
        let mut view = shell.view.lock().map_err(string_error)?;
        view.layout.bubble_muted = false;
        view.bubble_active = false;
        view.generation = view.generation.wrapping_add(1);
        positioning::save_layout(&shell.file, &view.layout);
        (view.layout.auto_hide, view.generation)
    };
    show_bubble(app)?;
    if timer {
        hide_later(app, generation);
    }
    Ok(())
}

pub(crate) fn mute_bubble(app: &AppHandle) -> Result<(), String> {
    let shell = app.state::<Shell>();
    if let Ok(mut view) = shell.view.lock() {
        view.layout.bubble_muted = true;
        view.bubble_active = false;
        view.generation = view.generation.wrapping_add(1);
        positioning::save_layout(&shell.file, &view.layout);
    }
    get(app, BUBBLE_LABEL)?.hide().map_err(string_error)
}

pub(crate) fn set_bubble_active(app: &AppHandle, active: bool) {
    let shell = app.state::<Shell>();
    if let Ok(mut view) = shell.view.lock() {
        if view.bubble_active == active {
            return;
        }
        view.bubble_active = active;
        view.generation = view.generation.wrapping_add(1);
        if !active && view.layout.auto_hide {
            hide_later(app, view.generation);
        }
    };
}

pub(crate) fn hide_later(app: &AppHandle, generation: u64) {
    let app = app.clone();
    thread::spawn(move || {
        thread::sleep(IDLE);
        let owner = app.clone();
        let _ = app.run_on_main_thread(move || {
            let shell = owner.state::<Shell>();
            if shell.view.lock().is_ok_and(|view| {
                view.layout.auto_hide && !view.bubble_active && view.generation == generation
            }) {
                if let Ok(bubble) = get(&owner, BUBBLE_LABEL) {
                    let _ = bubble.hide();
                }
            }
        });
    });
}

fn toggle_auto_hide(app: &AppHandle) -> Option<bool> {
    let shell = app.state::<Shell>();
    let mut view = shell.view.lock().ok()?;
    let next = !view.layout.auto_hide;
    view.layout.auto_hide = next;
    view.generation = view.generation.wrapping_add(1);
    positioning::save_layout(&shell.file, &view.layout);
    if next {
        hide_later(app, view.generation);
    }
    Some(next)
}

pub(crate) fn get(app: &AppHandle, label: &str) -> Result<WebviewWindow, String> {
    app.get_webview_window(label)
        .ok_or_else(|| format!("桌面窗口不可用：{label}"))
}

pub(crate) fn string_error(error: impl std::fmt::Display) -> String {
    error.to_string()
}
