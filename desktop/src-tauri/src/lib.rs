mod documents;
mod github;
mod http_proxy;
mod local_llm;
#[cfg(target_os = "android")]
mod android_speech;
mod mcp;
mod window_chrome;

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read};
use std::net::{IpAddr, ToSocketAddrs};
use std::path::{Component, Path, PathBuf};
#[cfg(not(target_os = "android"))]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
#[cfg(not(target_os = "android"))]
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};
#[cfg(not(target_os = "android"))]
use tauri::{Emitter, Manager};

const MAX_READ_BYTES: usize = 40_000;
const MAX_SINGLE_LINE_BYTES: usize = 256 * 1024;
const MAX_READ_LINES: usize = 300;
const MAX_WALK_DEPTH: usize = 32;
const MAX_DIR_ENTRIES: usize = 120;
#[cfg(not(target_os = "android"))]
const MAX_CMD_BYTES: usize = 16_000;
#[cfg(not(target_os = "android"))]
const DEFAULT_CMD_TIMEOUT_SECS: u64 = 30;
#[cfg(not(target_os = "android"))]
const MAX_CMD_TIMEOUT_SECS: u64 = 120;
const MAX_SEARCH_FILE_BYTES: u64 = 1_000_000;
const MAX_UNDO_FILE_BYTES: u64 = 5_000_000;
const MAX_EDIT_FILE_BYTES: u64 = 4_000_000;
const MAX_UNDO_ENTRIES: usize = 40;
const MAX_RULES_BYTES: usize = 6_000;
#[cfg(not(target_os = "android"))]
const GIT_CMD_TIMEOUT_SECS: u64 = 15;

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".wrangler",
    "__pycache__",
    "proc",
    "sys",
    "dev",
    "lost+found",
];

#[cfg(not(target_os = "android"))]
pub(crate) fn sanitize_child_env(cmd: &mut Command) {
    if std::env::var_os("APPIMAGE").is_some() || std::env::var_os("APPDIR").is_some() {
        for var in [
            "APPIMAGE",
            "APPDIR",
            "ARGV0",
            "OWD",
            "LD_LIBRARY_PATH",
            "LD_PRELOAD",
            "PYTHONHOME",
            "PYTHONPATH",
            "GTK_PATH",
            "GDK_PIXBUF_MODULE_FILE",
            "GIO_MODULE_DIR",
            "QT_PLUGIN_PATH",
        ] {
            cmd.env_remove(var);
        }
    }
}

enum UndoAction {
    Write {
        abs_path: PathBuf,
        prev_bytes: Option<Vec<u8>>,
    },
    Move {
        from_abs: PathBuf,
        to_abs: PathBuf,
    },
    Delete {
        abs_path: PathBuf,
        prev_bytes: Vec<u8>,
    },
}

struct UndoEntry {
    id: u64,
    label: String,
    action: UndoAction,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum TrustMode {
    Ask,
    AutoEdit,
    AutoAll,
}

impl Default for TrustMode {
    fn default() -> Self {
        TrustMode::Ask
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ActionKind {
    Edit,
    ExecOrDelete,
}

struct ApprovalRecord {
    token: String,
    action: String,
    expires_at: Instant,
}

#[derive(Default)]
pub(crate) struct AppState {
    workspace_root: Arc<Mutex<Option<PathBuf>>>,
    undo_stack: Arc<Mutex<Vec<UndoEntry>>>,
    next_undo_id: Arc<AtomicU64>,
    trust_mode: Arc<Mutex<TrustMode>>,
    approvals: Arc<Mutex<Vec<ApprovalRecord>>>,
    next_approval_id: Arc<AtomicU64>,
    active_cmd_cancels: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

pub(crate) fn require_approval(
    state: &tauri::State<'_, AppState>,
    action: &str,
    kind: ActionKind,
    token: Option<&str>,
) -> Result<(), String> {
    let mode = state
        .trust_mode
        .lock()
        .map(|g| *g)
        .unwrap_or(TrustMode::Ask);
    let auto_allowed = match (mode, kind) {
        (TrustMode::AutoAll, _) => true,
        (TrustMode::AutoEdit, ActionKind::Edit) => true,
        _ => false,
    };
    if auto_allowed {
        return Ok(());
    }
    let raw_tok = token.map(str::trim).filter(|s| !s.is_empty()).ok_or_else(|| {
        format!("Требуется подтверждение пользователя для действия «{action}» (режим доверия)")
    })?;
    let mut guard = state
        .approvals
        .lock()
        .map_err(|_| "Не удалось проверить подтверждение действия".to_string())?;
    let now = Instant::now();
    guard.retain(|rec| rec.expires_at > now);
    if let Some(pos) = guard
        .iter()
        .position(|rec| rec.token == raw_tok && rec.action == action)
    {
        guard.remove(pos);
        Ok(())
    } else {
        Err(format!(
            "Подтверждение для «{action}» отсутствует или истекло"
        ))
    }
}

fn push_undo(
    undo_stack: &Arc<Mutex<Vec<UndoEntry>>>,
    next_undo_id: &Arc<AtomicU64>,
    label: String,
    action: UndoAction,
) -> u64 {
    let id = next_undo_id.fetch_add(1, Ordering::Relaxed) + 1;
    if let Ok(mut stack) = undo_stack.lock() {
        stack.push(UndoEntry { id, label, action });
        if stack.len() > MAX_UNDO_ENTRIES {
            let drop_n = stack.len() - MAX_UNDO_ENTRIES;
            stack.drain(0..drop_n);
        }
    }
    id
}

#[derive(Serialize)]
struct DirEntryInfo {
    name: String,
    path: String,
    is_dir: bool,
    size: u64,
}

#[derive(Serialize)]
struct ReadFileResult {
    path: String,
    content: String,
    total_lines: usize,
    truncated: bool,
}

#[derive(Serialize)]
struct EditFileResult {
    path: String,
    created: bool,
    diff: String,
    replacements: usize,
    snapshot_id: Option<u64>,
}

#[derive(Deserialize)]
struct TextEditOp {
    target: String,
    replacement: String,
}

#[derive(Serialize)]
struct SearchMatch {
    path: String,
    line: usize,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    context: Option<String>,
}

#[derive(Serialize)]
struct SearchTextResult {
    query: String,
    matches: Vec<SearchMatch>,
    truncated: bool,
}

#[derive(Serialize)]
struct FindFilesResult {
    pattern: String,
    files: Vec<String>,
    truncated: bool,
}

#[derive(Serialize)]
struct FileOpResult {
    ok: bool,
    path: String,
    to: Option<String>,
    snapshot_id: Option<u64>,
}

#[derive(Serialize)]
struct UndoResult {
    ok: bool,
    label: String,
}

#[derive(Serialize)]
struct ProjectRulesResult {
    filename: String,
    content: String,
}

#[derive(Serialize)]
struct RunCommandResult {
    command: String,
    exit_code: Option<i32>,
    timed_out: bool,
    output: String,
    truncated: bool,
}

#[derive(Serialize)]
struct WorkspaceInfo {
    path: String,
    name: String,
    is_git_repo: bool,
}

#[derive(Serialize)]
struct RunScriptResult {
    runtime: String,
    script_path: String,
    exit_code: Option<i32>,
    timed_out: bool,
    output: String,
    truncated: bool,
    created_files: Vec<String>,
    modified_files: Vec<String>,
    snapshot_id: Option<u64>,
}

fn make_workspace_info(path: &Path) -> WorkspaceInfo {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    let is_git_repo = documents::detect_is_git_repo(path);
    WorkspaceInfo {
        path: path.to_string_lossy().into_owned(),
        name,
        is_git_repo,
    }
}

#[tauri::command]
fn set_trust_mode(mode: String, state: tauri::State<'_, AppState>) -> Result<String, String> {
    let parsed = match mode.trim() {
        "ask" => TrustMode::Ask,
        "auto_edit" => TrustMode::AutoEdit,
        "auto_all" => TrustMode::AutoAll,
        other => return Err(format!("Неизвестный режим доверия: {other}")),
    };
    let mut guard = state
        .trust_mode
        .lock()
        .map_err(|_| "Не удалось обновить режим доверия".to_string())?;
    *guard = parsed;
    Ok(mode.trim().to_string())
}

#[tauri::command]
fn grant_action_approval(action: String, state: tauri::State<'_, AppState>) -> Result<String, String> {
    let clean_action = action.trim().to_string();
    if clean_action.is_empty() {
        return Err("Пустое имя действия для подтверждения".to_string());
    }
    let seq = state.next_approval_id.fetch_add(1, Ordering::Relaxed) + 1;
    let nanos = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let token = format!("apr_{seq}_{nanos}");
    let mut guard = state
        .approvals
        .lock()
        .map_err(|_| "Не удалось сохранить подтверждение".to_string())?;
    let now = Instant::now();
    guard.retain(|rec| rec.expires_at > now);
    if guard.len() >= 32 {
        guard.remove(0);
    }
    guard.push(ApprovalRecord {
        token: token.clone(),
        action: clean_action,
        expires_at: now + Duration::from_secs(90),
    });
    Ok(token)
}

pub(crate) fn get_workspace_root(state: &tauri::State<'_, AppState>) -> Result<PathBuf, String> {
    let guard = state
        .workspace_root
        .lock()
        .map_err(|_| "Не удалось получить состояние рабочей папки".to_string())?;
    guard
        .clone()
        .ok_or_else(|| "Рабочая папка не выбрана. Выбери папку через меню «+» → «Папка».".to_string())
}

fn normalize_relative(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Ok(PathBuf::new());
    }
    let p = Path::new(trimmed);
    let mut clean = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => clean.push(seg),
            Component::ParentDir => {
                if !clean.pop() {
                    return Err("Доступ за пределы рабочей папки запрещён".to_string());
                }
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err("Ожидался путь внутри рабочей папки".to_string());
            }
        }
    }
    Ok(clean)
}

fn resolve_existing_in_workspace(root: &Path, raw_path: &str) -> Result<PathBuf, String> {
    let canonical_root = root
        .canonicalize()
        .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
    let candidate = if Path::new(raw_path.trim()).is_absolute() {
        PathBuf::from(raw_path.trim())
    } else {
        canonical_root.join(normalize_relative(raw_path)?)
    };
    let canonical = candidate
        .canonicalize()
        .map_err(|e| format!("Путь не найден ({raw_path}): {e}"))?;
    if !canonical.starts_with(&canonical_root) {
        return Err("Путь выходит за пределы выбранной рабочей папки".to_string());
    }
    Ok(canonical)
}

fn strip_windows_verbatim(path: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

fn path_starts_with_root(path: &Path, root: &Path) -> bool {
    let norm_path = strip_windows_verbatim(path);
    let norm_root = strip_windows_verbatim(root);
    #[cfg(target_os = "windows")]
    {
        let p_comps: Vec<String> = norm_path
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
            .collect();
        let r_comps: Vec<String> = norm_root
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
            .collect();
        p_comps.len() >= r_comps.len() && p_comps[..r_comps.len()] == r_comps[..]
    }
    #[cfg(not(target_os = "windows"))]
    {
        norm_path.starts_with(&norm_root)
    }
}

fn resolve_writable_in_workspace(root: &Path, raw_path: &str) -> Result<(PathBuf, PathBuf), String> {
    let canonical_root = root
        .canonicalize()
        .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("Не указан путь файла".to_string());
    }

    let raw = Path::new(trimmed);
    let target = if raw.is_absolute() {
        let abs = PathBuf::from(raw);
        if !path_starts_with_root(&abs, &canonical_root) {
            return Err("Путь выходит за пределы выбранной рабочей папки".to_string());
        }
        if abs.components().any(|c| matches!(c, Component::ParentDir)) {
            return Err("Путь выходит за пределы выбранной рабочей папки".to_string());
        }
        abs
    } else {
        canonical_root.join(normalize_relative(trimmed)?)
    };

    // Inspect the target itself first, without following a final symlink.
    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                let canonical = target
                    .canonicalize()
                    .map_err(|_| "Симлинк указывает в несуществующий путь".to_string())?;
                if !canonical.starts_with(&canonical_root) {
                    return Err("Симлинк выходит за пределы выбранной рабочей папки".to_string());
                }
                if canonical.is_dir() {
                    return Err("Указанный путь является директорией".to_string());
                }
                return Ok((canonical_root, canonical));
            }
            if meta.is_dir() {
                return Err("Указанный путь является директорией".to_string());
            }
            let canonical = target
                .canonicalize()
                .map_err(|e| format!("Не удалось проверить путь: {e}"))?;
            if !canonical.starts_with(&canonical_root) {
                return Err("Путь выходит за пределы выбранной рабочей папки".to_string());
            }
            Ok((canonical_root, canonical))
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {
            // New file: walk up to the nearest existing ancestor or symlink and verify it.
            let mut ancestor = target.as_path();
            loop {
                match fs::symlink_metadata(ancestor) {
                    Ok(meta) => {
                        if meta.file_type().is_symlink() {
                            let canonical = ancestor.canonicalize().map_err(|_| {
                                "Симлинк в родительской папке указывает в несуществующий путь"
                                    .to_string()
                            })?;
                            if !canonical.starts_with(&canonical_root) {
                                return Err(
                                    "Симлинк в родительской папке выходит за пределы выбранной рабочей папки"
                                        .to_string(),
                                );
                            }
                            if !canonical.is_dir() {
                                return Err("Родительский путь не является директорией".to_string());
                            }
                            let tail = target
                                .strip_prefix(ancestor)
                                .map_err(|_| "Некорректный путь файла".to_string())?;
                            return Ok((canonical_root, canonical.join(tail)));
                        }
                        if !meta.is_dir() {
                            return Err("Родительский путь не является директорией".to_string());
                        }
                        let canonical = ancestor
                            .canonicalize()
                            .map_err(|e| format!("Не удалось проверить каталог: {e}"))?;
                        if !canonical.starts_with(&canonical_root) {
                            return Err("Путь выходит за пределы выбранной рабочей папки".to_string());
                        }
                        let tail = target
                            .strip_prefix(ancestor)
                            .map_err(|_| "Некорректный путь файла".to_string())?;
                        return Ok((canonical_root, canonical.join(tail)));
                    }
                    Err(e) if e.kind() == ErrorKind::NotFound => {
                        ancestor = ancestor
                            .parent()
                            .ok_or_else(|| "Некорректный путь файла".to_string())?;
                    }
                    Err(e) => return Err(format!("Не удалось проверить путь: {e}")),
                }
            }
        }
        Err(e) => return Err(format!("Не удалось проверить путь: {e}")),
    }
}

fn rel_display(root: &Path, target: &Path) -> String {
    target
        .strip_prefix(root)
        .unwrap_or(target)
        .to_string_lossy()
        .replace('\\', "/")
}

pub(crate) fn truncate_utf8(s: &str, max_bytes: usize) -> (String, bool) {
    if s.len() <= max_bytes {
        return (s.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (s[..end].to_string(), true)
}

pub(crate) fn detect_dominant_eol(text: &str) -> &'static str {
    let crlf_count = text.matches("\r\n").count();
    let total_lf = text.bytes().filter(|&b| b == b'\n').count();
    let pure_lf = total_lf.saturating_sub(crlf_count);
    if crlf_count > 0 && crlf_count >= pure_lf {
        "\r\n"
    } else {
        "\n"
    }
}

pub(crate) fn convert_eol(text: &str, eol: &str) -> String {
    let lf = text.replace("\r\n", "\n");
    if eol == "\r\n" {
        lf.replace('\n', "\r\n")
    } else {
        lf
    }
}

pub(crate) fn build_compact_diff(path_label: &str, before: &str, after: &str) -> String {
    let old_lines: Vec<&str> = before.lines().collect();
    let new_lines: Vec<&str> = after.lines().collect();
    let mut prefix = 0usize;
    while prefix < old_lines.len() && prefix < new_lines.len() && old_lines[prefix] == new_lines[prefix] {
        prefix += 1;
    }
    let mut old_end = old_lines.len();
    let mut new_end = new_lines.len();
    while old_end > prefix && new_end > prefix && old_lines[old_end - 1] == new_lines[new_end - 1] {
        old_end -= 1;
        new_end -= 1;
    }

    let ctx_start = prefix.saturating_sub(2);
    let old_ctx_end = (old_end + 2).min(old_lines.len());
    let new_ctx_end = (new_end + 2).min(new_lines.len());

    let mut out = format!(
        "--- a/{path_label}\n+++ b/{path_label}\n@@ -{},{} +{},{} @@\n",
        ctx_start + 1,
        old_ctx_end.saturating_sub(ctx_start),
        ctx_start + 1,
        new_ctx_end.saturating_sub(ctx_start)
    );

    let max_lines = 80;
    let mut emitted = 0usize;
    for line in &old_lines[ctx_start..prefix] {
        if emitted >= max_lines { break; }
        out.push(' ');
        out.push_str(line);
        out.push('\n');
        emitted += 1;
    }
    for line in &old_lines[prefix..old_end] {
        if emitted >= max_lines { break; }
        out.push('-');
        out.push_str(line);
        out.push('\n');
        emitted += 1;
    }
    for line in &new_lines[prefix..new_end] {
        if emitted >= max_lines { break; }
        out.push('+');
        out.push_str(line);
        out.push('\n');
        emitted += 1;
    }
    for line in &new_lines[new_end..new_ctx_end] {
        if emitted >= max_lines { break; }
        out.push(' ');
        out.push_str(line);
        out.push('\n');
        emitted += 1;
    }
    if emitted >= max_lines {
        out.push_str("... (diff обрезан)\n");
    }
    out
}

#[tauri::command]
async fn pick_workspace_folder(state: tauri::State<'_, AppState>) -> Result<Option<WorkspaceInfo>, String> {
    #[cfg(target_os = "android")]
    {
        let _ = state;
        return Err("Системный выбор папки ПК недоступен на Android, используй встроенный проводник.".to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
    let picked = tauri::async_runtime::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("Выбери рабочую папку")
            .pick_folder()
    })
    .await
    .map_err(|e| format!("Ошибка диалога выбора папки: {e}"))?;

    let Some(folder) = picked else {
        return Ok(None);
    };

    let ws_handle = state.workspace_root.clone();
    let undo_handle = state.undo_stack.clone();
    let info = tauri::async_runtime::spawn_blocking(move || -> Result<WorkspaceInfo, String> {
        let canonical = folder
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть папку: {e}"))?;
        if !canonical.is_dir() {
            return Err("Указанный путь не является папкой".to_string());
        }
        let info = make_workspace_info(&canonical);
        let mut guard = ws_handle
            .lock()
            .map_err(|_| "Не удалось сохранить рабочую папку".to_string())?;
        *guard = Some(canonical);
        drop(guard);
        if let Ok(mut stack) = undo_handle.lock() {
            stack.clear();
        }
        Ok(info)
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))??;
    Ok(Some(info))
    }
}

#[tauri::command]
async fn set_workspace_root(path: String, state: tauri::State<'_, AppState>) -> Result<WorkspaceInfo, String> {
    let ws_handle = state.workspace_root.clone();
    let undo_handle = state.undo_stack.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<WorkspaceInfo, String> {
        let p = PathBuf::from(path.trim());
        let canonical = p
            .canonicalize()
            .map_err(|e| format!("Папка недоступна: {e}"))?;
        if !canonical.is_dir() {
            return Err("Указанный путь не является папкой".to_string());
        }
        let info = make_workspace_info(&canonical);
        let mut guard = ws_handle
            .lock()
            .map_err(|_| "Не удалось сохранить рабочую папку".to_string())?;
        *guard = Some(canonical);
        drop(guard);
        if let Ok(mut stack) = undo_handle.lock() {
            stack.clear();
        }
        Ok(info)
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

#[tauri::command]
async fn clear_workspace_root(state: tauri::State<'_, AppState>) -> Result<(), String> {
    let ws_handle = state.workspace_root.clone();
    let undo_handle = state.undo_stack.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let mut guard = ws_handle
            .lock()
            .map_err(|_| "Не удалось сбросить рабочую папку".to_string())?;
        *guard = None;
        drop(guard);
        if let Ok(mut stack) = undo_handle.lock() {
            stack.clear();
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

fn list_dir_sync(root: PathBuf, path: Option<String>) -> Result<Vec<DirEntryInfo>, String> {
    let canonical_root = root
        .canonicalize()
        .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
    let rel = path.unwrap_or_default();
    let target = resolve_existing_in_workspace(&canonical_root, &rel)?;
    if !target.is_dir() {
        return Err("Указанный путь не является директорией".to_string());
    }

    let read_dir = fs::read_dir(&target).map_err(|e| format!("Не удалось прочитать папку: {e}"))?;
    let mut entries = Vec::new();
    for entry_res in read_dir {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let is_dir = meta.is_dir();
        if is_dir && SKIP_DIRS.contains(&name.as_str()) {
            continue;
        }
        entries.push(DirEntryInfo {
            name,
            path: rel_display(&canonical_root, &entry.path()),
            is_dir,
            size: if is_dir { 0 } else { meta.len() },
        });
    }

    entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
    entries.truncate(MAX_DIR_ENTRIES);
    Ok(entries)
}

#[tauri::command]
async fn list_dir(path: Option<String>, state: tauri::State<'_, AppState>) -> Result<Vec<DirEntryInfo>, String> {
    let root = get_workspace_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || list_dir_sync(root, path))
        .await
        .map_err(|e| format!("Ошибка потока: {e}"))?
}

fn read_file_sync(
    root: PathBuf,
    path: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
) -> Result<ReadFileResult, String> {
    let canonical_root = root
        .canonicalize()
        .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
    let target = resolve_existing_in_workspace(&canonical_root, &path)?;
    if !target.is_file() {
        return Err("Указанный путь не является файлом".to_string());
    }

    let file = fs::File::open(&target).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
    let mut reader = BufReader::new(file);
    let start_line_num = start_line.unwrap_or(1).max(1);
    let max_end_line_num = match end_line {
        Some(n) => n.max(1).min(start_line_num.saturating_add(MAX_READ_LINES - 1)),
        None => start_line_num.saturating_add(MAX_READ_LINES - 1),
    };

    let mut total_lines: usize = 0;
    let mut out_lines: Vec<String> = Vec::new();
    let mut out_bytes: usize = 0;
    let mut byte_capped = false;
    let mut has_more_after_window = false;
    let mut raw_line = Vec::new();

    loop {
        raw_line.clear();
        let n = reader
            .by_ref()
            .take((MAX_SINGLE_LINE_BYTES + 1) as u64)
            .read_until(b'\n', &mut raw_line)
            .map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
        if n == 0 {
            break;
        }
        if raw_line.len() > MAX_SINGLE_LINE_BYTES {
            // Drain remainder of oversized line in small chunks without allocating
            let mut discard = [0u8; 8192];
            while !raw_line.ends_with(b"\n") {
                let Ok(buf) = reader.fill_buf() else { break };
                if buf.is_empty() {
                    break;
                }
                if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
                    reader.consume(pos + 1);
                    break;
                }
                let len = buf.len().min(discard.len());
                discard[..len].copy_from_slice(&buf[..len]);
                reader.consume(len);
            }
            raw_line.truncate(MAX_SINGLE_LINE_BYTES);
            byte_capped = true;
        }
        // Quick binary check on first chunks / lines
        if total_lines < 64 && raw_line.contains(&0) {
            return Err("Файл не является текстовым UTF-8 (бинарный файл)".to_string());
        }
        total_lines += 1;

        if total_lines >= start_line_num && total_lines <= max_end_line_num {
            let line_str = std::str::from_utf8(&raw_line)
                .map_err(|_| "Файл не является текстовым UTF-8 (бинарный файл)".to_string())?;
            let clean = line_str.trim_end_matches(&['\r', '\n'][..]);
            let formatted = format!("{total_lines}: {clean}");
            if out_bytes + formatted.len() + 1 > MAX_READ_BYTES {
                byte_capped = true;
                has_more_after_window = true;
            } else {
                out_bytes += formatted.len() + 1;
                out_lines.push(formatted);
            }
        } else if total_lines > max_end_line_num {
            has_more_after_window = true;
            // Stop scanning huge files after counting a reasonable upper bound
            if total_lines > max_end_line_num.saturating_add(10_000) {
                break;
            }
        }
    }

    let slice = out_lines.join("\n");
    let (content, byte_trunc) = truncate_utf8(&slice, MAX_READ_BYTES);
    let truncated = byte_capped || byte_trunc || has_more_after_window;
    Ok(ReadFileResult {
        path: rel_display(&canonical_root, &target),
        content,
        total_lines,
        truncated,
    })
}

#[tauri::command]
async fn read_file(
    path: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
    state: tauri::State<'_, AppState>,
) -> Result<ReadFileResult, String> {
    let root = get_workspace_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || read_file_sync(root, path, start_line, end_line))
        .await
        .map_err(|e| format!("Ошибка потока: {e}"))?
}

fn edit_file_sync(
    root: PathBuf,
    undo_stack: Arc<Mutex<Vec<UndoEntry>>>,
    next_undo_id: Arc<AtomicU64>,
    path: String,
    target: Option<String>,
    replacement: Option<String>,
    content: Option<String>,
    replace_all: Option<bool>,
    append: Option<bool>,
) -> Result<EditFileResult, String> {
    let (canonical_root, file_path) = resolve_writable_in_workspace(&root, &path)?;
    let existed = file_path.exists();
    let before = if existed {
        let meta = fs::metadata(&file_path)
            .map_err(|e| format!("Не удалось проверить файл для правки: {e}"))?;
        if meta.len() > MAX_EDIT_FILE_BYTES {
            return Err(format!(
                "Файл слишком большой для редактирования ({} МБ, лимит 4 МБ)",
                meta.len() / (1024 * 1024)
            ));
        }
        fs::read_to_string(&file_path)
            .map_err(|e| format!("Не удалось прочитать файл для правки: {e}"))?
    } else {
        String::new()
    };

    let eol = detect_dominant_eol(&before);
    let uses_crlf = eol == "\r\n";
    let replace_all = replace_all.unwrap_or(false);

    let (after, replacements) = if let Some(tgt) = target.as_deref() {
        if !existed {
            return Err("Файл не существует: передай content, чтобы создать его".to_string());
        }
        if tgt.is_empty() {
            return Err("Поле target пустое".to_string());
        }
        let rep = replacement.as_deref().unwrap_or("");
        let direct_count = before.matches(tgt).count();
        if direct_count > 0 {
            let fixed_replacement = convert_eol(rep, eol);
            let after = if replace_all {
                before.replace(tgt, &fixed_replacement)
            } else {
                before.replacen(tgt, &fixed_replacement, 1)
            };
            let replacements = if replace_all { direct_count } else { 1 };
            (after, replacements)
        } else {
            // CRLF vs LF mismatch: match on LF-normalized text, then restore the file's EOL.
            let normalized_before = before.replace("\r\n", "\n");
            let normalized_target = tgt.replace("\r\n", "\n");
            if normalized_target.is_empty() {
                return Err("Поле target пустое".to_string());
            }
            let count = normalized_before.matches(&normalized_target).count();
            if count == 0 {
                return Err(
                    "Фрагмент target не найден в файле (проверь пробелы и переводы строк)".to_string(),
                );
            }
            let normalized_replacement = rep.replace("\r\n", "\n");
            let replaced = if replace_all {
                normalized_before.replace(&normalized_target, &normalized_replacement)
            } else {
                normalized_before.replacen(&normalized_target, &normalized_replacement, 1)
            };
            let after = if uses_crlf {
                convert_eol(&replaced, "\r\n")
            } else {
                replaced
            };
            let replacements = if replace_all { count } else { 1 };
            (after, replacements)
        }
    } else if let Some(full) = content {
        let after = if append.unwrap_or(false) && existed {
            let trimmed_before = before.trim_end_matches(&['\r', '\n'][..]);
            let piece = convert_eol(&full, eol);
            if trimmed_before.is_empty() {
                format!("{piece}{eol}")
            } else {
                format!("{trimmed_before}{eol}{piece}{eol}")
            }
        } else if existed {
            convert_eol(&full, eol)
        } else {
            full
        };
        (after, 1)
    } else {
        return Err("Нужно указать либо target + replacement, либо content".to_string());
    };

    if let Some(parent) = file_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Не удалось создать папку для файла: {e}"))?;
    }
    let label = rel_display(&canonical_root, &file_path);
    let snapshot_id = if before.len() <= MAX_UNDO_FILE_BYTES as usize {
        Some(push_undo(
            &undo_stack,
            &next_undo_id,
            label.clone(),
            UndoAction::Write {
                abs_path: file_path.clone(),
                prev_bytes: if existed { Some(before.as_bytes().to_vec()) } else { None },
            },
        ))
    } else {
        None
    };
    fs::write(&file_path, &after).map_err(|e| format!("Не удалось записать файл: {e}"))?;

    let diff = build_compact_diff(&label, &before, &after);
    Ok(EditFileResult {
        path: label,
        created: !existed,
        diff,
        replacements,
        snapshot_id,
    })
}

#[tauri::command]
async fn edit_file(
    path: String,
    target: Option<String>,
    replacement: Option<String>,
    content: Option<String>,
    replace_all: Option<bool>,
    append: Option<bool>,
    approval_token: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<EditFileResult, String> {
    require_approval(&state, "edit_file", ActionKind::Edit, approval_token.as_deref())?;
    let root = get_workspace_root(&state)?;
    let undo_stack = state.undo_stack.clone();
    let next_undo_id = state.next_undo_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        edit_file_sync(
            root,
            undo_stack,
            next_undo_id,
            path,
            target,
            replacement,
            content,
            replace_all,
            append,
        )
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

fn multi_edit_sync(
    root: PathBuf,
    undo_stack: Arc<Mutex<Vec<UndoEntry>>>,
    next_undo_id: Arc<AtomicU64>,
    path: String,
    edits: Vec<TextEditOp>,
) -> Result<EditFileResult, String> {
    if edits.is_empty() {
        return Err("Список правок edits пуст".to_string());
    }
    let (canonical_root, file_path) = resolve_writable_in_workspace(&root, &path)?;
    if !file_path.exists() || !file_path.is_file() {
        return Err("Файл не найден для multi_edit".to_string());
    }
    let meta = fs::metadata(&file_path)
        .map_err(|e| format!("Не удалось проверить файл для правок: {e}"))?;
    if meta.len() > MAX_EDIT_FILE_BYTES {
        return Err(format!(
            "Файл слишком большой для редактирования ({} МБ, лимит 4 МБ)",
            meta.len() / (1024 * 1024)
        ));
    }
    let before = fs::read_to_string(&file_path)
        .map_err(|e| format!("Не удалось прочитать файл для правок: {e}"))?;
    let eol = detect_dominant_eol(&before);
    let uses_crlf = eol == "\r\n";
    let mut after = before.clone();
    let mut total_replacements = 0usize;

    for (idx, op) in edits.iter().enumerate() {
        if op.target.is_empty() {
            return Err(format!("Правка #{}: пустой target", idx + 1));
        }
        let direct_count = after.matches(&op.target).count();
        if direct_count > 0 {
            let fixed_rep = convert_eol(&op.replacement, eol);
            after = after.replace(&op.target, &fixed_rep);
            total_replacements += direct_count;
        } else {
            let normalized_after = after.replace("\r\n", "\n");
            let normalized_target = op.target.replace("\r\n", "\n");
            let count = normalized_after.matches(&normalized_target).count();
            if count == 0 {
                return Err(format!(
                    "Правка #{}: фрагмент target не найден (изменения не применены)",
                    idx + 1
                ));
            }
            let normalized_rep = op.replacement.replace("\r\n", "\n");
            let replaced = normalized_after.replace(&normalized_target, &normalized_rep);
            after = if uses_crlf {
                convert_eol(&replaced, "\r\n")
            } else {
                replaced
            };
            total_replacements += count;
        }
    }

    let label = rel_display(&canonical_root, &file_path);
    let snapshot_id = if before.len() <= MAX_UNDO_FILE_BYTES as usize {
        Some(push_undo(
            &undo_stack,
            &next_undo_id,
            label.clone(),
            UndoAction::Write {
                abs_path: file_path.clone(),
                prev_bytes: Some(before.as_bytes().to_vec()),
            },
        ))
    } else {
        None
    };

    fs::write(&file_path, &after).map_err(|e| format!("Не удалось записать файл: {e}"))?;
    let diff = build_compact_diff(&label, &before, &after);
    Ok(EditFileResult {
        path: label,
        created: false,
        diff,
        replacements: total_replacements,
        snapshot_id,
    })
}

#[tauri::command]
async fn multi_edit(
    path: String,
    edits: Vec<TextEditOp>,
    approval_token: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<EditFileResult, String> {
    require_approval(&state, "multi_edit", ActionKind::Edit, approval_token.as_deref())?;
    let root = get_workspace_root(&state)?;
    let undo_stack = state.undo_stack.clone();
    let next_undo_id = state.next_undo_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        multi_edit_sync(root, undo_stack, next_undo_id, path, edits)
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

fn collect_walk_files(root: &Path, dir: &Path, out: &mut Vec<PathBuf>, max_files: usize) {
    collect_walk_files_depth(root, dir, out, max_files, 0);
}

fn collect_walk_files_depth(
    root: &Path,
    dir: &Path,
    out: &mut Vec<PathBuf>,
    max_files: usize,
    depth: usize,
) {
    if out.len() >= max_files || depth >= MAX_WALK_DEPTH {
        return;
    }
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    for entry_res in entries {
        if out.len() >= max_files {
            return;
        }
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            if SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            collect_walk_files_depth(root, &path, out, max_files, depth + 1);
        } else if meta.is_file() && path.starts_with(root) {
            out.push(path);
        }
    }
}

fn wildcard_match(pattern_lc: &str, text_lc: &str) -> bool {
    if !pattern_lc.contains('*') && !pattern_lc.contains('?') {
        return text_lc.contains(pattern_lc);
    }
    let p: Vec<char> = pattern_lc.chars().collect();
    let t: Vec<char> = text_lc.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_idx, mut match_idx) = (None, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

#[tauri::command]
async fn search_text(
    query: String,
    path: Option<String>,
    file_pattern: Option<String>,
    case_sensitive: Option<bool>,
    context_lines: Option<usize>,
    max_results: Option<usize>,
    state: tauri::State<'_, AppState>,
) -> Result<SearchTextResult, String> {
    let clean_query = query.trim().to_string();
    if clean_query.is_empty() {
        return Err("Пустой поисковый запрос".to_string());
    }
    let root = get_workspace_root(&state)?;
    let pat_opt = file_pattern
        .map(|s| s.trim().to_lowercase().replace('\\', "/"))
        .filter(|s| !s.is_empty());
    let is_case_sensitive = case_sensitive.unwrap_or(false);
    let ctx_n = context_lines.unwrap_or(0).min(3);

    tauri::async_runtime::spawn_blocking(move || -> Result<SearchTextResult, String> {
        let canonical_root = root
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
        let start_dir = resolve_existing_in_workspace(&canonical_root, &path.unwrap_or_default())?;
        let limit = max_results.unwrap_or(40).clamp(1, 120);
        let query_lc = clean_query.to_lowercase();

        let mut files = Vec::new();
        if start_dir.is_file() {
            files.push(start_dir);
        } else {
            collect_walk_files(&canonical_root, &start_dir, &mut files, 3000);
        }

        let mut matches = Vec::new();
        let mut truncated = false;
        for fp in files {
            if matches.len() >= limit {
                truncated = true;
                break;
            }
            let rel = rel_display(&canonical_root, &fp);
            if let Some(ref pat) = pat_opt {
                let rel_lc = rel.to_lowercase();
                let name_lc = fp
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_lowercase();
                if !wildcard_match(pat, &rel_lc) && !wildcard_match(pat, &name_lc) {
                    continue;
                }
            }
            let meta = match fs::metadata(&fp) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if meta.len() > MAX_SEARCH_FILE_BYTES {
                continue;
            }
            let raw = match fs::read(&fp) {
                Ok(b) => b,
                Err(_) => continue,
            };
            let text = match String::from_utf8(raw) {
                Ok(s) => s,
                Err(_) => continue,
            };
            let all_lines: Vec<&str> = text.lines().collect();
            for (idx, line) in all_lines.iter().enumerate() {
                let found = if is_case_sensitive {
                    line.contains(&clean_query)
                } else {
                    line.to_lowercase().contains(&query_lc)
                };
                if found {
                    let (clipped, _) = truncate_utf8(line.trim(), 240);
                    let context = if ctx_n > 0 {
                        let start = idx.saturating_sub(ctx_n);
                        let end = (idx + ctx_n + 1).min(all_lines.len());
                        let snippet = all_lines[start..end]
                            .iter()
                            .enumerate()
                            .map(|(off, l)| {
                                let ln = start + off + 1;
                                let mark = if start + off == idx { ">" } else { " " };
                                let (cl, _) = truncate_utf8(l, 200);
                                format!("{mark}{ln}: {cl}")
                            })
                            .collect::<Vec<_>>()
                            .join("\n");
                        Some(snippet)
                    } else {
                        None
                    };
                    matches.push(SearchMatch {
                        path: rel.clone(),
                        line: idx + 1,
                        text: clipped,
                        context,
                    });
                    if matches.len() >= limit {
                        truncated = true;
                        break;
                    }
                }
            }
        }

        Ok(SearchTextResult {
            query: clean_query,
            matches,
            truncated,
        })
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReplaceInFilesItem {
    path: String,
    replacements: usize,
    snapshot_id: Option<u64>,
    diff: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReplaceInFilesResult {
    dry_run: bool,
    files_changed: usize,
    total_replacements: usize,
    items: Vec<ReplaceInFilesItem>,
    truncated: bool,
}

#[tauri::command]
async fn replace_in_files(
    target: String,
    replacement: String,
    path: Option<String>,
    file_pattern: Option<String>,
    dry_run: Option<bool>,
    approval_token: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<ReplaceInFilesResult, String> {
    if target.is_empty() {
        return Err("Укажи непустую строку target для замены.".to_string());
    }
    let is_dry = dry_run.unwrap_or(false);
    if !is_dry {
        require_approval(&state, "replace_in_files", ActionKind::Edit, approval_token.as_deref())?;
    }
    let root = get_workspace_root(&state)?;
    let undo_handle = state.undo_stack.clone();
    let next_undo_id = state.next_undo_id.clone();
    let pat_opt = file_pattern
        .map(|s| s.trim().to_lowercase().replace('\\', "/"))
        .filter(|s| !s.is_empty());

    tauri::async_runtime::spawn_blocking(move || -> Result<ReplaceInFilesResult, String> {
        let canonical_root = root
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
        let start_dir = resolve_existing_in_workspace(&canonical_root, &path.unwrap_or_default())?;
        let mut files = Vec::new();
        if start_dir.is_file() {
            files.push(start_dir);
        } else {
            collect_walk_files(&canonical_root, &start_dir, &mut files, 3000);
        }

        let norm_target = target.replace("\r\n", "\n");
        let norm_repl = replacement.replace("\r\n", "\n");
        let mut items = Vec::new();
        let mut total_replacements = 0usize;
        let mut truncated = false;
        let max_files = 30usize;

        for fp in files {
            let rel = rel_display(&canonical_root, &fp);
            if let Some(ref pat) = pat_opt {
                let rel_lc = rel.to_lowercase();
                let name_lc = fp
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_lowercase();
                if !wildcard_match(pat, &rel_lc) && !wildcard_match(pat, &name_lc) {
                    continue;
                }
            }
            let meta = match fs::metadata(&fp) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if meta.len() > MAX_EDIT_FILE_BYTES as u64 {
                continue;
            }
            let raw = match fs::read(&fp) {
                Ok(b) => b,
                Err(_) => continue,
            };
            let before = match String::from_utf8(raw.clone()) {
                Ok(s) => s,
                Err(_) => continue,
            };
            let norm_before = before.replace("\r\n", "\n");
            let count = norm_before.matches(&norm_target).count();
            if count == 0 {
                continue;
            }
            if items.len() >= max_files {
                truncated = true;
                break;
            }
            let eol = detect_dominant_eol(&before);
            let norm_after = norm_before.replace(&norm_target, &norm_repl);
            let diff = build_compact_diff(&rel, &norm_before, &norm_after);
            let snapshot_id = if !is_dry {
                let after = convert_eol(&norm_after, eol);
                let sid = if (raw.len() as u64) <= MAX_UNDO_FILE_BYTES {
                    Some(push_undo(
                        &undo_handle,
                        &next_undo_id,
                        format!("Массовая замена: {rel}"),
                        UndoAction::Write {
                            abs_path: fp.clone(),
                            prev_bytes: Some(raw),
                        },
                    ))
                } else {
                    None
                };
                fs::write(&fp, after.as_bytes())
                    .map_err(|e| format!("Не удалось записать {rel}: {e}"))?;
                sid
            } else {
                None
            };
            total_replacements += count;
            items.push(ReplaceInFilesItem {
                path: rel,
                replacements: count,
                snapshot_id,
                diff,
            });
        }

        Ok(ReplaceInFilesResult {
            dry_run: is_dry,
            files_changed: items.len(),
            total_replacements,
            items,
            truncated,
        })
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

fn copy_dir_recursive(src: &Path, dst: &Path, depth: usize) -> Result<(), String> {
    if depth > MAX_WALK_DEPTH {
        return Err("Слишком глубокая вложенность папок при копировании.".to_string());
    }
    fs::create_dir_all(dst).map_err(|e| format!("Не удалось создать папку: {e}"))?;
    for entry in fs::read_dir(src).map_err(|e| format!("Не удалось прочитать папку: {e}"))? {
        let entry = entry.map_err(|e| format!("Ошибка чтения элемента: {e}"))?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if SKIP_DIRS.contains(&name_str.as_ref()) {
            continue;
        }
        let from_p = entry.path();
        let to_p = dst.join(&name);
        let meta = fs::symlink_metadata(&from_p)
            .map_err(|e| format!("Ошибка проверки файла: {e}"))?;
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            copy_dir_recursive(&from_p, &to_p, depth + 1)?;
        } else {
            fs::copy(&from_p, &to_p).map_err(|e| format!("Не удалось скопировать файл: {e}"))?;
        }
    }
    Ok(())
}

#[tauri::command]
async fn copy_file(
    from: String,
    to: String,
    approval_token: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<FileOpResult, String> {
    require_approval(&state, "copy_file", ActionKind::Edit, approval_token.as_deref())?;
    let root = get_workspace_root(&state)?;
    let undo_handle = state.undo_stack.clone();
    let next_undo_id = state.next_undo_id.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<FileOpResult, String> {
        let canonical_root = root
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
        let src = resolve_existing_in_workspace(&canonical_root, &from)?;
        let (_, dst) = resolve_writable_in_workspace(&canonical_root, &to)?;
        if src == dst {
            return Err("Исходный и целевой пути совпадают.".to_string());
        }
        if src.is_dir() && dst.starts_with(&src) {
            return Err("Нельзя скопировать папку внутрь самой себя.".to_string());
        }
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Не удалось создать папку назначения: {e}"))?;
        }
        let rel_from = rel_display(&canonical_root, &src);
        let rel_to = rel_display(&canonical_root, &dst);
        let snapshot_id = if src.is_file() {
            let prev_bytes = if dst.is_file() {
                fs::read(&dst).ok().filter(|b| (b.len() as u64) <= MAX_UNDO_FILE_BYTES)
            } else {
                None
            };
            fs::copy(&src, &dst).map_err(|e| format!("Не удалось скопировать файл: {e}"))?;
            Some(push_undo(
                &undo_handle,
                &next_undo_id,
                format!("Копия {rel_from} → {rel_to}"),
                UndoAction::Write {
                    abs_path: dst,
                    prev_bytes,
                },
            ))
        } else {
            if dst.exists() {
                return Err("Целевая папка уже существует.".to_string());
            }
            copy_dir_recursive(&src, &dst, 0)?;
            None
        };
        Ok(FileOpResult {
            ok: true,
            path: rel_from,
            to: Some(rel_to),
            snapshot_id,
        })
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

#[tauri::command]
async fn mkdir_workspace(
    path: String,
    approval_token: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<FileOpResult, String> {
    require_approval(&state, "mkdir_workspace", ActionKind::Edit, approval_token.as_deref())?;
    let root = get_workspace_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<FileOpResult, String> {
        let canonical_root = root
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
        let rel = normalize_relative(&path)?;
        if rel.as_os_str().is_empty() {
            return Err("Укажи имя создаваемой папки.".to_string());
        }
        let target = canonical_root.join(&rel);
        fs::create_dir_all(&target).map_err(|e| format!("Не удалось создать папку: {e}"))?;
        let canonical = target
            .canonicalize()
            .map_err(|e| format!("Не удалось проверить созданную папку: {e}"))?;
        if !canonical.starts_with(&canonical_root) {
            return Err("Папка выходит за пределы рабочей области.".to_string());
        }
        Ok(FileOpResult {
            ok: true,
            path: rel_display(&canonical_root, &canonical),
            to: None,
            snapshot_id: None,
        })
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

#[tauri::command]
async fn find_files(
    pattern: String,
    path: Option<String>,
    max_results: Option<usize>,
    state: tauri::State<'_, AppState>,
) -> Result<FindFilesResult, String> {
    let clean_pat = pattern.trim().to_string();
    if clean_pat.is_empty() {
        return Err("Укажи имя или маску файла (например *.pdf)".to_string());
    }
    let root = get_workspace_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<FindFilesResult, String> {
        let canonical_root = root
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
        let start_dir = resolve_existing_in_workspace(&canonical_root, &path.unwrap_or_default())?;
        let limit = max_results.unwrap_or(60).clamp(1, 200);
        let pat_lc = clean_pat.to_lowercase().replace('\\', "/");

        let mut all_files = Vec::new();
        collect_walk_files(&canonical_root, &start_dir, &mut all_files, 5000);

        let mut found = Vec::new();
        let mut truncated = false;
        for fp in all_files {
            let rel = rel_display(&canonical_root, &fp);
            let rel_lc = rel.to_lowercase();
            let name_lc = fp
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_lowercase();
            if wildcard_match(&pat_lc, &rel_lc) || wildcard_match(&pat_lc, &name_lc) {
                found.push(rel);
                if found.len() >= limit {
                    truncated = true;
                    break;
                }
            }
        }

        Ok(FindFilesResult {
            pattern: clean_pat,
            files: found,
            truncated,
        })
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

#[tauri::command]
async fn move_file(
    from: String,
    to: String,
    approval_token: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<FileOpResult, String> {
    require_approval(&state, "move_file", ActionKind::Edit, approval_token.as_deref())?;
    let root = get_workspace_root(&state)?;
    let undo_stack = state.undo_stack.clone();
    let next_undo_id = state.next_undo_id.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<FileOpResult, String> {
        let canonical_root = root
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
        let from_abs = resolve_existing_in_workspace(&canonical_root, &from)?;
        if from_abs == canonical_root {
            return Err("Нельзя переместить корневую рабочую папку".to_string());
        }
        let (_, to_abs) = resolve_writable_in_workspace(&canonical_root, &to)?;
        if to_abs.exists() {
            return Err("Целевой путь уже существует".to_string());
        }
        if let Some(parent) = to_abs.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Не удалось создать папку назначения: {e}"))?;
        }
        let from_rel = rel_display(&canonical_root, &from_abs);
        let to_rel = rel_display(&canonical_root, &to_abs);
        fs::rename(&from_abs, &to_abs)
            .map_err(|e| format!("Не удалось переместить файл: {e}"))?;
        let snapshot_id = Some(push_undo(
            &undo_stack,
            &next_undo_id,
            format!("{from_rel} → {to_rel}"),
            UndoAction::Move { from_abs, to_abs },
        ));
        Ok(FileOpResult {
            ok: true,
            path: from_rel,
            to: Some(to_rel),
            snapshot_id,
        })
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

#[tauri::command]
async fn delete_file(
    path: String,
    approval_token: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<FileOpResult, String> {
    require_approval(&state, "delete_file", ActionKind::ExecOrDelete, approval_token.as_deref())?;
    let root = get_workspace_root(&state)?;
    let undo_stack = state.undo_stack.clone();
    let next_undo_id = state.next_undo_id.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<FileOpResult, String> {
        let canonical_root = root
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
        let target = resolve_existing_in_workspace(&canonical_root, &path)?;
        if !target.is_file() {
            return Err("Удалять можно только отдельные файлы (не папки)".to_string());
        }
        let rel = rel_display(&canonical_root, &target);
        let meta = fs::metadata(&target).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
        let snapshot_id = if meta.len() <= MAX_UNDO_FILE_BYTES {
            fs::read(&target).ok().map(|prev_bytes| {
                push_undo(
                    &undo_stack,
                    &next_undo_id,
                    rel.clone(),
                    UndoAction::Delete {
                        abs_path: target.clone(),
                        prev_bytes,
                    },
                )
            })
        } else {
            None
        };
        fs::remove_file(&target).map_err(|e| format!("Не удалось удалить файл: {e}"))?;
        Ok(FileOpResult {
            ok: true,
            path: rel,
            to: None,
            snapshot_id,
        })
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

#[tauri::command]
async fn undo_snapshot(id: u64, state: tauri::State<'_, AppState>) -> Result<UndoResult, String> {
    let root = get_workspace_root(&state)?;
    let undo_stack = state.undo_stack.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<UndoResult, String> {
        let (label, action) = {
            let stack = undo_stack
                .lock()
                .map_err(|_| "Не удалось получить историю откатов".to_string())?;
            let entry = stack
                .iter()
                .find(|e| e.id == id)
                .ok_or_else(|| "Снимок для отката не найден или уже применён".to_string())?;
            let cloned_action = match &entry.action {
                UndoAction::Write { abs_path, prev_bytes } => UndoAction::Write {
                    abs_path: abs_path.clone(),
                    prev_bytes: prev_bytes.clone(),
                },
                UndoAction::Move { from_abs, to_abs } => UndoAction::Move {
                    from_abs: from_abs.clone(),
                    to_abs: to_abs.clone(),
                },
                UndoAction::Delete { abs_path, prev_bytes } => UndoAction::Delete {
                    abs_path: abs_path.clone(),
                    prev_bytes: prev_bytes.clone(),
                },
            };
            (entry.label.clone(), cloned_action)
        };

        match action {
            UndoAction::Write {
                abs_path,
                prev_bytes,
            } => {
                let (_, validated) =
                    resolve_writable_in_workspace(&root, &abs_path.to_string_lossy())?;
                if let Some(bytes) = prev_bytes {
                    if let Some(parent) = validated.parent() {
                        fs::create_dir_all(parent)
                            .map_err(|e| format!("Не удалось создать папку для отката: {e}"))?;
                    }
                    fs::write(&validated, bytes)
                        .map_err(|e| format!("Не удалось восстановить файл: {e}"))?;
                } else if validated.exists() {
                    fs::remove_file(&validated)
                        .map_err(|e| format!("Не удалось удалить созданный файл: {e}"))?;
                }
            }
            UndoAction::Move { from_abs, to_abs } => {
                let (_, validated_from) =
                    resolve_writable_in_workspace(&root, &from_abs.to_string_lossy())?;
                let (_, validated_to) =
                    resolve_writable_in_workspace(&root, &to_abs.to_string_lossy())?;
                if !validated_to.exists() {
                    return Err("Файл уже перемещён или удалён".to_string());
                }
                if let Some(parent) = validated_from.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("Не удалось создать исходную папку: {e}"))?;
                }
                fs::rename(&validated_to, &validated_from)
                    .map_err(|e| format!("Не удалось вернуть файл на место: {e}"))?;
            }
            UndoAction::Delete {
                abs_path,
                prev_bytes,
            } => {
                let (_, validated) =
                    resolve_writable_in_workspace(&root, &abs_path.to_string_lossy())?;
                if let Some(parent) = validated.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("Не удалось создать папку для восстановления: {e}"))?;
                }
                fs::write(&validated, prev_bytes)
                    .map_err(|e| format!("Не удалось восстановить удалённый файл: {e}"))?;
            }
        }

        // Remove from stack only after the undo operation succeeded.
        if let Ok(mut stack) = undo_stack.lock() {
            if let Some(pos) = stack.iter().position(|e| e.id == id) {
                stack.remove(pos);
            }
        }

        Ok(UndoResult { ok: true, label })
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

#[tauri::command]
async fn read_project_rules(
    for_editing: Option<bool>,
    state: tauri::State<'_, AppState>,
) -> Result<Option<ProjectRulesResult>, String> {
    let root = get_workspace_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<Option<ProjectRulesResult>, String> {
        let canonical_root = root
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
        for name in ["AGENTS.md", ".aezakami.md"] {
            let candidate = canonical_root.join(name);
            let Ok(canonical_candidate) = candidate.canonicalize() else {
                continue;
            };
            if !canonical_candidate.starts_with(&canonical_root) || !canonical_candidate.is_file() {
                continue;
            }
            let file = fs::File::open(&canonical_candidate)
                .map_err(|e| format!("Не удалось открыть {name}: {e}"))?;
            let editing = for_editing.unwrap_or(false);
            let limit = if editing { MAX_EDIT_FILE_BYTES } else { MAX_RULES_BYTES as u64 };
            let mut raw = Vec::new();
            file.take(limit + 1).read_to_end(&mut raw)
                .map_err(|e| format!("Не удалось прочитать {name}: {e}"))?;
            if raw.len() as u64 > limit {
                if editing {
                    return Err(format!("{name} слишком большой для редактирования."));
                }
                raw.truncate(limit as usize);
                if let Err(e) = std::str::from_utf8(&raw) {
                    if e.error_len().is_none() {
                        raw.truncate(e.valid_up_to());
                    }
                }
            }
            let content = String::from_utf8(raw)
                .map_err(|_| format!("Для {name} нужна кодировка UTF-8."))?;
            if !content.trim().is_empty() {
                return Ok(Some(ProjectRulesResult { filename: name.to_string(), content }));
            }
        }
        Ok(None)
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

#[tauri::command]
async fn git_info(
    action: String,
    full: Option<bool>,
    state: tauri::State<'_, AppState>,
) -> Result<RunCommandResult, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (action, full, state);
        return Err("Локальный Git недоступен на Android. Используй облачное подключение GitHub.".to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
    let root = get_workspace_root(&state)?;
    let mode = action.trim().to_lowercase();
    let args: Vec<&str> = match mode.as_str() {
        "status" => vec!["status", "--short", "--branch"],
        "diff" => {
            if full.unwrap_or(false) {
                vec!["diff"]
            } else {
                vec!["diff", "--stat"]
            }
        }
        "log" => vec!["log", "-n", "12", "--oneline", "--decorate"],
        _ => return Err("Допустимые действия git_info: status, diff, log".to_string()),
    };
    let label = format!("git {}", args.join(" "));

    tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new("git");
        sanitize_child_env(&mut cmd);
        cmd.args([
            "--no-pager",
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "diff.external=",
        ])
        .args(&args)
        .current_dir(&root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Не удалось запустить git: {e}"))?;

        let (tx_out, rx_out) = mpsc::channel();
        let (tx_err, rx_err) = mpsc::channel();
        if let Some(stdout) = child.stdout.take() {
            spawn_capped_reader(stdout, tx_out);
        }
        if let Some(stderr) = child.stderr.take() {
            spawn_capped_reader(stderr, tx_err);
        }

        let started = Instant::now();
        let timeout = Duration::from_secs(GIT_CMD_TIMEOUT_SECS);
        let mut timed_out = false;
        let exit_code = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.code(),
                Ok(None) => {
                    if started.elapsed() >= timeout {
                        timed_out = true;
                        kill_process_tree(&mut child);
                        break None;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(_) => break None,
            }
        };

        let out_bytes = rx_out.recv_timeout(Duration::from_secs(2)).unwrap_or_default();
        let err_bytes = rx_err.recv_timeout(Duration::from_secs(2)).unwrap_or_default();

        let mut combined = String::new();
        let out_str = String::from_utf8_lossy(&out_bytes);
        let err_str = String::from_utf8_lossy(&err_bytes);
        if !out_str.trim().is_empty() {
            combined.push_str(out_str.trim_end());
        }
        if !err_str.trim().is_empty() {
            if !combined.is_empty() {
                combined.push_str("\n\n[stderr]\n");
            }
            combined.push_str(err_str.trim_end());
        }
        if timed_out {
            if !combined.is_empty() {
                combined.push_str("\n\n");
            }
            combined.push_str("[git остановлен по таймауту 15 сек]");
        }
        let (text, truncated) = truncate_utf8(&combined, MAX_CMD_BYTES);
        Ok(RunCommandResult {
            command: label,
            exit_code,
            timed_out,
            output: text,
            truncated,
        })
    })
    .await
    .map_err(|e| format!("Ошибка выполнения git: {e}"))?
    }
}

#[cfg(not(target_os = "android"))]
fn spawn_streaming_reader(
    mut pipe: impl Read + Send + 'static,
    tx: mpsc::Sender<Vec<u8>>,
    app: Option<tauri::AppHandle>,
    call_id: Option<String>,
    stream_name: &'static str,
) {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let mut emitted_bytes = 0usize;
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    let remaining = (MAX_CMD_BYTES * 2).saturating_sub(buf.len());
                    if remaining > 0 {
                        buf.extend_from_slice(&chunk[..n.min(remaining)]);
                    }
                    if emitted_bytes < MAX_CMD_BYTES {
                        if let (Some(ref app_h), Some(ref cid)) = (&app, &call_id) {
                            let piece = String::from_utf8_lossy(&chunk[..n]).into_owned();
                            emitted_bytes += n;
                            let _ = app_h.emit(
                                "agent-cmd-output",
                                serde_json::json!({
                                    "callId": cid,
                                    "stream": stream_name,
                                    "chunk": piece,
                                }),
                            );
                        }
                    }
                }
                Err(ref e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let _ = tx.send(buf);
    });
}

#[tauri::command]
fn cancel_running_command(
    call_id: String,
    state: tauri::State<'_, AppState>,
) -> Result<bool, String> {
    let cid = call_id.trim();
    if cid.is_empty() {
        return Ok(false);
    }
    if let Ok(map) = state.active_cmd_cancels.lock() {
        if let Some(flag) = map.get(cid) {
            flag.store(true, Ordering::Relaxed);
            return Ok(true);
        }
    }
    Ok(false)
}

#[tauri::command]
async fn git_branch(
    action: String,
    name: Option<String>,
    approval_token: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<RunCommandResult, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (action, name, approval_token, state);
        return Err("Локальный Git недоступен на Android.".to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
        let act = action.trim().to_lowercase();
        let branch_name = name.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        if act != "list" {
            require_approval(&state, "git_branch", ActionKind::Edit, approval_token.as_deref())?;
        }
        let args: Vec<String> = match act.as_str() {
            "list" => vec!["branch".into(), "-a".into(), "--no-color".into()],
            "create" => {
                let b = branch_name.ok_or("Укажи имя новой ветки.")?;
                if b.starts_with('-') || b.contains(char::is_whitespace) {
                    return Err("Некорректное имя ветки.".to_string());
                }
                vec!["checkout".into(), "-b".into(), b]
            }
            "checkout" | "switch" => {
                let b = branch_name.ok_or("Укажи имя ветки для переключения.")?;
                if b.starts_with('-') || b.contains(char::is_whitespace) {
                    return Err("Некорректное имя ветки.".to_string());
                }
                vec!["checkout".into(), b]
            }
            _ => return Err("Допустимые действия git_branch: list, create, checkout".to_string()),
        };
        let label = format!("git {}", args.join(" "));
        let root = get_workspace_root(&state)?;
        tauri::async_runtime::spawn_blocking(move || -> Result<RunCommandResult, String> {
            let mut cmd = Command::new("git");
            sanitize_child_env(&mut cmd);
            cmd.args(["--no-pager", "--no-optional-locks"])
                .args(&args)
                .current_dir(&root)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x08000000);
            }
            let out = cmd.output().map_err(|e| format!("Не удалось запустить git: {e}"))?;
            let mut combined = String::new();
            let s_out = String::from_utf8_lossy(&out.stdout);
            let s_err = String::from_utf8_lossy(&out.stderr);
            if !s_out.trim().is_empty() {
                combined.push_str(s_out.trim_end());
            }
            if !s_err.trim().is_empty() {
                if !combined.is_empty() {
                    combined.push_str("\n\n[stderr]\n");
                }
                combined.push_str(s_err.trim_end());
            }
            let (text, truncated) = truncate_utf8(&combined, MAX_CMD_BYTES);
            Ok(RunCommandResult {
                command: label,
                exit_code: out.status.code(),
                timed_out: false,
                output: text,
                truncated,
            })
        })
        .await
        .map_err(|e| format!("Ошибка потока git: {e}"))?
    }
}

#[tauri::command]
async fn git_commit(
    message: String,
    paths: Option<Vec<String>>,
    all: Option<bool>,
    approval_token: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<RunCommandResult, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (message, paths, all, approval_token, state);
        return Err("Локальный Git недоступен на Android.".to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
        require_approval(&state, "git_commit", ActionKind::Edit, approval_token.as_deref())?;
        let msg = message.trim().to_string();
        if msg.is_empty() {
            return Err("Укажи текст коммита.".to_string());
        }
        let root = get_workspace_root(&state)?;
        let stage_paths = paths.unwrap_or_default();
        let stage_all = all.unwrap_or(stage_paths.is_empty());
        tauri::async_runtime::spawn_blocking(move || -> Result<RunCommandResult, String> {
            let run_git = |git_args: &[&str]| -> Result<std::process::Output, String> {
                let mut cmd = Command::new("git");
                sanitize_child_env(&mut cmd);
                cmd.args(["--no-pager"])
                    .args(git_args)
                    .current_dir(&root)
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                #[cfg(target_os = "windows")]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x08000000);
                }
                cmd.output().map_err(|e| format!("Не удалось запустить git: {e}"))
            };

            if !stage_paths.is_empty() {
                let mut add_args: Vec<&str> = vec!["add", "--"];
                for p in &stage_paths {
                    let clean = p.trim();
                    if !clean.is_empty() {
                        add_args.push(clean);
                    }
                }
                let add_out = run_git(&add_args)?;
                if !add_out.status.success() {
                    return Err(format!(
                        "Не удалось добавить файлы в индекс: {}",
                        String::from_utf8_lossy(&add_out.stderr).trim()
                    ));
                }
            } else if stage_all {
                let add_out = run_git(&["add", "-A"])?;
                if !add_out.status.success() {
                    return Err(format!(
                        "Не удалось добавить изменения: {}",
                        String::from_utf8_lossy(&add_out.stderr).trim()
                    ));
                }
            }

            let out = run_git(&["commit", "-m", &msg])?;
            let mut combined = String::new();
            let s_out = String::from_utf8_lossy(&out.stdout);
            let s_err = String::from_utf8_lossy(&out.stderr);
            if !s_out.trim().is_empty() {
                combined.push_str(s_out.trim_end());
            }
            if !s_err.trim().is_empty() {
                if !combined.is_empty() {
                    combined.push_str("\n\n[stderr]\n");
                }
                combined.push_str(s_err.trim_end());
            }
            let (text, truncated) = truncate_utf8(&combined, MAX_CMD_BYTES);
            Ok(RunCommandResult {
                command: format!("git commit -m \"{msg}\""),
                exit_code: out.status.code(),
                timed_out: false,
                output: text,
                truncated,
            })
        })
        .await
        .map_err(|e| format!("Ошибка потока git: {e}"))?
    }
}

#[tauri::command]
async fn clipboard_read(
    approval_token: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (approval_token, state);
        return Err("Чтение системного буфера обмена доступно только на ПК.".to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
        require_approval(&state, "clipboard_read", ActionKind::ExecOrDelete, approval_token.as_deref())?;
        tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
            let run_try = |bin: &str, args: &[&str]| -> Option<String> {
                let mut cmd = Command::new(bin);
                sanitize_child_env(&mut cmd);
                cmd.args(args).stdin(Stdio::null());
                #[cfg(target_os = "windows")]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x08000000);
                }
                let out = cmd.output().ok()?;
                if out.status.success() {
                    Some(String::from_utf8_lossy(&out.stdout).into_owned())
                } else {
                    None
                }
            };
            #[cfg(target_os = "windows")]
            let res = run_try("powershell", &["-NoProfile", "-Command", "Get-Clipboard -Raw"]);
            #[cfg(target_os = "macos")]
            let res = run_try("pbpaste", &[]);
            #[cfg(target_os = "linux")]
            let res = run_try("wl-paste", &["--no-newline"])
                .or_else(|| run_try("xclip", &["-o", "-selection", "clipboard"]))
                .or_else(|| run_try("xsel", &["--clipboard", "--output"]));

            let text = res.ok_or_else(|| {
                "Не удалось прочитать буфер обмена (на Linux требуется wl-paste, xclip или xsel).".to_string()
            })?;
            let (clipped, _) = truncate_utf8(&text, MAX_READ_BYTES);
            Ok(clipped)
        })
        .await
        .map_err(|e| format!("Ошибка потока буфера: {e}"))?
    }
}

#[tauri::command]
async fn clipboard_write(
    text: String,
    approval_token: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<bool, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (text, approval_token, state);
        return Err("Запись в системный буфер обмена доступна только на ПК.".to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
        require_approval(&state, "clipboard_write", ActionKind::Edit, approval_token.as_deref())?;
        tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
            use std::io::Write;
            let run_pipe = |bin: &str, args: &[&str]| -> bool {
                let mut cmd = Command::new(bin);
                sanitize_child_env(&mut cmd);
                cmd.args(args)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                #[cfg(target_os = "windows")]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x08000000);
                }
                let Ok(mut child) = cmd.spawn() else {
                    return false;
                };
                if let Some(mut stdin) = child.stdin.take() {
                    let _ = stdin.write_all(text.as_bytes());
                }
                child.wait().map(|s| s.success()).unwrap_or(false)
            };
            #[cfg(target_os = "windows")]
            let ok = run_pipe("clip", &[]);
            #[cfg(target_os = "macos")]
            let ok = run_pipe("pbcopy", &[]);
            #[cfg(target_os = "linux")]
            let ok = run_pipe("wl-copy", &[])
                || run_pipe("xclip", &["-i", "-selection", "clipboard"])
                || run_pipe("xsel", &["--clipboard", "--input"]);

            if ok {
                Ok(true)
            } else {
                Err("Не удалось записать в буфер обмена (на Linux требуется wl-copy, xclip или xsel).".to_string())
            }
        })
        .await
        .map_err(|e| format!("Ошибка потока буфера: {e}"))?
    }
}

#[cfg(not(target_os = "android"))]
fn spawn_capped_reader(mut pipe: impl Read + Send + 'static, tx: mpsc::Sender<Vec<u8>>) {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    let remaining = (MAX_CMD_BYTES * 2).saturating_sub(buf.len());
                    if remaining > 0 {
                        buf.extend_from_slice(&chunk[..n.min(remaining)]);
                    }
                }
                Err(ref e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let _ = tx.send(buf);
    });
}

#[cfg(not(target_os = "android"))]
pub(crate) fn kill_process_tree(child: &mut std::process::Child) {
    #[cfg(unix)]
    {
        let pid = child.id();
        let _ = Command::new("kill")
            .args(["-9", &format!("-{pid}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let pid = child.id();
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .creation_flags(0x08000000)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(not(target_os = "android"))]
fn spawn_shell_command(root: &Path, cmd_str: &str) -> Result<std::process::Child, String> {
    let clean_root = strip_windows_verbatim(root);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let utf8_cmd = format!("chcp 65001 >nul & {cmd_str}");
        return Command::new("cmd")
            .raw_arg("/C")
            .raw_arg(utf8_cmd)
            .creation_flags(0x08000000)
            .current_dir(&clean_root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Не удалось запустить команду: {e}"));
    }
    #[cfg(not(target_os = "windows"))]
    {
        let (shell_path, shell_flag) = if Path::new("/bin/zsh").exists() {
            ("/bin/zsh", "-lc")
        } else {
            ("/bin/sh", "-c")
        };
        let mut cmd = Command::new(shell_path);
        sanitize_child_env(&mut cmd);
        cmd.arg(shell_flag)
            .arg(cmd_str)
            .current_dir(&clean_root)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        cmd.spawn()
            .map_err(|e| format!("Не удалось запустить команду: {e}"))
    }
}

#[tauri::command]
async fn run_command(
    command: String,
    timeout_secs: Option<u64>,
    call_id: Option<String>,
    approval_token: Option<String>,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<RunCommandResult, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (command, timeout_secs, call_id, approval_token, app, state);
        return Err("Терминал недоступен на Android.".to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
    require_approval(&state, "run_command", ActionKind::ExecOrDelete, approval_token.as_deref())?;
    let cmd_str = command.trim().to_string();
    if cmd_str.is_empty() {
        return Err("Пустая команда".to_string());
    }
    let effective_timeout_secs = timeout_secs
        .unwrap_or(DEFAULT_CMD_TIMEOUT_SECS)
        .clamp(5, MAX_CMD_TIMEOUT_SECS);
    let cmd_timeout = Duration::from_secs(effective_timeout_secs);
    let root = get_workspace_root(&state)?;
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancels_map = state.active_cmd_cancels.clone();
    let cid_clean = call_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if let Some(ref cid) = cid_clean {
        let mut map = cancels_map
            .lock()
            .map_err(|_| "Не удалось зарегистрировать отмену команды".to_string())?;
        if map.contains_key(cid) {
            return Err(format!("Команда с идентификатором {cid} уже выполняется."));
        }
        map.insert(cid.clone(), cancel_flag.clone());
    }

    struct CancelGuard {
        map: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
        cid: Option<String>,
    }
    impl Drop for CancelGuard {
        fn drop(&mut self) {
            if let Some(ref cid) = self.cid {
                if let Ok(mut map) = self.map.lock() {
                    map.remove(cid);
                }
            }
        }
    }

    let cancels_for_guard = cancels_map.clone();
    let cid_for_guard = cid_clean.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _guard = CancelGuard {
            map: cancels_for_guard,
            cid: cid_for_guard,
        };
        let mut child = spawn_shell_command(&root, &cmd_str)?;

        let (out_tx, out_rx) = mpsc::channel::<Vec<u8>>();
        let (err_tx, err_rx) = mpsc::channel::<Vec<u8>>();
        match child.stdout.take() {
            Some(pipe) => spawn_streaming_reader(pipe, out_tx, Some(app.clone()), cid_clean.clone(), "stdout"),
            None => drop(out_tx),
        }
        match child.stderr.take() {
            Some(pipe) => spawn_streaming_reader(pipe, err_tx, Some(app.clone()), cid_clean.clone(), "stderr"),
            None => drop(err_tx),
        }

        let start = Instant::now();
        let mut timed_out = false;
        let mut cancelled = false;
        let exit_code = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.code(),
                Ok(None) => {
                    if cancel_flag.load(Ordering::Relaxed) {
                        cancelled = true;
                        kill_process_tree(&mut child);
                        break None;
                    }
                    if start.elapsed() >= cmd_timeout {
                        timed_out = true;
                        kill_process_tree(&mut child);
                        break None;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(e) => {
                    kill_process_tree(&mut child);
                    return Err(format!("Ошибка ожидания команды: {e}"));
                }
            }
        };

        if let Some(ref cid) = cid_clean {
            if let Ok(mut map) = cancels_map.lock() {
                map.remove(cid);
            }
        }

        // Never block forever on pipe readers: descendants may keep descriptors open.
        let drain_timeout = Duration::from_secs(2);
        let stdout_bytes = out_rx.recv_timeout(drain_timeout).unwrap_or_default();
        let stderr_bytes = err_rx.recv_timeout(drain_timeout).unwrap_or_default();

        let mut combined = String::new();
        let out_str = String::from_utf8_lossy(&stdout_bytes);
        let err_str = String::from_utf8_lossy(&stderr_bytes);
        if !out_str.trim().is_empty() {
            combined.push_str(out_str.trim_end());
        }
        if !err_str.trim().is_empty() {
            if !combined.is_empty() {
                combined.push_str("\n\n[stderr]\n");
            }
            combined.push_str(err_str.trim_end());
        }
        if cancelled {
            if !combined.is_empty() {
                combined.push('\n');
            }
            combined.push_str("[Остановлено пользователем]");
        } else if timed_out {
            if !combined.is_empty() {
                combined.push('\n');
            }
            combined.push_str(&format!(
                "[Таймаут: команда остановлена через {effective_timeout_secs} сек]"
            ));
        }

        let (output, truncated) = truncate_utf8(&combined, MAX_CMD_BYTES);
        Ok(RunCommandResult {
            command: cmd_str,
            exit_code,
            timed_out,
            output,
            truncated,
        })
    })
    .await
    .map_err(|e| format!("Ошибка потока команды: {e}"))?;
    result
    }
}

#[tauri::command]
async fn inspect_folder(
    path: Option<String>,
    max_depth: Option<usize>,
    state: tauri::State<'_, AppState>,
) -> Result<documents::InspectFolderResult, String> {
    let root = get_workspace_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let canonical_root = root
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
        let target_dir = match path.as_deref().map(str::trim) {
            Some(p) if !p.is_empty() && p != "." => resolve_existing_in_workspace(&canonical_root, p)?,
            _ => canonical_root.clone(),
        };
        documents::inspect_folder_impl(&canonical_root, &target_dir, max_depth.unwrap_or(2), SKIP_DIRS)
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

#[tauri::command]
async fn read_document(
    path: String,
    sheet: Option<String>,
    start_row: Option<usize>,
    max_rows: Option<usize>,
    offset_chars: Option<usize>,
    max_chars: Option<usize>,
    state: tauri::State<'_, AppState>,
) -> Result<documents::ReadDocumentResult, String> {
    let root = get_workspace_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let canonical_root = root
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
        let target = resolve_existing_in_workspace(&canonical_root, &path)?;
        let rel = rel_display(&canonical_root, &target);
        documents::read_document_impl(
            &target,
            &rel,
            sheet,
            start_row,
            max_rows,
            offset_chars,
            max_chars,
        )
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

#[cfg(not(target_os = "android"))]
fn snapshot_workspace_files(canonical_root: &Path) -> HashMap<String, (u64, u128)> {
    let mut files = Vec::new();
    collect_walk_files(canonical_root, canonical_root, &mut files, 2_000);
    let mut map = HashMap::with_capacity(files.len());
    for fp in files {
        let rel = rel_display(canonical_root, &fp);
        if let Ok(meta) = fs::metadata(&fp) {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            map.insert(rel, (meta.len(), mtime));
        }
    }
    map
}

#[cfg(not(target_os = "android"))]
fn spawn_script_process(
    root: &Path,
    runtime: &str,
    script_abs: &Path,
    args: &[String],
) -> Result<std::process::Child, String> {
    let (program, prefix_args): (&str, Vec<&str>) = match runtime {
        "python" => {
            #[cfg(target_os = "windows")]
            {
                ("python", vec![])
            }
            #[cfg(not(target_os = "windows"))]
            {
                ("python3", vec![])
            }
        }
        "node" => ("node", vec![]),
        "shell" => {
            #[cfg(target_os = "windows")]
            {
                ("powershell", vec!["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
            }
            #[cfg(not(target_os = "windows"))]
            {
                if Path::new("/bin/bash").exists() {
                    ("/bin/bash", vec![])
                } else {
                    ("/bin/sh", vec![])
                }
            }
        }
        other => {
            return Err(format!(
                "Неподдерживаемая среда скрипта: {other} (доступны python, node, shell)"
            ));
        }
    };

    let clean_root = strip_windows_verbatim(root);
    let clean_script = strip_windows_verbatim(script_abs);
    let mut cmd = Command::new(program);
    sanitize_child_env(&mut cmd);
    if runtime == "python" {
        cmd.env("PYTHONIOENCODING", "utf-8");
        cmd.env("PYTHONUTF8", "1");
    }
    for a in &prefix_args {
        cmd.arg(a);
    }
    cmd.arg(&clean_script);
    for a in args {
        cmd.arg(a);
    }
    cmd.current_dir(&clean_root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    cmd.spawn().map_err(|e| {
        if e.kind() == ErrorKind::NotFound {
            format!("Интерпретатор «{program}» не найден в системе. Установи его или выбери другую среду.")
        } else {
            format!("Не удалось запустить скрипт ({program}): {e}")
        }
    })
}

#[tauri::command]
async fn run_script(
    runtime: String,
    filename: Option<String>,
    code: Option<String>,
    args: Option<Vec<String>>,
    timeout_secs: Option<u64>,
    call_id: Option<String>,
    approval_token: Option<String>,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<RunScriptResult, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (runtime, filename, code, args, timeout_secs, call_id, approval_token, app, state);
        return Err("Запуск скриптов недоступен на Android.".to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
    require_approval(&state, "run_script", ActionKind::ExecOrDelete, approval_token.as_deref())?;
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancels_map = state.active_cmd_cancels.clone();
    let cid_clean = call_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if let Some(ref cid) = cid_clean {
        if let Ok(mut map) = cancels_map.lock() {
            map.insert(cid.clone(), cancel_flag.clone());
        }
    }
    let rt = runtime.trim().to_lowercase();
    let default_ext = match rt.as_str() {
        "python" => "py",
        "node" => "mjs",
        "shell" => {
            #[cfg(target_os = "windows")]
            {
                "ps1"
            }
            #[cfg(not(target_os = "windows"))]
            {
                "sh"
            }
        }
        other => {
            return Err(format!(
                "Неподдерживаемая среда скрипта: {other} (доступны python, node, shell)"
            ));
        }
    };

    let effective_timeout_secs = timeout_secs
        .unwrap_or(DEFAULT_CMD_TIMEOUT_SECS)
        .clamp(5, MAX_CMD_TIMEOUT_SECS);
    let cmd_timeout = Duration::from_secs(effective_timeout_secs);
    let root = get_workspace_root(&state)?;
    let undo_stack = state.undo_stack.clone();
    let next_undo_id = state.next_undo_id.clone();
    let script_args = args.unwrap_or_default();

    tauri::async_runtime::spawn_blocking(move || -> Result<RunScriptResult, String> {
        let canonical_root = root
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;

        let (script_abs, script_rel, snapshot_id) = if let Some(src) = code {
            let rel_target = filename
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| {
                    let millis = std::time::SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_millis())
                        .unwrap_or(0);
                    let seq = next_undo_id.fetch_add(1, Ordering::Relaxed) + 1;
                    format!("_scripts/run_{millis}_{seq}.{default_ext}")
                });
            let (_, abs_path) = resolve_writable_in_workspace(&canonical_root, &rel_target)?;
            if let Some(parent) = abs_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Не удалось создать папку для скрипта: {e}"))?;
            }
            let prev_bytes = if abs_path.exists() {
                fs::read(&abs_path).ok()
            } else {
                None
            };
            let rel = rel_display(&canonical_root, &abs_path);
            let snap = Some(push_undo(
                &undo_stack,
                &next_undo_id,
                rel.clone(),
                UndoAction::Write {
                    abs_path: abs_path.clone(),
                    prev_bytes,
                },
            ));
            fs::write(&abs_path, src.as_bytes())
                .map_err(|e| format!("Не удалось сохранить скрипт: {e}"))?;
            (abs_path, rel, snap)
        } else {
            let rel_target = filename
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Укажи либо code, либо filename существующего скрипта".to_string())?;
            let abs_path = resolve_existing_in_workspace(&canonical_root, rel_target)?;
            let rel = rel_display(&canonical_root, &abs_path);
            (abs_path, rel, None)
        };

        let before_snap = snapshot_workspace_files(&canonical_root);
        let mut child = spawn_script_process(&canonical_root, &rt, &script_abs, &script_args)?;

        let (out_tx, out_rx) = mpsc::channel::<Vec<u8>>();
        let (err_tx, err_rx) = mpsc::channel::<Vec<u8>>();
        match child.stdout.take() {
            Some(pipe) => spawn_streaming_reader(pipe, out_tx, Some(app.clone()), cid_clean.clone(), "stdout"),
            None => drop(out_tx),
        }
        match child.stderr.take() {
            Some(pipe) => spawn_streaming_reader(pipe, err_tx, Some(app.clone()), cid_clean.clone(), "stderr"),
            None => drop(err_tx),
        }

        let start = Instant::now();
        let mut timed_out = false;
        let mut cancelled = false;
        let exit_code = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.code(),
                Ok(None) => {
                    if cancel_flag.load(Ordering::Relaxed) {
                        cancelled = true;
                        kill_process_tree(&mut child);
                        break None;
                    }
                    if start.elapsed() >= cmd_timeout {
                        timed_out = true;
                        kill_process_tree(&mut child);
                        break None;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(e) => {
                    kill_process_tree(&mut child);
                    return Err(format!("Ошибка ожидания скрипта: {e}"));
                }
            }
        };

        if let Some(ref cid) = cid_clean {
            if let Ok(mut map) = cancels_map.lock() {
                map.remove(cid);
            }
        }

        let drain_timeout = Duration::from_secs(2);
        let stdout_bytes = out_rx.recv_timeout(drain_timeout).unwrap_or_default();
        let stderr_bytes = err_rx.recv_timeout(drain_timeout).unwrap_or_default();

        let mut combined = String::new();
        let out_str = String::from_utf8_lossy(&stdout_bytes);
        let err_str = String::from_utf8_lossy(&stderr_bytes);
        if !out_str.trim().is_empty() {
            combined.push_str(out_str.trim_end());
        }
        if !err_str.trim().is_empty() {
            if !combined.is_empty() {
                combined.push_str("\n\n[stderr]\n");
            }
            combined.push_str(err_str.trim_end());
        }
        if cancelled {
            if !combined.is_empty() {
                combined.push('\n');
            }
            combined.push_str("[Остановлено пользователем]");
        } else if timed_out {
            if !combined.is_empty() {
                combined.push('\n');
            }
            combined.push_str(&format!(
                "[Таймаут: скрипт остановлен через {effective_timeout_secs} сек]"
            ));
        }

        let after_snap = snapshot_workspace_files(&canonical_root);
        let mut created_files = Vec::new();
        let mut modified_files = Vec::new();
        for (rel_p, meta_after) in &after_snap {
            if rel_p == &script_rel {
                continue;
            }
            match before_snap.get(rel_p) {
                None => created_files.push(rel_p.clone()),
                Some(meta_before) if meta_before != meta_after => {
                    modified_files.push(rel_p.clone());
                }
                _ => {}
            }
        }
        created_files.sort();
        modified_files.sort();
        created_files.truncate(30);
        modified_files.truncate(30);

        let (output, truncated) = truncate_utf8(&combined, MAX_CMD_BYTES);
        Ok(RunScriptResult {
            runtime: rt,
            script_path: script_rel,
            exit_code,
            timed_out,
            output,
            truncated,
            created_files,
            modified_files,
            snapshot_id,
        })
    })
    .await
    .map_err(|e| format!("Ошибка потока скрипта: {e}"))?
    }
}

#[tauri::command]
async fn open_in_os(
    path: String,
    reveal: Option<bool>,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = (path, reveal, state);
        return Err("Открытие в проводнике ПК недоступно на Android.".to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
    let root = get_workspace_root(&state)?;
    let reveal_flag = reveal.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let canonical_root = root
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
        let trimmed = path.trim();
        let target = if trimmed.is_empty() || trimmed == "." {
            canonical_root.clone()
        } else {
            resolve_existing_in_workspace(&canonical_root, trimmed)?
        };
        let open_path = strip_windows_verbatim(&target);

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            if reveal_flag && open_path.is_file() {
                Command::new("explorer")
                    .arg(format!("/select,{}", open_path.to_string_lossy()))
                    .creation_flags(0x08000000)
                    .spawn()
                    .map_err(|e| format!("Не удалось открыть проводник: {e}"))?;
            } else {
                let to_open = if reveal_flag && open_path.is_file() {
                    open_path.parent().unwrap_or(&open_path).to_path_buf()
                } else {
                    open_path
                };
                Command::new("rundll32")
                    .arg("url.dll,FileProtocolHandler")
                    .arg(&to_open)
                    .creation_flags(0x08000000)
                    .spawn()
                    .map_err(|e| format!("Не удалось открыть файл: {e}"))?;
            }
        }
        #[cfg(target_os = "macos")]
        {
            let mut cmd = Command::new("open");
            if reveal_flag && open_path.is_file() {
                cmd.arg("-R");
            }
            cmd.arg(&open_path)
                .spawn()
                .map_err(|e| format!("Не удалось открыть файл: {e}"))?;
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let to_open = if reveal_flag && open_path.is_file() {
                open_path.parent().unwrap_or(&open_path).to_path_buf()
            } else {
                open_path
            };
            let mut cmd = Command::new("xdg-open");
            sanitize_child_env(&mut cmd);
            cmd.arg(&to_open)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("Не удалось открыть файл: {e}"))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
    }
}

#[tauri::command]
async fn open_html_preview(html: String, filename: Option<String>) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = (html, filename);
        return Err("На Android превью открывается через системный мост.".to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
        if html.len() > 8 * 1024 * 1024 {
            return Err("HTML-превью слишком большое.".to_string());
        }
        let raw_name = filename.unwrap_or_else(|| "preview.html".to_string());
        let stem: String = raw_name
            .chars()
            .filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_' || *c == '.')
            .collect();
        let clean_name = if stem.is_empty() {
            "aezakami-preview.html".to_string()
        } else if stem.to_ascii_lowercase().ends_with(".html") || stem.to_ascii_lowercase().ends_with(".htm") {
            format!("aezakami-{stem}")
        } else {
            format!("aezakami-{stem}.html")
        };

        tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            let path = std::env::temp_dir().join(clean_name);
            fs::write(&path, html.as_bytes())
                .map_err(|e| format!("Не удалось сохранить превью: {e}"))?;
            let path_str = path.to_string_lossy().to_string();

            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                Command::new("rundll32")
                    .arg("url.dll,FileProtocolHandler")
                    .arg(&path_str)
                    .creation_flags(0x08000000)
                    .spawn()
                    .map_err(|e| format!("Не удалось открыть браузер: {e}"))?;
            }
            #[cfg(target_os = "macos")]
            {
                Command::new("open")
                    .arg(&path_str)
                    .spawn()
                    .map_err(|e| format!("Не удалось открыть браузер: {e}"))?;
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            {
                let mut cmd = Command::new("xdg-open");
                sanitize_child_env(&mut cmd);
                cmd.arg(&path_str)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .map_err(|e| format!("Не удалось открыть браузер: {e}"))?;
            }
            Ok(())
        })
        .await
        .map_err(|e| format!("Ошибка потока: {e}"))?
    }
}

#[tauri::command]
async fn open_temp_file_base64(base64_data: String, filename: String) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = (base64_data, filename);
        return Err("На Android файлы открываются через системный мост.".to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
        const ALLOWED_EXTS: &[&str] = &[
            "pdf", "html", "htm", "svg", "docx", "pptx", "xlsx", "csv", "tsv", "txt", "md",
            "png", "jpg", "jpeg", "webp", "mp4", "webm",
        ];
        if base64_data.len() > 35 * 1024 * 1024 {
            return Err("Файл слишком большой (лимит 25 МБ).".to_string());
        }
        let stem: String = filename
            .trim()
            .chars()
            .filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_' || *c == '.')
            .collect();
        let ext = Path::new(&stem)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if !ALLOWED_EXTS.contains(&ext.as_str()) {
            return Err("Этот тип файла нельзя открыть напрямую.".to_string());
        }
        let base_stem: String = Path::new(&stem)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("document")
            .chars()
            .take(64)
            .collect();
        let safe_stem = if base_stem.is_empty() {
            "document".to_string()
        } else {
            base_stem
        };
        let ts = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let clean_name = format!("aezakami-{ts}-{safe_stem}.{ext}");
        tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            use std::io::Write;
            let trimmed = base64_data.trim();
            let payload = if trimmed.get(..5).is_some_and(|p| p.eq_ignore_ascii_case("data:")) {
                trimmed.split_once(',').map(|(_, p)| p).unwrap_or(trimmed)
            } else {
                trimmed
            };
            let bytes = decode_base64(payload)?;
            if bytes.is_empty() || bytes.len() > 25 * 1024 * 1024 {
                return Err("Некорректный размер файла.".to_string());
            }
            let tmp_dir = std::env::temp_dir().join(format!("aezakami-preview-{ts}-{}", std::process::id()));
            fs::create_dir_all(&tmp_dir).map_err(|e| format!("Не удалось создать папку предпросмотра: {e}"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&tmp_dir, fs::Permissions::from_mode(0o700));
            }
            let path = tmp_dir.join(clean_name);
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .map_err(|e| format!("Не удалось создать временный файл: {e}"))?;
            file.write_all(&bytes)
                .map_err(|e| format!("Не удалось сохранить файл: {e}"))?;
            drop(file);
            let path_str = path.to_string_lossy().to_string();

            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                Command::new("rundll32")
                    .arg("url.dll,FileProtocolHandler")
                    .arg(&path_str)
                    .creation_flags(0x08000000)
                    .spawn()
                    .map_err(|e| format!("Не удалось открыть файл: {e}"))?;
            }
            #[cfg(target_os = "macos")]
            {
                Command::new("open")
                    .arg(&path_str)
                    .spawn()
                    .map_err(|e| format!("Не удалось открыть файл: {e}"))?;
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            {
                let mut cmd = Command::new("xdg-open");
                sanitize_child_env(&mut cmd);
                cmd.arg(&path_str)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .map_err(|e| format!("Не удалось открыть файл: {e}"))?;
            }
            Ok(())
        })
        .await
        .map_err(|e| format!("Ошибка потока: {e}"))?
    }
}

#[tauri::command]
async fn open_external_url(url: String) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        let _ = url;
        return Err("На Android ссылки открываются через системный мост.".to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
    let trimmed = url.trim().to_string();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("tg://")) {
        return Err("Разрешены только ссылки http://, https:// или tg://".to_string());
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '"' || c == '`')
    {
        return Err("Некорректная ссылка".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            Command::new("rundll32")
                .arg("url.dll,FileProtocolHandler")
                .arg(&trimmed)
                .creation_flags(0x08000000)
                .spawn()
                .map_err(|e| format!("Не удалось открыть ссылку: {e}"))?;
        }
        #[cfg(target_os = "macos")]
        {
            Command::new("open")
                .arg(&trimmed)
                .spawn()
                .map_err(|e| format!("Не удалось открыть ссылку: {e}"))?;
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let mut cmd = Command::new("xdg-open");
            sanitize_child_env(&mut cmd);
            cmd.arg(&trimmed)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("Не удалось открыть ссылку: {e}"))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
    }
}

const MAX_IMAGE_BYTES: u64 = 1_500_000;
const MAX_PDF_BASE64_BYTES: usize = 12 * 1024 * 1024;
const MAX_ARCHIVE_ENTRY_BYTES: usize = 32_000;
const MAX_FETCH_CHARS: usize = 16_000;

pub(crate) fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let trimmed = input.trim();
    let payload = if trimmed.len() >= 5 && trimmed[..5].eq_ignore_ascii_case("data:") {
        match trimmed.find(',') {
            Some(idx) => &trimmed[idx + 1..],
            None => return Err("Некорректный data URL base64".to_string()),
        }
    } else {
        trimmed
    };
    let clean: Vec<u8> = payload
        .bytes()
        .filter(|b| !matches!(b, b' ' | b'\n' | b'\r' | b'\t'))
        .collect();
    if clean.is_empty() {
        return Err("Пустые base64-данные".to_string());
    }
    if clean.len() % 4 != 0 {
        return Err("Некорректная длина base64-строки".to_string());
    }
    let val = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for chunk in clean.chunks_exact(4) {
        let a = val(chunk[0]).ok_or_else(|| "Некорректный символ base64".to_string())?;
        let b = val(chunk[1]).ok_or_else(|| "Некорректный символ base64".to_string())?;
        let c = if chunk[2] == b'=' {
            None
        } else {
            Some(val(chunk[2]).ok_or_else(|| "Некорректный символ base64".to_string())?)
        };
        let d = if chunk[3] == b'=' {
            None
        } else {
            Some(val(chunk[3]).ok_or_else(|| "Некорректный символ base64".to_string())?)
        };
        if c.is_none() && d.is_some() {
            return Err("Некорректный padding base64".to_string());
        }
        out.push((a << 2) | (b >> 4));
        if let Some(cv) = c {
            out.push(((b & 0x0f) << 4) | (cv >> 2));
            if let Some(dv) = d {
                out.push(((cv & 0x03) << 6) | dv);
            }
        }
    }
    Ok(out)
}

#[tauri::command]
async fn extract_pdf_base64(
    base64_data: String,
    max_chars: Option<usize>,
) -> Result<String, String> {
    if base64_data.len() > 17 * 1024 * 1024 {
        return Err("PDF-файл слишком большой (лимит 12 МБ).".to_string());
    }
    let limit = max_chars.unwrap_or(60_000).clamp(1_000, 120_000);
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let bytes = decode_base64(&base64_data)?;
        if bytes.is_empty() {
            return Err("PDF-файл пуст.".to_string());
        }
        if bytes.len() > MAX_PDF_BASE64_BYTES {
            return Err("PDF-файл слишком большой (лимит 12 МБ).".to_string());
        }
        let extracted = std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem(&bytes))
            .map_err(|_| "Не удалось безопасно разобрать PDF-файл.".to_string())?
            .map_err(|e| format!("Не удалось извлечь текст из PDF: {e}"))?;

        let mut collapsed = String::with_capacity(extracted.len().min(limit + 64));
        let mut blank_run = 0usize;
        for line in extracted.lines() {
            let trimmed = line.trim_end();
            if trimmed.is_empty() {
                blank_run += 1;
                if blank_run <= 1 && !collapsed.is_empty() {
                    collapsed.push('\n');
                }
            } else {
                blank_run = 0;
                collapsed.push_str(trimmed);
                collapsed.push('\n');
            }
            if collapsed.chars().count() >= limit {
                break;
            }
        }
        let final_text: String = collapsed.trim().chars().take(limit).collect();
        Ok(final_text)
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

fn is_sensitive_dir_path(path: &Path) -> bool {
    const BLOCKED_ROOTS: &[&str] = &[
        "/etc", "/proc", "/sys", "/dev", "/boot", "/root", "/usr", "/bin", "/sbin", "/lib",
        "/lib64",
    ];
    let s = path.to_string_lossy();
    if BLOCKED_ROOTS
        .iter()
        .any(|root| s == *root || s.starts_with(&format!("{root}/")))
    {
        return true;
    }
    path.components().any(|c| {
        matches!(
            c.as_os_str().to_str(),
            Some(".ssh") | Some(".gnupg")
        )
    })
}

#[cfg(any(test, all(unix, not(any(target_os = "macos", target_os = "android")))))]
fn parse_kde_theme_from_config(kde: &str) -> Option<&'static str> {
    let mut in_general = false;
    for raw_line in kde.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_general = line[1..line.len() - 1].trim().eq_ignore_ascii_case("General");
            continue;
        }
        if !in_general {
            continue;
        }
        if let Some((key, value)) = line.split_once('=') {
            let key_lc = key.trim().to_ascii_lowercase();
            if key_lc == "colorscheme" || key_lc == "lookandfeelpackage" {
                let val_lc = value.trim().to_ascii_lowercase();
                if val_lc.contains("dark") || val_lc.contains("vapor") {
                    return Some("dark");
                }
            }
        }
    }
    None
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((bytes.len() + 2) / 3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct QuickWorkspaceOption {
    id: String,
    label: String,
    path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowseDirEntry {
    name: String,
    path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowseDirResult {
    current: String,
    parent: Option<String>,
    dirs: Vec<BrowseDirEntry>,
}

#[tauri::command]
async fn browse_directories(path: String) -> Result<BrowseDirResult, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<BrowseDirResult, String> {
        let p = PathBuf::from(path.trim());
        let canonical = p
            .canonicalize()
            .map_err(|e| format!("Папка недоступна: {e}"))?;
        if !canonical.is_dir() {
            return Err("Указанный путь не является папкой".to_string());
        }
        let s = canonical.to_string_lossy();
        if is_sensitive_dir_path(&canonical)
            && (s == "/proc"
                || s.starts_with("/proc/")
                || s == "/sys"
                || s.starts_with("/sys/")
                || s == "/dev"
                || s.starts_with("/dev/"))
        {
            return Err("Системная папка недоступна".to_string());
        }
        let mut dirs = Vec::new();
        let rd = fs::read_dir(&canonical).map_err(|e| format!("Нет доступа к папке: {e}"))?;
        for entry in rd.flatten() {
            let entry_path = entry.path();
            if entry_path.is_dir() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') {
                    continue;
                }
                dirs.push(BrowseDirEntry {
                    name,
                    path: entry_path.to_string_lossy().into_owned(),
                });
            }
        }
        dirs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        dirs.truncate(200);
        let parent = canonical
            .parent()
            .filter(|par| par.as_os_str() != canonical.as_os_str())
            .map(|par| par.to_string_lossy().into_owned());
        Ok(BrowseDirResult {
            current: canonical.to_string_lossy().into_owned(),
            parent,
            dirs,
        })
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

#[tauri::command]
async fn create_directory(parent: String, name: String) -> Result<BrowseDirEntry, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<BrowseDirEntry, String> {
        let clean_name = name.trim();
        if clean_name.is_empty()
            || clean_name == "."
            || clean_name == ".."
            || clean_name.contains('/')
            || clean_name.contains('\\')
            || clean_name.contains('\0')
        {
            return Err("Некорректное имя папки.".to_string());
        }
        let parent_p = PathBuf::from(parent.trim())
            .canonicalize()
            .map_err(|e| format!("Родительская папка недоступна: {e}"))?;
        if is_sensitive_dir_path(&parent_p) {
            return Err("Нельзя создавать папки внутри системного каталога.".to_string());
        }
        let target = parent_p.join(clean_name);
        if is_sensitive_dir_path(&target) {
            return Err("Нельзя создавать защищённую системную папку.".to_string());
        }
        fs::create_dir_all(&target).map_err(|e| format!("Не удалось создать папку: {e}"))?;
        let canonical = target.canonicalize().unwrap_or(target);
        Ok(BrowseDirEntry {
            name: clean_name.to_string(),
            path: canonical.to_string_lossy().into_owned(),
        })
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

#[tauri::command]
async fn resolve_workspace_file_abs(
    path: String,
    state: tauri::State<'_, AppState>,
) -> Result<String, String> {
    let root = get_workspace_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let canonical_root = root
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
        let target = resolve_existing_in_workspace(&canonical_root, &path)?;
        if !target.is_file() {
            return Err("Указанный путь не является файлом.".to_string());
        }
        Ok(target.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

#[tauri::command]
fn get_quick_workspaces() -> Vec<QuickWorkspaceOption> {
    #[cfg(target_os = "android")]
    {
        return Vec::new();
    }
    #[cfg(not(target_os = "android"))]
    {
    let mut list = Vec::new();
    if let Ok(home) = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")) {
        let p = PathBuf::from(&home);
        if p.is_dir() {
            list.push(QuickWorkspaceOption {
                id: "home".to_string(),
                label: "Домашняя папка".to_string(),
                path: p.to_string_lossy().into_owned(),
            });
        }
    }
    #[cfg(target_os = "windows")]
    {
        let root_drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".to_string());
        let root_path = format!("{root_drive}\\");
        if Path::new(&root_path).is_dir() {
            list.push(QuickWorkspaceOption {
                id: "root".to_string(),
                label: format!("Корневой диск ({root_path})"),
                path: root_path,
            });
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if Path::new("/").is_dir() {
            list.push(QuickWorkspaceOption {
                id: "root".to_string(),
                label: "Корневая папка (/)".to_string(),
                path: "/".to_string(),
            });
        }
    }
    list
    }
}

#[tauri::command]
fn get_system_theme(window: tauri::Window) -> String {
    #[cfg(target_os = "android")]
    {
        let _ = window;
        return "dark".to_string();
    }
    #[cfg(not(target_os = "android"))]
    match window.theme() {
        Ok(tauri::Theme::Dark) => "dark".to_string(),
        Ok(tauri::Theme::Light) => {
            #[cfg(all(unix, not(target_os = "macos")))]
            {
                // WebKitGTK/Tauri on KDE/SteamOS sometimes reports Light even when Plasma is dark.
                if let Ok(home) = std::env::var("HOME") {
                    if let Ok(kde) = fs::read_to_string(PathBuf::from(home).join(".config/kdeglobals")) {
                        if let Some(theme) = parse_kde_theme_from_config(&kde) {
                            return theme.to_string();
                        }
                    }
                }
            }
            "light".to_string()
        }
        Ok(_) | Err(_) => "dark".to_string(),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReadImageResult {
    path: String,
    mime_type: String,
    size_bytes: u64,
    data_url: String,
}

#[tauri::command]
async fn read_image(
    path: String,
    state: tauri::State<'_, AppState>,
) -> Result<ReadImageResult, String> {
    let root = get_workspace_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<ReadImageResult, String> {
        let canonical_root = root
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
        let target = resolve_existing_in_workspace(&canonical_root, &path)?;
        let ext = target
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_lowercase();
        let mime_type = match ext.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            _ => {
                return Err(format!(
                    "Неподдерживаемый формат изображения (.{ext}). Поддерживаются png, jpg, webp, gif."
                ));
            }
        };
        let file = fs::File::open(&target)
            .map_err(|e| format!("Не удалось открыть изображение: {e}"))?;
        let meta = file.metadata()
            .map_err(|e| format!("Не удалось прочитать метаданные файла: {e}"))?;
        if !meta.is_file() {
            return Err("Указанный путь не является файлом изображения. Укажи точный путь к PNG/JPG/WebP/GIF.".to_string());
        }
        if meta.len() > MAX_IMAGE_BYTES {
            return Err(format!(
                "Изображение слишком большое ({} КБ, лимит {} КБ)",
                meta.len() / 1024,
                MAX_IMAGE_BYTES / 1024
            ));
        }
        let mut bytes = Vec::with_capacity(meta.len().min(MAX_IMAGE_BYTES) as usize);
        std::io::Read::take(file, MAX_IMAGE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("Не удалось прочитать изображение: {e}"))?;
        if (bytes.len() as u64) > MAX_IMAGE_BYTES {
            return Err(format!(
                "Изображение слишком большое (лимит {} КБ)",
                MAX_IMAGE_BYTES / 1024
            ));
        }
        let b64 = encode_base64(&bytes);
        let rel = rel_display(&canonical_root, &target);
        Ok(ReadImageResult {
            path: rel,
            mime_type: mime_type.to_string(),
            size_bytes: bytes.len() as u64,
            data_url: format!("data:{mime_type};base64,{b64}"),
        })
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ArchiveEntryInfo {
    name: String,
    size: u64,
    is_dir: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InspectArchiveResult {
    path: String,
    mode: String,
    entries: Vec<ArchiveEntryInfo>,
    entry_name: Option<String>,
    content: Option<String>,
    truncated: bool,
}

#[tauri::command]
async fn inspect_archive(
    path: String,
    entry: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<InspectArchiveResult, String> {
    let root = get_workspace_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<InspectArchiveResult, String> {
        let canonical_root = root
            .canonicalize()
            .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
        let target = resolve_existing_in_workspace(&canonical_root, &path)?;
        if !target.is_file() {
            return Err("Указанный путь не является файлом архива".to_string());
        }
        let rel = rel_display(&canonical_root, &target);
        let file = fs::File::open(&target).map_err(|e| format!("Не удалось открыть архив: {e}"))?;
        let mut archive =
            zip::ZipArchive::new(file).map_err(|e| format!("Файл не является ZIP-архивом: {e}"))?;

        if let Some(req_entry) = entry.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let mut zf = archive
                .by_name(req_entry)
                .map_err(|_| format!("Файл «{req_entry}» не найден внутри архива"))?;
            let mut raw = Vec::new();
            zf.by_ref()
                .take((MAX_ARCHIVE_ENTRY_BYTES * 2) as u64)
                .read_to_end(&mut raw)
                .map_err(|e| format!("Не удалось прочитать файл из архива: {e}"))?;
            let text = String::from_utf8_lossy(&raw).into_owned();
            let (content, truncated) = truncate_utf8(&text, MAX_ARCHIVE_ENTRY_BYTES);
            return Ok(InspectArchiveResult {
                path: rel,
                mode: "read".to_string(),
                entries: Vec::new(),
                entry_name: Some(req_entry.to_string()),
                content: Some(content),
                truncated,
            });
        }

        let mut entries = Vec::new();
        let total = archive.len();
        let cap = total.min(120);
        for i in 0..cap {
            if let Ok(f) = archive.by_index(i) {
                entries.push(ArchiveEntryInfo {
                    name: f.name().to_string(),
                    size: f.size(),
                    is_dir: f.is_dir(),
                });
            }
        }
        Ok(InspectArchiveResult {
            path: rel,
            mode: "list".to_string(),
            entries,
            entry_name: None,
            content: None,
            truncated: total > cap,
        })
    })
    .await
    .map_err(|e| format!("Ошибка потока: {e}"))?
}

fn strip_html_to_text(html: &str) -> String {
    let mut out = String::with_capacity(html.len().min(32_000));
    let mut in_tag = false;
    let mut in_script_or_style = false;
    let mut tag_buf = String::new();
    let mut prev_space = false;

    for ch in html.chars() {
        if ch == '<' {
            in_tag = true;
            tag_buf.clear();
            continue;
        }
        if in_tag {
            if ch == '>' {
                in_tag = false;
                let tag_lc = tag_buf.trim().to_lowercase();
                if tag_lc.starts_with("script") || tag_lc.starts_with("style") {
                    in_script_or_style = true;
                } else if tag_lc.starts_with("/script") || tag_lc.starts_with("/style") {
                    in_script_or_style = false;
                } else if matches!(
                    tag_lc.split_whitespace().next().unwrap_or(""),
                    "br" | "p" | "/p" | "div" | "/div" | "li" | "tr" | "h1" | "h2" | "h3" | "h4"
                ) && !out.ends_with('\n')
                {
                    out.push('\n');
                    prev_space = true;
                }
            } else if tag_buf.len() < 40 {
                tag_buf.push(ch);
            }
            continue;
        }
        if in_script_or_style {
            continue;
        }
        if ch.is_whitespace() {
            if !prev_space {
                out.push(if ch == '\n' { '\n' } else { ' ' });
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    out.trim().to_string()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FetchUrlResult {
    url: String,
    status: u16,
    content_type: String,
    content: String,
    truncated: bool,
}

const MAX_FETCH_BODY_BYTES: usize = 2 * 1024 * 1024;

fn is_disallowed_fetch_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || v4.is_multicast()
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0xc0) == 64) // CGNAT 100.64.0.0/10
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_disallowed_fetch_ip(IpAddr::V4(mapped));
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // ULA fc00::/7
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
        }
    }
}

fn validate_fetch_url(raw: &str) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(raw.trim()).map_err(|_| "Некорректный URL".to_string())?;
    match parsed.scheme() {
        "http" | "https" => {}
        _ => return Err("URL должен начинаться с http:// или https://".to_string()),
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("URL не должен содержать логин или пароль".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "В URL отсутствует хост".to_string())?;
    let host_lc = host.trim().to_ascii_lowercase();
    let host_unbracketed = host_lc.trim_start_matches('[').trim_end_matches(']');
    if host_unbracketed == "localhost"
        || host_unbracketed.ends_with(".localhost")
        || host_unbracketed.ends_with(".local")
        || host_unbracketed == "metadata.google.internal"
    {
        return Err("Доступ к локальным и внутренним адресам через fetch_url запрещён".to_string());
    }
    if let Ok(ip) = host_unbracketed.parse::<IpAddr>() {
        if is_disallowed_fetch_ip(ip) {
            return Err("Доступ к локальным и приватным IP через fetch_url запрещён".to_string());
        }
        return Ok(parsed);
    }
    let port = parsed.port_or_known_default().unwrap_or(80);
    if let Ok(addrs) = (host_unbracketed, port).to_socket_addrs() {
        for addr in addrs {
            if is_disallowed_fetch_ip(addr.ip()) {
                return Err(
                    "Адрес указывает на локальную или приватную сеть, запрос заблокирован"
                        .to_string(),
                );
            }
        }
    }
    Ok(parsed)
}

#[tauri::command]
async fn fetch_url(url: String, max_chars: Option<usize>) -> Result<FetchUrlResult, String> {
    let trimmed = url.trim().to_string();
    let mut current_url = {
        let candidate = trimmed.clone();
        tauri::async_runtime::spawn_blocking(move || validate_fetch_url(&candidate))
            .await
            .map_err(|e| format!("Ошибка проверки URL: {e}"))??
    };
    let limit = max_chars.unwrap_or(MAX_FETCH_CHARS).clamp(500, 32_000);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("AezakamiAI/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("Не удалось создать HTTP-клиент: {e}"))?;

    let mut resp = None;
    for hop in 0..=5 {
        let r = client
            .get(current_url.clone())
            .send()
            .await
            .map_err(|e| format!("Ошибка загрузки URL: {}", e.without_url()))?;
        let status_code = r.status().as_u16();
        if matches!(status_code, 301 | 302 | 303 | 307 | 308) {
            if hop >= 5 {
                return Err("Слишком много перенаправлений".to_string());
            }
            let location = r
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "Перенаправление без заголовка Location".to_string())?;
            let next_url = current_url
                .join(location.trim())
                .map_err(|_| "Некорректный адрес перенаправления".to_string())?;
            let next_candidate = next_url.to_string();
            current_url = tauri::async_runtime::spawn_blocking(move || {
                validate_fetch_url(&next_candidate)
            })
            .await
            .map_err(|e| format!("Ошибка проверки перенаправления: {e}"))??;
            continue;
        }
        resp = Some(r);
        break;
    }
    let resp = resp.ok_or_else(|| "Слишком много перенаправлений".to_string())?;

    let status = resp.status().as_u16();
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let mut body_bytes = Vec::new();
    let mut stream = resp.bytes_stream();
    let mut body_capped = false;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("Не удалось прочитать ответ: {e}"))?;
        let remaining = MAX_FETCH_BODY_BYTES.saturating_sub(body_bytes.len());
        if remaining == 0 {
            body_capped = true;
            break;
        }
        if chunk.len() > remaining {
            body_bytes.extend_from_slice(&chunk[..remaining]);
            body_capped = true;
            break;
        }
        body_bytes.extend_from_slice(&chunk);
    }
    let raw = String::from_utf8_lossy(&body_bytes).into_owned();

    let processed = if content_type.to_lowercase().contains("text/html") {
        strip_html_to_text(&raw)
    } else {
        raw
    };
    let content: String = processed.chars().take(limit).collect();
    let truncated = content.len() < processed.len();
    Ok(FetchUrlResult {
        url: trimmed,
        status,
        content_type,
        content,
        truncated: truncated || body_capped,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentCapabilities {
    version: String,
    platform: &'static str,
    files: bool,
    documents: bool,
    images: bool,
    archives: bool,
    fetch_url: bool,
    terminal: bool,
    scripts: bool,
    git: bool,
    clipboard: bool,
    custom_chrome: bool,
    mcp_stdio: bool,
    mcp_http: bool,
    folder_picker: bool,
    open_in_os: bool,
    github: bool,
}

#[tauri::command]
fn get_agent_capabilities(app: tauri::AppHandle) -> AgentCapabilities {
    let is_android = cfg!(target_os = "android");
    AgentCapabilities {
        version: app.package_info().version.to_string(),
        platform: if is_android { "android" } else { "desktop" },
        files: true,
        documents: true,
        images: true,
        archives: true,
        fetch_url: true,
        terminal: !is_android,
        scripts: !is_android,
        git: !is_android,
        clipboard: !is_android,
        custom_chrome: !is_android,
        mcp_stdio: !is_android,
        mcp_http: true,
        folder_picker: !is_android,
        open_in_os: !is_android,
        github: true,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .manage(http_proxy::HttpProxyState::default())
        .manage(mcp::McpState::default())
        .manage(github::GitHubState::default())
        .setup(|app| {
            window_chrome::restore_window_on_setup(app);
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(not(target_os = "android"))]
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                let app = window.app_handle();
                if let Some(wv) = app.get_webview_window(window.label()) {
                    window_chrome::save_window_geometry(app, &wv);
                }
            }
            #[cfg(target_os = "android")]
            let _ = (window, event);
        })
        .invoke_handler(tauri::generate_handler![
            http_proxy::http_proxy_stream,
            http_proxy::http_proxy_abort,
            window_chrome::window_get_chrome_state,
            window_chrome::window_minimize,
            window_chrome::window_toggle_maximize,
            window_chrome::window_close,
            window_chrome::window_start_dragging,
            window_chrome::window_set_always_on_top,
            window_chrome::window_set_system_decorations,
            window_chrome::window_notify,
            get_agent_capabilities,
            get_system_theme,
            get_quick_workspaces,
            pick_workspace_folder,
            set_workspace_root,
            clear_workspace_root,
            browse_directories,
            create_directory,
            resolve_workspace_file_abs,
            set_trust_mode,
            grant_action_approval,
            inspect_folder,
            read_document,
            extract_pdf_base64,
            read_image,
            inspect_archive,
            fetch_url,
            list_dir,
            read_file,
            edit_file,
            multi_edit,
            search_text,
            replace_in_files,
            find_files,
            move_file,
            copy_file,
            mkdir_workspace,
            delete_file,
            undo_snapshot,
            read_project_rules,
            git_info,
            git_branch,
            git_commit,
            clipboard_read,
            clipboard_write,
            cancel_running_command,
            run_command,
            run_script,
            open_in_os,
            open_html_preview,
            open_temp_file_base64,
            open_external_url,
            mcp::mcp_get_snapshot,
            mcp::mcp_connect_all,
            mcp::mcp_reconnect_server,
            mcp::mcp_save_server,
            mcp::mcp_delete_server,
            mcp::mcp_import_json,
            mcp::mcp_call_tool,
            mcp::mcp_read_resource,
            mcp::mcp_detect_local,
            github::github_get_status,
            github::github_connect_token,
            github::github_start_device_flow,
            github::github_poll_device_flow,
            github::github_disconnect,
            github::github_select_repo,
            github::github_list_repos,
            github::github_list_branches,
            github::github_list_dir,
            github::github_read_file,
            github::github_edit_file,
            github::github_delete_file,
            github::github_search_code,
            github::github_list_releases,
            github::github_find_files,
            github::github_write_file,
            github::github_create_branch,
            github::github_create_pr,
            github::github_list_issues,
            github::github_get_issue,
            github::github_create_issue,
            github::github_comment_issue,
            github::github_list_prs,
            github::github_get_pr,
            github::github_merge_pr,
            github::github_list_workflow_runs,
            github::github_rerun_workflow,
            github::github_list_commits,
            github::github_compare_branches,
            github::detect_workspace_github_repo,
            github::github_clone_repo,
            github::check_app_update,
            local_llm::discover_local_llm_servers,
        ])
        .run(tauri::generate_context!())
        .unwrap_or_else(|e| {
            eprintln!("Ошибка запуска AezakamiAI Agent: {e}");
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_kde_general_color_scheme_only() {
        let light_with_dark_elsewhere = "\
[Colors:View]
BackgroundNormal=255,255,255
Note=dark mode comment
[General]
ColorScheme=BreezeLight
LookAndFeelPackage=org.kde.breeze.desktop
";
        assert_eq!(parse_kde_theme_from_config(light_with_dark_elsewhere), None);

        let dark_scheme = "\
[General]
ColorScheme=BreezeDark
";
        assert_eq!(parse_kde_theme_from_config(dark_scheme), Some("dark"));

        let vapor_laf = "\
[General]
LookAndFeelPackage=com.valve.vapor.desktop
";
        assert_eq!(parse_kde_theme_from_config(vapor_laf), Some("dark"));
    }

    #[test]
    fn decodes_base64_and_rejects_invalid_input() {
        assert_eq!(decode_base64("SGVsbG8=").unwrap(), b"Hello");
        assert_eq!(
            decode_base64("data:application/pdf;base64,SGVs\nbG8=").unwrap(),
            b"Hello"
        );
        assert!(decode_base64("").is_err());
        assert!(decode_base64("!!!").is_err());
        assert!(decode_base64("SGVsb").is_err());
    }

    #[test]
    fn rejects_sensitive_directory_paths() {
        assert!(is_sensitive_dir_path(Path::new("/etc")));
        assert!(is_sensitive_dir_path(Path::new("/etc/nginx")));
        assert!(is_sensitive_dir_path(Path::new("/proc/self")));
        assert!(is_sensitive_dir_path(Path::new("/home/user/.ssh")));
        assert!(is_sensitive_dir_path(Path::new("/home/user/.gnupg/keys")));
        assert!(!is_sensitive_dir_path(Path::new("/home/user/projects")));
    }
}
