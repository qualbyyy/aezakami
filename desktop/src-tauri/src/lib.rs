use serde::Serialize;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAX_READ_BYTES: usize = 40_000;
const MAX_READ_LINES: usize = 300;
const MAX_DIR_ENTRIES: usize = 120;
const MAX_CMD_BYTES: usize = 16_000;
const CMD_TIMEOUT: Duration = Duration::from_secs(30);

const SKIP_DIRS: &[&str] = &[".git", "node_modules", "target", "dist", "build", ".wrangler", "__pycache__"];

#[derive(Default)]
struct AppState {
    workspace_root: Mutex<Option<PathBuf>>,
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
}

fn make_workspace_info(path: &Path) -> WorkspaceInfo {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    WorkspaceInfo {
        path: path.to_string_lossy().into_owned(),
        name,
    }
}

fn get_workspace_root(state: &tauri::State<'_, AppState>) -> Result<PathBuf, String> {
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
                // Absolute path handled separately by caller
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

fn resolve_writable_in_workspace(root: &Path, raw_path: &str) -> Result<(PathBuf, PathBuf), String> {
    let canonical_root = root
        .canonicalize()
        .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("Не указан путь файла".to_string());
    }
    let target = if Path::new(trimmed).is_absolute() {
        let abs = PathBuf::from(trimmed);
        if !abs.starts_with(&canonical_root) {
            return Err("Путь выходит за пределы выбранной рабочей папки".to_string());
        }
        abs
    } else {
        canonical_root.join(normalize_relative(trimmed)?)
    };

    if target.exists() {
        let canonical = target
            .canonicalize()
            .map_err(|e| format!("Не удалось проверить путь: {e}"))?;
        if !canonical.starts_with(&canonical_root) {
            return Err("Путь выходит за пределы выбранной рабочей папки".to_string());
        }
        return Ok((canonical_root, canonical));
    }

    // For new files, verify nearest existing ancestor is within workspace root
    let mut ancestor = target.as_path();
    while !ancestor.exists() {
        ancestor = ancestor
            .parent()
            .ok_or_else(|| "Некорректный путь файла".to_string())?;
    }
    let canonical_ancestor = ancestor
        .canonicalize()
        .map_err(|e| format!("Не удалось проверить каталог: {e}"))?;
    if !canonical_ancestor.starts_with(&canonical_root) {
        return Err("Путь выходит за пределы выбранной рабочей папки".to_string());
    }
    Ok((canonical_root, target))
}

fn rel_display(root: &Path, target: &Path) -> String {
    target
        .strip_prefix(root)
        .unwrap_or(target)
        .to_string_lossy()
        .replace('\\', "/")
}

fn truncate_utf8(s: &str, max_bytes: usize) -> (String, bool) {
    if s.len() <= max_bytes {
        return (s.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (s[..end].to_string(), true)
}

fn build_compact_diff(path_label: &str, before: &str, after: &str) -> String {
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
    let canonical = folder
        .canonicalize()
        .map_err(|e| format!("Не удалось открыть папку: {e}"))?;
    let info = make_workspace_info(&canonical);
    let mut guard = state
        .workspace_root
        .lock()
        .map_err(|_| "Не удалось сохранить рабочую папку".to_string())?;
    *guard = Some(canonical);
    Ok(Some(info))
}

#[tauri::command]
fn set_workspace_root(path: String, state: tauri::State<'_, AppState>) -> Result<WorkspaceInfo, String> {
    let p = PathBuf::from(path.trim());
    let canonical = p
        .canonicalize()
        .map_err(|e| format!("Папка недоступна: {e}"))?;
    if !canonical.is_dir() {
        return Err("Указанный путь не является папкой".to_string());
    }
    let info = make_workspace_info(&canonical);
    let mut guard = state
        .workspace_root
        .lock()
        .map_err(|_| "Не удалось сохранить рабочую папку".to_string())?;
    *guard = Some(canonical);
    Ok(info)
}

#[tauri::command]
fn clear_workspace_root(state: tauri::State<'_, AppState>) -> Result<(), String> {
    let mut guard = state
        .workspace_root
        .lock()
        .map_err(|_| "Не удалось сбросить рабочую папку".to_string())?;
    *guard = None;
    Ok(())
}

#[tauri::command]
fn list_dir(path: Option<String>, state: tauri::State<'_, AppState>) -> Result<Vec<DirEntryInfo>, String> {
    let root = get_workspace_root(&state)?;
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
fn read_file(
    path: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
    state: tauri::State<'_, AppState>,
) -> Result<ReadFileResult, String> {
    let root = get_workspace_root(&state)?;
    let canonical_root = root
        .canonicalize()
        .map_err(|e| format!("Не удалось открыть рабочую папку: {e}"))?;
    let target = resolve_existing_in_workspace(&canonical_root, &path)?;
    if !target.is_file() {
        return Err("Указанный путь не является файлом".to_string());
    }

    let raw = fs::read(&target).map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
    let text = String::from_utf8(raw)
        .map_err(|_| "Файл не является текстовым UTF-8 (бинарный файл)".to_string())?;

    let all_lines: Vec<&str> = text.lines().collect();
    let total_lines = all_lines.len();
    let start = start_line.unwrap_or(1).max(1).saturating_sub(1).min(total_lines);
    let end = end_line
        .unwrap_or_else(|| (start + MAX_READ_LINES).min(total_lines))
        .min(total_lines)
        .min(start + MAX_READ_LINES);

    let slice = if start < end {
        all_lines[start..end]
            .iter()
            .enumerate()
            .map(|(i, line)| format!("{}: {line}", start + i + 1))
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        String::new()
    };

    let (content, byte_trunc) = truncate_utf8(&slice, MAX_READ_BYTES);
    let truncated = byte_trunc || end < total_lines || start > 0;
    Ok(ReadFileResult {
        path: rel_display(&canonical_root, &target),
        content,
        total_lines,
        truncated,
    })
}

#[tauri::command]
fn edit_file(
    path: String,
    target: Option<String>,
    replacement: Option<String>,
    content: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<EditFileResult, String> {
    let root = get_workspace_root(&state)?;
    let (canonical_root, file_path) = resolve_writable_in_workspace(&root, &path)?;
    let existed = file_path.exists();
    let before = if existed {
        fs::read_to_string(&file_path)
            .map_err(|e| format!("Не удалось прочитать файл для правки: {e}"))?
    } else {
        String::new()
    };

    let (after, replacements) = if let Some(tgt) = target.as_deref() {
        if !existed {
            return Err("Файл не существует — передай content, чтобы создать его".to_string());
        }
        if tgt.is_empty() {
            return Err("Поле target пустое".to_string());
        }
        let count = before.matches(tgt).count();
        if count == 0 {
            return Err("Фрагмент target не найден в файле (проверь пробелы и переводы строк)".to_string());
        }
        let rep = replacement.as_deref().unwrap_or("");
        (before.replace(tgt, rep), count)
    } else if let Some(full) = content {
        (full, 1)
    } else {
        return Err("Нужно указать либо target + replacement, либо content".to_string());
    };

    if let Some(parent) = file_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Не удалось создать папку для файла: {e}"))?;
    }
    fs::write(&file_path, &after).map_err(|e| format!("Не удалось записать файл: {e}"))?;

    let label = rel_display(&canonical_root, &file_path);
    let diff = build_compact_diff(&label, &before, &after);
    Ok(EditFileResult {
        path: label,
        created: !existed,
        diff,
        replacements,
    })
}

fn read_pipe_capped(mut pipe: impl Read + Send + 'static) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        while let Ok(n) = pipe.read(&mut chunk) {
            if n == 0 {
                break;
            }
            let remaining = (MAX_CMD_BYTES * 2).saturating_sub(buf.len());
            if remaining == 0 {
                continue;
            }
            buf.extend_from_slice(&chunk[..n.min(remaining)]);
        }
        buf
    })
}

#[tauri::command]
async fn run_command(command: String, state: tauri::State<'_, AppState>) -> Result<RunCommandResult, String> {
    let cmd_str = command.trim().to_string();
    if cmd_str.is_empty() {
        return Err("Пустая команда".to_string());
    }
    let root = get_workspace_root(&state)?;

    tauri::async_runtime::spawn_blocking(move || {
        let shell = if cfg!(target_os = "windows") {
            ("cmd", "/C")
        } else if Path::new("/bin/zsh").exists() {
            ("/bin/zsh", "-lc")
        } else {
            ("/bin/sh", "-c")
        };

        let mut child = Command::new(shell.0)
            .arg(shell.1)
            .arg(&cmd_str)
            .current_dir(&root)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Не удалось запустить команду: {e}"))?;

        let out_handle = child.stdout.take().map(read_pipe_capped);
        let err_handle = child.stderr.take().map(read_pipe_capped);

        let start = Instant::now();
        let mut timed_out = false;
        let exit_code = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.code(),
                Ok(None) => {
                    if start.elapsed() >= CMD_TIMEOUT {
                        timed_out = true;
                        let _ = child.kill();
                        let _ = child.wait();
                        break None;
                    }
                    std::thread::sleep(Duration::from_millis(60));
                }
                Err(e) => return Err(format!("Ошибка ожидания команды: {e}")),
            }
        };

        let stdout_bytes = out_handle.and_then(|h| h.join().ok()).unwrap_or_default();
        let stderr_bytes = err_handle.and_then(|h| h.join().ok()).unwrap_or_default();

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
        if timed_out {
            if !combined.is_empty() {
                combined.push('\n');
            }
            combined.push_str("[Таймаут: команда остановлена через 30 сек]");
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
    .map_err(|e| format!("Ошибка потока команды: {e}"))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            pick_workspace_folder,
            set_workspace_root,
            clear_workspace_root,
            list_dir,
            read_file,
            edit_file,
            run_command,
        ])
        .run(tauri::generate_context!())
        .unwrap_or_else(|e| {
            eprintln!("Ошибка запуска AezakamiAI: {e}");
        });
}
