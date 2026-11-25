use crate::windows::{
    self, chat_url, string_error, utility_url, Reply, Shell, BUBBLE_LABEL, MINI_LABEL,
};
use serde::Serialize;
use tauri::{Manager, WebviewWindow};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    reply: Option<Reply>,
    shortcut_available: bool,
    bubble_muted: bool,
}

#[tauri::command]
pub(crate) async fn desktop_reply(window: WebviewWindow, reply: Reply) -> Result<(), String> {
    let app = window.app_handle();
    let shell = app.state::<Shell>();
    if !chat_url(
        &window.url().map_err(string_error)?,
        shell.port,
        window.label(),
    ) {
        return Err("无效桌面调用来源".into());
    }
    if reply.text.encode_utf16().count() > 32_000
        || reply.character_name.encode_utf16().count() > 100
    {
        return Err("无效回复预览".into());
    }
    let notify = reply.notify && !reply.text.is_empty();
    let idle = !reply.streaming;
    let (generation, timer) = {
        let mut view = shell.view.lock().map_err(string_error)?;
        view.generation = view.generation.wrapping_add(1);
        view.reply = Some(reply);
        (
            view.generation,
            view.layout.auto_hide && !view.bubble_active,
        )
    };
    if notify {
        let owner = app.clone();
        let _ = app.run_on_main_thread(move || {
            let shell = owner.state::<Shell>();
            if shell.view.lock().is_ok_and(|view| {
                !view.layout.bubble_muted
                    && view
                        .reply
                        .as_ref()
                        .is_some_and(|reply| !reply.text.is_empty())
            }) && !windows::get(&owner, MINI_LABEL)
                .is_ok_and(|mini| mini.is_visible().unwrap_or(false))
            {
                let _ = windows::show_bubble(&owner);
            }
        });
    }
    if timer && idle {
        windows::hide_later(app, generation);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn desktop_snapshot(window: WebviewWindow) -> Result<Snapshot, String> {
    if !utility_url(&window.url().map_err(string_error)?, window.label()) {
        return Err("无效桌面调用来源".into());
    }
    let shell = window.app_handle().state::<Shell>();
    let view = shell.view.lock().map_err(string_error)?;
    Ok(Snapshot {
        reply: if window.label() == BUBBLE_LABEL {
            view.reply.clone()
        } else {
            None
        },
        shortcut_available: shell.shortcut,
        bubble_muted: view.layout.bubble_muted,
    })
}

#[tauri::command]
pub(crate) async fn desktop_action(window: WebviewWindow, action: String) -> Result<(), String> {
    let app = window.app_handle();
    let shell = app.state::<Shell>();
    let url = window.url().map_err(string_error)?;
    let label = window.label();
    if utility_url(&url, label) {
        match (label, action.as_str()) {
            ("pill", "toggle-mini") => return windows::toggle_mini(app),
            ("pill", "toggle-bubble") => return windows::toggle_bubble(app),
            ("pill", "drag-pill") => return window.start_dragging().map_err(string_error),
            (BUBBLE_LABEL, "open-mini") => {
                windows::set_bubble_active(app, false);
                window.hide().map_err(string_error)?;
                return windows::show_mini(app);
            }
            (BUBBLE_LABEL, "mute-bubble") => return windows::mute_bubble(app),
            (BUBBLE_LABEL, "bubble-active") => {
                windows::set_bubble_active(app, true);
                return Ok(());
            }
            (BUBBLE_LABEL, "bubble-idle") => {
                windows::set_bubble_active(app, false);
                return Ok(());
            }
            _ => {}
        }
    } else if chat_url(&url, shell.port, label) {
        match (label, action.as_str()) {
            (MINI_LABEL, "hide-mini") => return window.hide().map_err(string_error),
            (MINI_LABEL, "open-main") => return windows::show_main(app),
            _ => {}
        }
    }
    Err("无效桌面操作".into())
}
