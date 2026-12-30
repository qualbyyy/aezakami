use serde::Serialize;
#[cfg(not(target_os = "android"))]
use serde::Deserialize;
#[cfg(not(target_os = "android"))]
use std::{fs, path::PathBuf};
use tauri::AppHandle;

#[cfg(not(target_os = "android"))]
use std::process::{Command, Stdio};
#[cfg(not(target_os = "android"))]
use tauri::{Manager, PhysicalPosition, PhysicalSize, UserAttentionType, WebviewWindow};

#[cfg(not(target_os = "android"))]
const WINDOW_STATE_FILE: &str = "window_state.json";

#[cfg(not(target_os = "android"))]
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSavedState {
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
    #[serde(default)]
    pub x: Option<i32>,
    #[serde(default)]
    pub y: Option<i32>,
    #[serde(default)]
    pub maximized: bool,
    #[serde(default)]
    pub use_system_decorations: bool,
}

#[cfg(not(target_os = "android"))]
impl Default for WindowSavedState {
    fn default() -> Self {
        Self {
            width: None,
            height: None,
            x: None,
            y: None,
            maximized: false,
            use_system_decorations: false,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowChromeState {
    pub is_desktop: bool,
    pub maximized: bool,
    pub always_on_top: bool,
    pub use_system_decorations: bool,
}

#[cfg(not(target_os = "android"))]
fn state_path(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    let _ = fs::create_dir_all(&dir);
    Some(dir.join(WINDOW_STATE_FILE))
}

#[cfg(not(target_os = "android"))]
pub fn load_saved_state(app: &AppHandle) -> WindowSavedState {
    let Some(path) = state_path(app) else {
        return WindowSavedState::default();
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        return WindowSavedState::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

#[cfg(not(target_os = "android"))]
fn write_saved_state(app: &AppHandle, saved: &WindowSavedState) {
    let Some(path) = state_path(app) else {
        return;
    };
    if let Ok(json) = serde_json::to_string_pretty(saved) {
        let _ = fs::write(&path, json);
    }
}

#[cfg(not(target_os = "android"))]
fn main_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window("main")
        .ok_or_else(|| "Главное окно недоступно.".to_string())
}

#[cfg(not(target_os = "android"))]
fn is_position_visible(window: &WebviewWindow, x: i32, y: i32, width: u32, height: u32) -> bool {
    let Ok(monitors) = window.available_monitors() else {
        return false;
    };
    if monitors.is_empty() {
        return false;
    }
    let cx = x.saturating_add((width / 2) as i32);
    let cy = y.saturating_add((height.min(120) / 2) as i32);
    monitors.iter().any(|m| {
        let pos = m.position();
        let size = m.size();
        let min_x = pos.x;
        let min_y = pos.y;
        let max_x = pos.x.saturating_add(size.width as i32);
        let max_y = pos.y.saturating_add(size.height as i32);
        cx >= min_x && cx <= max_x && cy >= min_y && cy <= max_y
    })
}

#[cfg(not(target_os = "android"))]
pub fn restore_window_on_setup(app: &tauri::App) {
    let handle = app.handle();
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let saved = load_saved_state(handle);
    let _ = window.set_decorations(saved.use_system_decorations);

    if let (Some(w), Some(h)) = (saved.width, saved.height) {
        let cw = w.clamp(420, 3840);
        let ch = h.clamp(540, 2160);
        let _ = window.set_size(PhysicalSize::new(cw, ch));
        if let (Some(x), Some(y)) = (saved.x, saved.y) {
            if is_position_visible(&window, x, y, cw, ch) {
                let _ = window.set_position(PhysicalPosition::new(x, y));
            }
        }
    }
    if saved.maximized {
        let _ = window.maximize();
    }
}

#[cfg(target_os = "android")]
pub fn restore_window_on_setup(_app: &tauri::App) {}

#[cfg(not(target_os = "android"))]
pub fn save_window_geometry(app: &AppHandle, window: &WebviewWindow) {
    let mut saved = load_saved_state(app);
    let is_max = window.is_maximized().unwrap_or(false);
    saved.maximized = is_max;
    if !is_max {
        if let Ok(size) = window.outer_size() {
            if size.width >= 420 && size.height >= 540 {
                saved.width = Some(size.width);
                saved.height = Some(size.height);
            }
        }
        if let Ok(pos) = window.outer_position() {
            saved.x = Some(pos.x);
            saved.y = Some(pos.y);
        }
    }
    write_saved_state(app, &saved);
}

#[tauri::command]
pub fn window_get_chrome_state(app: AppHandle) -> WindowChromeState {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        WindowChromeState {
            is_desktop: false,
            maximized: false,
            always_on_top: false,
            use_system_decorations: true,
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        let saved = load_saved_state(&app);
        let win = app.get_webview_window("main");
        WindowChromeState {
            is_desktop: true,
            maximized: win.as_ref().and_then(|w| w.is_maximized().ok()).unwrap_or(false),
            always_on_top: win.as_ref().and_then(|w| w.is_always_on_top().ok()).unwrap_or(false),
            use_system_decorations: saved.use_system_decorations,
        }
    }
}

#[tauri::command]
pub fn window_minimize(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        Ok(())
    }
    #[cfg(not(target_os = "android"))]
    {
        main_window(&app)?
            .minimize()
            .map_err(|e| format!("Не удалось свернуть окно: {e}"))
    }
}

#[tauri::command]
pub fn window_toggle_maximize(app: AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        Ok(false)
    }
    #[cfg(not(target_os = "android"))]
    {
        let window = main_window(&app)?;
        let was_max = window.is_maximized().unwrap_or(false);
        if was_max {
            window
                .unmaximize()
                .map_err(|e| format!("Не удалось восстановить окно: {e}"))?;
        } else {
            window
                .maximize()
                .map_err(|e| format!("Не удалось развернуть окно: {e}"))?;
        }
        Ok(!was_max)
    }
}

#[tauri::command]
pub fn window_close(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        Ok(())
    }
    #[cfg(not(target_os = "android"))]
    {
        let window = main_window(&app)?;
        save_window_geometry(&app, &window);
        window
            .close()
            .map_err(|e| format!("Не удалось закрыть окно: {e}"))
    }
}

#[tauri::command]
pub fn window_start_dragging(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        Ok(())
    }
    #[cfg(not(target_os = "android"))]
    {
        main_window(&app)?
            .start_dragging()
            .map_err(|e| format!("Не удалось переместить окно: {e}"))
    }
}

#[tauri::command]
pub fn window_set_always_on_top(always_on_top: bool, app: AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (always_on_top, app);
        Ok(false)
    }
    #[cfg(not(target_os = "android"))]
    {
        main_window(&app)?
            .set_always_on_top(always_on_top)
            .map_err(|e| format!("Не удалось переключить режим поверх всех окон: {e}"))?;
        Ok(always_on_top)
    }
}

#[tauri::command]
pub fn window_set_system_decorations(enabled: bool, app: AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (enabled, app);
        Ok(true)
    }
    #[cfg(not(target_os = "android"))]
    {
        main_window(&app)?
            .set_decorations(enabled)
            .map_err(|e| format!("Не удалось переключить рамку окна: {e}"))?;
        let mut saved = load_saved_state(&app);
        saved.use_system_decorations = enabled;
        write_saved_state(&app, &saved);
        Ok(enabled)
    }
}

#[tauri::command]
pub async fn window_notify(title: String, body: String, app: AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (title, body, app);
        Ok(false)
    }
    #[cfg(not(target_os = "android"))]
    {
        let window = main_window(&app)?;
        let focused = window.is_focused().unwrap_or(true);
        if focused {
            return Ok(false);
        }
        let _ = window.request_user_attention(Some(UserAttentionType::Informational));
        let clean_title = title.trim().chars().take(120).collect::<String>();
        let clean_body = body.trim().chars().take(260).collect::<String>();
        let t = if clean_title.is_empty() {
            "aezakami".to_string()
        } else {
            clean_title
        };
        let b = clean_body;
        tauri::async_runtime::spawn_blocking(move || {
            #[cfg(target_os = "linux")]
            {
                let mut cmd = Command::new("notify-send");
                crate::sanitize_child_env(&mut cmd);
                let _ = cmd
                    .args(["-a", "aezakami", "-u", "normal", "--", &t, &b])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
            }
            #[cfg(target_os = "macos")]
            {
                let safe_t = t.replace('\\', "\\\\").replace('"', "\\\"");
                let safe_b = b.replace('\\', "\\\\").replace('"', "\\\"");
                let script = format!("display notification \"{safe_b}\" with title \"{safe_t}\"");
                let _ = Command::new("osascript")
                    .args(["-e", &script])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
            }
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                let esc = |s: &str| {
                    s.replace('&', "&amp;")
                        .replace('<', "&lt;")
                        .replace('>', "&gt;")
                        .replace('"', "&quot;")
                        .replace('\'', "&apos;")
                };
                let ps = format!(
                    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null; \
                     $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); \
                     $texts = $xml.GetElementsByTagName('text'); \
                     $texts.Item(0).AppendChild($xml.CreateTextNode('{0}')) > $null; \
                     $texts.Item(1).AppendChild($xml.CreateTextNode('{1}')) > $null; \
                     $toast = [Windows.UI.Notifications.ToastNotification]::new($xml); \
                     [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('ru.qualby.aezakamiai').Show($toast);",
                    esc(&t),
                    esc(&b)
                );
                let _ = Command::new("powershell")
                    .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps])
                    .creation_flags(0x08000000)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
            }
        });
        Ok(true)
    }
}
