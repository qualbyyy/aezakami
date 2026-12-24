use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
#[cfg(not(target_os = "android"))]
use std::io::{BufRead, BufReader, Write};
#[cfg(not(target_os = "android"))]
use std::path::Path;
use std::path::PathBuf;
#[cfg(not(target_os = "android"))]
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(not(target_os = "android"))]
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
#[cfg(not(target_os = "android"))]
use std::time::Instant;
use std::time::Duration;
use tauri::{AppHandle, Manager};

const MCP_PROTOCOL_VERSION: &str = "2024-11-05";
const MCP_INIT_TIMEOUT_SECS: u64 = 25;
const MCP_CALL_TIMEOUT_SECS: u64 = 60;
const MAX_MCP_TEXT_BYTES: usize = 32_000;
const MAX_MCP_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_MCP_IMAGES: usize = 2;
const MAX_MCP_IMAGE_B64_BYTES: usize = 2_600_000;

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    #[serde(default = "default_stdio")]
    pub transport: String, // "stdio" | "http"
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub auto_approve: bool,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
}

fn default_stdio() -> String {
    "stdio".to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
    pub server_id: String,
    pub server_name: String,
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpResourceInfo {
    pub server_id: String,
    pub uri: String,
    pub name: String,
    pub description: String,
    pub mime_type: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerStatus {
    pub id: String,
    pub name: String,
    pub transport: String,
    pub enabled: bool,
    pub auto_approve: bool,
    pub connected: bool,
    pub error: Option<String>,
    pub tool_count: usize,
    pub resource_count: usize,
    pub server_info: Option<String>,
    pub config: McpServerConfig,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpImageBlock {
    pub mime_type: String,
    pub data: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCallResult {
    pub server_id: String,
    pub tool: String,
    pub text: String,
    pub images: Vec<McpImageBlock>,
    pub is_error: bool,
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpResourceResult {
    pub server_id: String,
    pub uri: String,
    pub text: String,
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSnapshot {
    pub servers: Vec<McpServerStatus>,
    pub tools: Vec<McpToolInfo>,
    pub resources: Vec<McpResourceInfo>,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct McpConfigFile {
    #[serde(default)]
    servers: Vec<McpServerConfig>,
}

#[cfg(not(target_os = "android"))]
struct StdioConnection {
    child: Child,
    stdin: ChildStdin,
    stdout_rx: mpsc::Receiver<String>,
    stderr_tail: Arc<Mutex<String>>,
}

#[cfg(not(target_os = "android"))]
impl StdioConnection {
    fn shutdown(&mut self) {
        crate::kill_process_tree(&mut self.child);
    }
}

#[cfg(not(target_os = "android"))]
impl Drop for StdioConnection {
    fn drop(&mut self) {
        self.shutdown();
    }
}

struct ActiveServer {
    config: McpServerConfig,
    #[cfg(not(target_os = "android"))]
    stdio: Option<Arc<Mutex<StdioConnection>>>,
    http_session_id: Arc<Mutex<Option<String>>>,
    server_info: Option<String>,
    tools: Vec<McpToolInfo>,
    resources: Vec<McpResourceInfo>,
    last_error: Option<String>,
    connected: bool,
}

#[derive(Default)]
pub struct McpState {
    configs: Arc<Mutex<Vec<McpServerConfig>>>,
    active: Arc<Mutex<HashMap<String, ActiveServer>>>,
    next_rpc_id: Arc<AtomicU64>,
    loaded: Arc<Mutex<bool>>,
}

fn config_file_path(app: &AppHandle) -> PathBuf {
    if let Ok(dir) = app.path().app_config_dir() {
        return dir.join("mcp_servers.json");
    }
    if let Ok(home) = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")) {
        return PathBuf::from(home).join(".config").join("aezakami-ai").join("mcp_servers.json");
    }
    PathBuf::from("mcp_servers.json")
}

fn load_configs_from_disk(app: &AppHandle) -> Vec<McpServerConfig> {
    let path = config_file_path(app);
    let Ok(raw) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    if val.get("servers").and_then(|v| v.as_array()).is_some() {
        if let Ok(parsed) = serde_json::from_value::<McpConfigFile>(val.clone()) {
            return parsed.servers;
        }
    }
    if let Ok(list) = parse_standard_mcp_json(&val) {
        return list;
    }
    Vec::new()
}

fn save_configs_to_disk(app: &AppHandle, configs: &[McpServerConfig]) -> Result<(), String> {
    let path = config_file_path(app);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Не удалось создать папку настроек MCP: {e}"))?;
    }
    let payload = McpConfigFile {
        servers: configs.to_vec(),
    };
    let text = serde_json::to_string_pretty(&payload)
        .map_err(|e| format!("Не удалось сериализовать настройки MCP: {e}"))?;
    fs::write(&path, text).map_err(|e| format!("Не удалось сохранить настройки MCP: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn ensure_loaded(app: &AppHandle, state: &McpState) {
    let mut loaded = match state.loaded.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    if *loaded {
        return;
    }
    let disk = load_configs_from_disk(app);
    if let Ok(mut cfg) = state.configs.lock() {
        *cfg = disk;
    }
    *loaded = true;
}

fn slugify_id(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch.to_ascii_lowercase());
        } else if (ch.is_whitespace() || ch == '.') && !out.ends_with('_') && !out.is_empty() {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_').to_string();
    if trimmed.is_empty() {
        "mcp_server".to_string()
    } else {
        trimmed.chars().take(36).collect()
    }
}

fn parse_standard_mcp_json(val: &Value) -> Result<Vec<McpServerConfig>, String> {
    let servers_obj = val
        .get("mcpServers")
        .or_else(|| val.get("servers"))
        .and_then(|v| v.as_object())
        .or_else(|| val.as_object())
        .ok_or_else(|| "Ожидался JSON-объект с полем \"mcpServers\"".to_string())?;

    let mut result = Vec::new();
    for (key, entry) in servers_obj {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let command = obj
            .get("command")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let url = obj
            .get("url")
            .or_else(|| obj.get("serverUrl"))
            .or_else(|| obj.get("httpUrl"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let transport = if url.is_some() && command.is_none() {
            "http".to_string()
        } else if command.is_some() {
            "stdio".to_string()
        } else {
            continue;
        };

        let args: Vec<String> = obj
            .get("args")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();

        let env: HashMap<String, String> = obj
            .get("env")
            .and_then(|v| v.as_object())
            .map(|m| {
                m.iter()
                    .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                    .collect()
            })
            .unwrap_or_default();

        let headers: HashMap<String, String> = obj
            .get("headers")
            .and_then(|v| v.as_object())
            .map(|m| {
                m.iter()
                    .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                    .collect()
            })
            .unwrap_or_default();

        let cwd = obj
            .get("cwd")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let enabled = !obj.get("disabled").and_then(|v| v.as_bool()).unwrap_or(false)
            && obj.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
        let auto_approve = obj
            .get("autoApprove")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        result.push(McpServerConfig {
            id: slugify_id(key),
            name: key.trim().to_string(),
            transport,
            enabled,
            auto_approve,
            command,
            args,
            env,
            cwd,
            url,
            headers,
        });
    }
    if result.is_empty() {
        return Err("В JSON не найдено ни одного валидного MCP-сервера (нужны command или url)".to_string());
    }
    Ok(result)
}

#[cfg(not(target_os = "android"))]
fn spawn_stdio_connection(cfg: &McpServerConfig) -> Result<StdioConnection, String> {
    let cmd_name = cfg
        .command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Не указана команда запуска (command) для stdio MCP-сервера".to_string())?;

    let mut cmd = Command::new(cmd_name);
    crate::sanitize_child_env(&mut cmd);
    cmd.args(&cfg.args);
    for (k, v) in &cfg.env {
        cmd.env(k, v);
    }
    if let Some(cwd) = cfg.cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let p = Path::new(cwd);
        if p.is_dir() {
            cmd.current_dir(p);
        }
    }
    cmd.stdin(Stdio::piped())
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

    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!("Команда «{cmd_name}» не найдена в системе. Проверь PATH или укажи полный путь.")
        } else {
            format!("Не удалось запустить MCP-сервер «{cmd_name}»: {e}")
        }
    })?;

    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Не удалось открыть stdin MCP-процесса".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Не удалось открыть stdout MCP-процесса".to_string())?;
    let stderr = child.stderr.take();

    let (tx, rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() && tx.send(trimmed.to_string()).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    let stderr_tail = Arc::new(Mutex::new(String::new()));
    if let Some(err_pipe) = stderr {
        let tail_clone = stderr_tail.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(err_pipe);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        if let Ok(mut buf) = tail_clone.lock() {
                            buf.push_str(&line);
                            if buf.len() > 4096 {
                                let start = buf.len() - 4096;
                                let mut cut = start;
                                while cut < buf.len() && !buf.is_char_boundary(cut) {
                                    cut += 1;
                                }
                                buf.drain(0..cut);
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
        });
    }

    Ok(StdioConnection {
        child,
        stdin,
        stdout_rx: rx,
        stderr_tail,
    })
}

#[cfg(not(target_os = "android"))]
fn stdio_send_notification(conn: &mut StdioConnection, method: &str, params: Option<Value>) -> Result<(), String> {
    let mut payload = json!({
        "jsonrpc": "2.0",
        "method": method,
    });
    if let Some(p) = params {
        payload["params"] = p;
    }
    let line = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
    conn.stdin
        .write_all(format!("{line}\n").as_bytes())
        .and_then(|_| conn.stdin.flush())
        .map_err(|e| format!("Ошибка записи в stdin MCP-сервера: {e}"))
}

#[cfg(not(target_os = "android"))]
fn stdio_rpc_call(
    conn: &mut StdioConnection,
    rpc_id: u64,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, String> {
    let payload = json!({
        "jsonrpc": "2.0",
        "id": rpc_id,
        "method": method,
        "params": params,
    });
    let line = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
    conn.stdin
        .write_all(format!("{line}\n").as_bytes())
        .and_then(|_| conn.stdin.flush())
        .map_err(|e| {
            let err_tail = conn
                .stderr_tail
                .lock()
                .map(|g| g.trim().to_string())
                .unwrap_or_default();
            if err_tail.is_empty() {
                format!("MCP-процесс закрыт ({e})")
            } else {
                format!("MCP-процесс закрыт ({e}). stderr: {err_tail}")
            }
        })?;

    let deadline = Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!("Таймаут ответа MCP-сервера на «{method}» ({} сек)", timeout.as_secs()));
        }
        match conn.stdout_rx.recv_timeout(remaining) {
            Ok(raw_line) => {
                let Ok(msg) = serde_json::from_str::<Value>(&raw_line) else {
                    continue;
                };
                let matches_id = msg
                    .get("id")
                    .and_then(|v| v.as_u64())
                    .map(|id| id == rpc_id)
                    .unwrap_or(false);
                if !matches_id {
                    continue;
                }
                if let Some(err) = msg.get("error") {
                    let emsg = err
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Неизвестная ошибка MCP");
                    return Err(format!("MCP ошибка ({method}): {emsg}"));
                }
                return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                return Err(format!("Таймаут ответа MCP-сервера на «{method}» ({} сек)", timeout.as_secs()));
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let err_tail = conn
                    .stderr_tail
                    .lock()
                    .map(|g| g.trim().to_string())
                    .unwrap_or_default();
                return if err_tail.is_empty() {
                    Err("MCP-сервер неожиданно завершил работу".to_string())
                } else {
                    Err(format!("MCP-сервер завершил работу. stderr: {err_tail}"))
                };
            }
        }
    }
}

fn parse_sse_jsonrpc(body: &str, rpc_id: Option<u64>) -> Option<Value> {
    for line in body.lines() {
        let trimmed = line.trim();
        let Some(data) = trimmed.strip_prefix("data:") else {
            continue;
        };
        let payload = data.trim();
        if payload.is_empty() || payload == "[DONE]" {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(payload) {
            if v.get("id").and_then(Value::as_u64) == rpc_id {
                return Some(v);
            }
        }
    }
    None
}

async fn http_rpc_call(
    cfg: &McpServerConfig,
    session_id_holder: &Arc<Mutex<Option<String>>>,
    rpc_id: Option<u64>,
    method: &str,
    params: Option<Value>,
    timeout_secs: u64,
) -> Result<Value, String> {
    let url = cfg
        .url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Не указан URL для HTTP MCP-сервера".to_string())?;

    let mut payload = json!({
        "jsonrpc": "2.0",
        "method": method,
    });
    if let Some(id) = rpc_id {
        payload["id"] = json!(id);
    }
    if let Some(p) = params {
        payload["params"] = p;
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| format!("Не удалось создать HTTP-клиент MCP: {e}"))?;

    let mut req = client
        .post(url)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream");

    if let Ok(guard) = session_id_holder.lock() {
        if let Some(sid) = guard.as_deref() {
            req = req.header("Mcp-Session-Id", sid);
        }
    }
    for (k, v) in &cfg.headers {
        req = req.header(k.as_str(), v.as_str());
    }

    let resp = req
        .body(serde_json::to_string(&payload).map_err(|e| e.to_string())?)
        .send()
        .await
        .map_err(|e| format!("Ошибка сети MCP: {}", e.without_url()))?;

    if let Some(sid) = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
    {
        if let Ok(mut guard) = session_id_holder.lock() {
            *guard = Some(sid.to_string());
        }
    }

    let status = resp.status();
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_lowercase();
    if !status.is_success() {
        return Err(format!("HTTP MCP вернул {status}"));
    }
    if rpc_id.is_none() {
        return Ok(Value::Null);
    }
    let is_sse = content_type.contains("text/event-stream");
    let mut scanned = 0;
    let mut body_bytes = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("Не удалось прочитать ответ MCP: {}", e.without_url()))?;
        if body_bytes.len().saturating_add(chunk.len()) > MAX_MCP_HTTP_BODY_BYTES {
            return Err("Ответ HTTP MCP превысил допустимый лимит (4 МБ).".to_string());
        }
        body_bytes.extend_from_slice(&chunk);
        if is_sse {
            while let Some(end) = body_bytes[scanned..].iter().position(|b| *b == b'\n') {
                let line = &body_bytes[scanned..scanned + end];
                if let Some(msg) = parse_sse_jsonrpc(&String::from_utf8_lossy(line), rpc_id) {
                    return rpc_response(msg, rpc_id, method);
                }
                scanned += end + 1;
            }
        }
    }
    let text = String::from_utf8_lossy(&body_bytes);
    let msg = if is_sse || text.trim_start().starts_with("event:") || text.trim_start().starts_with("data:") {
        parse_sse_jsonrpc(&text, rpc_id)
            .ok_or_else(|| "Нет ответа на запрос в потоке MCP.".to_string())?
    } else {
        serde_json::from_str::<Value>(&text)
            .map_err(|e| format!("Некорректный JSON от HTTP MCP-сервера: {e}"))?
    };
    rpc_response(msg, rpc_id, method)
}

fn rpc_response(msg: Value, rpc_id: Option<u64>, method: &str) -> Result<Value, String> {
    if msg["id"].as_u64() != rpc_id {
        return Err("Ответ MCP относится к другому запросу.".to_string());
    }
    if let Some(err) = msg.get("error") {
        let emsg = err
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("Неизвестная ошибка HTTP MCP");
        return Err(format!("MCP ошибка ({method}): {emsg}"));
    }

    msg.get("result").cloned().ok_or_else(|| format!("MCP не вернул результат для {method}."))
}

fn parse_tools_list(server_id: &str, server_name: &str, result: &Value) -> (Vec<McpToolInfo>, Option<String>) {
    let mut out = Vec::new();
    if let Some(arr) = result.get("tools").and_then(|v| v.as_array()) {
        for item in arr {
            let Some(name) = item.get("name").and_then(|v| v.as_str()) else {
                continue;
            };
            let description = item
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let input_schema = item
                .get("inputSchema")
                .cloned()
                .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
            out.push(McpToolInfo {
                server_id: server_id.to_string(),
                server_name: server_name.to_string(),
                name: name.to_string(),
                description,
                input_schema,
            });
        }
    }
    let next_cursor = result
        .get("nextCursor")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty());
    (out, next_cursor)
}

fn parse_resources_list(server_id: &str, result: &Value) -> Vec<McpResourceInfo> {
    let mut out = Vec::new();
    if let Some(arr) = result.get("resources").and_then(|v| v.as_array()) {
        for item in arr {
            let Some(uri) = item.get("uri").and_then(|v| v.as_str()) else {
                continue;
            };
            let name = item
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or(uri)
                .to_string();
            let description = item
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mime_type = item
                .get("mimeType")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            out.push(McpResourceInfo {
                server_id: server_id.to_string(),
                uri: uri.to_string(),
                name,
                description,
                mime_type,
            });
        }
    }
    out
}

fn extract_server_info(init_result: &Value) -> Option<String> {
    let info = init_result.get("serverInfo")?;
    let name = info.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let ver = info.get("version").and_then(|v| v.as_str()).unwrap_or("");
    if name.is_empty() {
        None
    } else if ver.is_empty() {
        Some(name.to_string())
    } else {
        Some(format!("{name} v{ver}"))
    }
}

async fn connect_single_server(cfg: McpServerConfig, next_id: Arc<AtomicU64>) -> ActiveServer {
    if !cfg.enabled {
        return ActiveServer {
            config: cfg,
            #[cfg(not(target_os = "android"))]
            stdio: None,
            http_session_id: Arc::new(Mutex::new(None)),
            server_info: None,
            tools: Vec::new(),
            resources: Vec::new(),
            last_error: None,
            connected: false,
        };
    }

    if cfg.transport == "http" {
        let session_holder = Arc::new(Mutex::new(None));
        let init_id = next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let init_params = json!({
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": { "name": "AezakamiAI", "version": env!("CARGO_PKG_VERSION") }
        });
        let init_res = match http_rpc_call(
            &cfg,
            &session_holder,
            Some(init_id),
            "initialize",
            Some(init_params),
            MCP_INIT_TIMEOUT_SECS,
        )
        .await
        {
            Ok(v) => v,
            Err(e) => {
                return ActiveServer {
                    config: cfg,
                    #[cfg(not(target_os = "android"))]
                    stdio: None,
                    http_session_id: session_holder,
                    server_info: None,
                    tools: Vec::new(),
                    resources: Vec::new(),
                    last_error: Some(e),
                    connected: false,
                };
            }
        };

        let _ = http_rpc_call(
            &cfg,
            &session_holder,
            None,
            "notifications/initialized",
            None,
            10,
        )
        .await;

        let mut all_tools = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..5 {
            let tid = next_id.fetch_add(1, Ordering::Relaxed) + 1;
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            match http_rpc_call(&cfg, &session_holder, Some(tid), "tools/list", Some(params), MCP_INIT_TIMEOUT_SECS).await {
                Ok(val) => {
                    let (mut page, next_c) = parse_tools_list(&cfg.id, &cfg.name, &val);
                    all_tools.append(&mut page);
                    if next_c.is_none() {
                        break;
                    }
                    cursor = next_c;
                }
                Err(_) => break,
            }
        }

        let rid = next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let resources = match http_rpc_call(&cfg, &session_holder, Some(rid), "resources/list", Some(json!({})), 10).await {
            Ok(val) => parse_resources_list(&cfg.id, &val),
            Err(_) => Vec::new(),
        };

        return ActiveServer {
            server_info: extract_server_info(&init_res),
            config: cfg,
            #[cfg(not(target_os = "android"))]
            stdio: None,
            http_session_id: session_holder,
            tools: all_tools,
            resources,
            last_error: None,
            connected: true,
        };
    }

    // Stdio transport
    #[cfg(target_os = "android")]
    {
        let _ = next_id;
        ActiveServer {
            config: cfg,
            http_session_id: Arc::new(Mutex::new(None)),
            server_info: None,
            tools: Vec::new(),
            resources: Vec::new(),
            last_error: Some("Локальные stdio MCP-серверы недоступны на Android. Используй HTTP/SSE MCP.".to_string()),
            connected: false,
        }
    }

    #[cfg(not(target_os = "android"))]
    {
    let cfg_clone = cfg.clone();
    let res = tauri::async_runtime::spawn_blocking(move || -> Result<ActiveServer, String> {
        let mut conn = spawn_stdio_connection(&cfg_clone)?;
        let init_id = next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let init_res = stdio_rpc_call(
            &mut conn,
            init_id,
            "initialize",
            json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "AezakamiAI", "version": env!("CARGO_PKG_VERSION") }
            }),
            Duration::from_secs(MCP_INIT_TIMEOUT_SECS),
        )?;

        let _ = stdio_send_notification(&mut conn, "notifications/initialized", None);

        let mut all_tools = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..5 {
            let tid = next_id.fetch_add(1, Ordering::Relaxed) + 1;
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            match stdio_rpc_call(
                &mut conn,
                tid,
                "tools/list",
                params,
                Duration::from_secs(MCP_INIT_TIMEOUT_SECS),
            ) {
                Ok(val) => {
                    let (mut page, next_c) = parse_tools_list(&cfg_clone.id, &cfg_clone.name, &val);
                    all_tools.append(&mut page);
                    if next_c.is_none() {
                        break;
                    }
                    cursor = next_c;
                }
                Err(_) => break,
            }
        }

        let rid = next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let resources = match stdio_rpc_call(
            &mut conn,
            rid,
            "resources/list",
            json!({}),
            Duration::from_secs(10),
        ) {
            Ok(val) => parse_resources_list(&cfg_clone.id, &val),
            Err(_) => Vec::new(),
        };

        Ok(ActiveServer {
            server_info: extract_server_info(&init_res),
            config: cfg_clone,
            stdio: Some(Arc::new(Mutex::new(conn))),
            http_session_id: Arc::new(Mutex::new(None)),
            tools: all_tools,
            resources,
            last_error: None,
            connected: true,
        })
    })
    .await;

    match res {
        Ok(Ok(active)) => active,
        Ok(Err(e)) => ActiveServer {
            config: cfg,
            stdio: None,
            http_session_id: Arc::new(Mutex::new(None)),
            server_info: None,
            tools: Vec::new(),
            resources: Vec::new(),
            last_error: Some(e),
            connected: false,
        },
        Err(e) => ActiveServer {
            config: cfg,
            stdio: None,
            http_session_id: Arc::new(Mutex::new(None)),
            server_info: None,
            tools: Vec::new(),
            resources: Vec::new(),
            last_error: Some(format!("Ошибка потока MCP: {e}")),
            connected: false,
        },
    }
    }
}

fn build_snapshot(state: &McpState) -> McpSnapshot {
    let configs = state
        .configs
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let active_guard = state.active.lock();

    let mut servers = Vec::new();
    let mut tools = Vec::new();
    let mut resources = Vec::new();

    for cfg in configs {
        let act = active_guard.as_ref().ok().and_then(|m| m.get(&cfg.id));
        if let Some(a) = act {
            servers.push(McpServerStatus {
                id: cfg.id.clone(),
                name: cfg.name.clone(),
                transport: cfg.transport.clone(),
                enabled: cfg.enabled,
                auto_approve: cfg.auto_approve,
                connected: a.connected,
                error: a.last_error.clone(),
                tool_count: a.tools.len(),
                resource_count: a.resources.len(),
                server_info: a.server_info.clone(),
                config: cfg,
            });
            if a.connected {
                tools.extend(a.tools.clone());
                resources.extend(a.resources.clone());
            }
        } else {
            servers.push(McpServerStatus {
                id: cfg.id.clone(),
                name: cfg.name.clone(),
                transport: cfg.transport.clone(),
                enabled: cfg.enabled,
                auto_approve: cfg.auto_approve,
                connected: false,
                error: None,
                tool_count: 0,
                resource_count: 0,
                server_info: None,
                config: cfg,
            });
        }
    }

    McpSnapshot {
        servers,
        tools,
        resources,
    }
}

fn parse_call_result(server_id: &str, tool: &str, result: &Value) -> McpCallResult {
    let is_error = result.get("isError").and_then(|v| v.as_bool()).unwrap_or(false);
    let mut text_parts = Vec::new();
    let mut images = Vec::new();

    if let Some(content) = result.get("content").and_then(|v| v.as_array()) {
        for block in content {
            let btype = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match btype {
                "text" => {
                    if let Some(t) = block.get("text").and_then(|v| v.as_str()) {
                        text_parts.push(t.to_string());
                    }
                }
                "image" => {
                    if images.len() < MAX_MCP_IMAGES {
                        if let Some(data) = block.get("data").and_then(|v| v.as_str()) {
                            if data.len() <= MAX_MCP_IMAGE_B64_BYTES {
                                let mime = block
                                    .get("mimeType")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("image/png")
                                    .to_string();
                                images.push(McpImageBlock {
                                    mime_type: mime,
                                    data: data.to_string(),
                                });
                                text_parts.push("[Изображение приложено к ответу]".to_string());
                            } else {
                                text_parts.push("[Изображение пропущено: слишком большой размер]".to_string());
                            }
                        }
                    }
                }
                "resource" => {
                    if let Some(res) = block.get("resource") {
                        let uri = res.get("uri").and_then(|v| v.as_str()).unwrap_or("");
                        if let Some(t) = res.get("text").and_then(|v| v.as_str()) {
                            text_parts.push(format!("[Ресурс {uri}]\n{t}"));
                        }
                    }
                }
                _ => {
                    if let Ok(s) = serde_json::to_string(block) {
                        text_parts.push(s);
                    }
                }
            }
        }
    } else if !result.is_null() {
        if let Ok(s) = serde_json::to_string_pretty(result) {
            text_parts.push(s);
        }
    }

    if text_parts.is_empty() && !result["structuredContent"].is_null() {
        text_parts.push(result["structuredContent"].to_string());
    }
    let joined = text_parts.join("\n\n");
    let (text, truncated) = crate::truncate_utf8(&joined, MAX_MCP_TEXT_BYTES);
    McpCallResult {
        server_id: server_id.to_string(),
        tool: tool.to_string(),
        text,
        images,
        is_error,
        truncated,
    }
}

#[tauri::command]
pub async fn mcp_get_snapshot(
    app: AppHandle,
    state: tauri::State<'_, McpState>,
) -> Result<McpSnapshot, String> {
    ensure_loaded(&app, &state);
    Ok(build_snapshot(&state))
}

#[tauri::command]
pub async fn mcp_connect_all(
    app: AppHandle,
    state: tauri::State<'_, McpState>,
) -> Result<McpSnapshot, String> {
    ensure_loaded(&app, &state);
    let configs = state
        .configs
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();

    // Shutdown removed or disabled servers first
    if let Ok(mut active) = state.active.lock() {
        let enabled_ids: HashMap<String, bool> = configs
            .iter()
            .map(|c| (c.id.clone(), c.enabled))
            .collect();
        active.retain(|id, srv| enabled_ids.get(id).copied().unwrap_or(false) && srv.connected);
    }

    for cfg in configs {
        if !cfg.enabled {
            continue;
        }
        let already_connected = state
            .active
            .lock()
            .ok()
            .and_then(|m| m.get(&cfg.id).map(|s| s.connected))
            .unwrap_or(false);
        if already_connected {
            continue;
        }
        let next_id = state.next_rpc_id.clone();
        let active_srv = connect_single_server(cfg.clone(), next_id).await;
        if let Ok(mut active) = state.active.lock() {
            active.insert(cfg.id.clone(), active_srv);
        }
    }

    Ok(build_snapshot(&state))
}

#[tauri::command]
pub async fn mcp_reconnect_server(
    id: String,
    app: AppHandle,
    state: tauri::State<'_, McpState>,
) -> Result<McpSnapshot, String> {
    ensure_loaded(&app, &state);
    let target_cfg = state
        .configs
        .lock()
        .ok()
        .and_then(|g| g.iter().find(|c| c.id == id).cloned())
        .ok_or_else(|| format!("MCP-сервер «{id}» не найден"))?;

    if let Ok(mut active) = state.active.lock() {
        active.remove(&id);
    }

    if target_cfg.enabled {
        let next_id = state.next_rpc_id.clone();
        let active_srv = connect_single_server(target_cfg.clone(), next_id).await;
        if let Ok(mut active) = state.active.lock() {
            active.insert(target_cfg.id.clone(), active_srv);
        }
    }

    Ok(build_snapshot(&state))
}

#[tauri::command]
pub async fn mcp_save_server(
    mut config: McpServerConfig,
    app: AppHandle,
    state: tauri::State<'_, McpState>,
) -> Result<McpSnapshot, String> {
    ensure_loaded(&app, &state);
    config.name = config.name.trim().to_string();
    if config.name.is_empty() {
        return Err("Укажи название MCP-сервера".to_string());
    }
    let is_new_server = config.id.trim().is_empty();
    if is_new_server {
        config.id = slugify_id(&config.name);
    } else {
        config.id = slugify_id(&config.id);
    }
    config.transport = if config.transport.trim() == "http" {
        "http".to_string()
    } else {
        "stdio".to_string()
    };
    if config.transport == "stdio" {
        #[cfg(target_os = "android")]
        {
            return Err("Локальные stdio MCP-серверы недоступны на Android. Используй HTTP/SSE MCP.".to_string());
        }
        #[cfg(not(target_os = "android"))]
        if config.command.as_deref().map(str::trim).unwrap_or("").is_empty() {
            return Err("Укажи команду запуска (например node или python3)".to_string());
        }
    } else if config.url.as_deref().map(str::trim).unwrap_or("").is_empty() {
        return Err("Укажи URL HTTP MCP-сервера".to_string());
    }

    let saved_list = {
        let mut guard = state
            .configs
            .lock()
            .map_err(|_| "Не удалось обновить список MCP-серверов".to_string())?;
        if is_new_server && guard.iter().any(|c| c.id == config.id) {
            let base = config.id.clone();
            let mut n = 2usize;
            while guard.iter().any(|c| c.id == format!("{base}_{n}")) {
                n += 1;
            }
            config.id = format!("{base}_{n}");
        }
        if let Some(pos) = guard.iter().position(|c| c.id == config.id) {
            guard[pos] = config.clone();
        } else {
            guard.push(config.clone());
        }
        guard.clone()
    };
    save_configs_to_disk(&app, &saved_list)?;

    // Drop old connection and reconnect if enabled
    if let Ok(mut active) = state.active.lock() {
        active.remove(&config.id);
    }
    if config.enabled {
        let next_id = state.next_rpc_id.clone();
        let active_srv = connect_single_server(config.clone(), next_id).await;
        if let Ok(mut active) = state.active.lock() {
            active.insert(config.id.clone(), active_srv);
        }
    }

    Ok(build_snapshot(&state))
}

#[tauri::command]
pub async fn mcp_delete_server(
    id: String,
    app: AppHandle,
    state: tauri::State<'_, McpState>,
) -> Result<McpSnapshot, String> {
    ensure_loaded(&app, &state);
    let saved_list = {
        let mut guard = state
            .configs
            .lock()
            .map_err(|_| "Не удалось обновить список MCP-серверов".to_string())?;
        guard.retain(|c| c.id != id);
        guard.clone()
    };
    save_configs_to_disk(&app, &saved_list)?;
    if let Ok(mut active) = state.active.lock() {
        active.remove(&id);
    }
    Ok(build_snapshot(&state))
}

#[tauri::command]
pub async fn mcp_import_json(
    raw_json: String,
    app: AppHandle,
    state: tauri::State<'_, McpState>,
) -> Result<McpSnapshot, String> {
    ensure_loaded(&app, &state);
    let val: Value = serde_json::from_str(raw_json.trim())
        .map_err(|e| format!("Некорректный JSON: {e}"))?;
    let imported = parse_standard_mcp_json(&val)?;
    #[cfg(target_os = "android")]
    if imported.iter().any(|server| server.transport == "stdio") {
        return Err("На Android доступны только MCP-серверы по HTTP. Убери локальные команды из JSON.".to_string());
    }

    let saved_list = {
        let mut guard = state
            .configs
            .lock()
            .map_err(|_| "Не удалось обновить список MCP-серверов".to_string())?;
        for item in &imported {
            if let Some(pos) = guard.iter().position(|c| c.id == item.id) {
                guard[pos] = item.clone();
            } else {
                guard.push(item.clone());
            }
        }
        guard.clone()
    };
    save_configs_to_disk(&app, &saved_list)?;

    for item in imported {
        if let Ok(mut active) = state.active.lock() {
            active.remove(&item.id);
        }
        if item.enabled {
            let next_id = state.next_rpc_id.clone();
            let active_srv = connect_single_server(item.clone(), next_id).await;
            if let Ok(mut active) = state.active.lock() {
                active.insert(item.id.clone(), active_srv);
            }
        }
    }

    Ok(build_snapshot(&state))
}

#[tauri::command]
pub async fn mcp_call_tool(
    server_id: String,
    tool: String,
    arguments: Value,
    approval_token: Option<String>,
    app: AppHandle,
    mcp_state: tauri::State<'_, McpState>,
    app_state: tauri::State<'_, crate::AppState>,
) -> Result<McpCallResult, String> {
    ensure_loaded(&app, &mcp_state);

    let (auto_approve, transport, cfg, stdio_conn, http_session) = {
        let active = mcp_state
            .active
            .lock()
            .map_err(|_| "Не удалось получить состояние MCP".to_string())?;
        let srv = active
            .get(&server_id)
            .ok_or_else(|| format!("MCP-сервер «{server_id}» не подключён"))?;
        if !srv.connected {
            let reason = srv.last_error.as_deref().unwrap_or("отключён");
            return Err(format!("MCP-сервер «{server_id}» недоступен: {reason}"));
        }
        (
            srv.config.auto_approve,
            srv.config.transport.clone(),
            srv.config.clone(),
            #[cfg(not(target_os = "android"))]
            srv.stdio.clone(),
            #[cfg(target_os = "android")]
            (),
            srv.http_session_id.clone(),
        )
    };

    if !auto_approve {
        crate::require_approval(
            &app_state,
            "mcp_call_tool",
            crate::ActionKind::ExecOrDelete,
            approval_token.as_deref(),
        )?;
    }

    let rpc_id = mcp_state.next_rpc_id.fetch_add(1, Ordering::Relaxed) + 1;
    let args_val = if arguments.is_object() {
        arguments
    } else {
        json!({})
    };
    let params = json!({
        "name": tool,
        "arguments": args_val,
    });

    let result_val = if transport == "http" {
        http_rpc_call(
            &cfg,
            &http_session,
            Some(rpc_id),
            "tools/call",
            Some(params),
            MCP_CALL_TIMEOUT_SECS,
        )
        .await?
    } else {
        #[cfg(target_os = "android")]
        {
            let _ = stdio_conn;
            return Err("Локальные stdio MCP-серверы недоступны на Android.".to_string());
        }
        #[cfg(not(target_os = "android"))]
        {
            let conn_arc = stdio_conn
                .ok_or_else(|| format!("Stdio-соединение MCP-сервера «{server_id}» потеряно"))?;
            tauri::async_runtime::spawn_blocking(move || {
                let mut conn = conn_arc
                    .lock()
                    .map_err(|_| "Не удалось заблокировать stdio MCP-соединение".to_string())?;
                stdio_rpc_call(
                    &mut conn,
                    rpc_id,
                    "tools/call",
                    params,
                    Duration::from_secs(MCP_CALL_TIMEOUT_SECS),
                )
            })
            .await
            .map_err(|e| format!("Ошибка потока MCP: {e}"))??
        }
    };

    Ok(parse_call_result(&server_id, &tool, &result_val))
}

#[tauri::command]
pub async fn mcp_read_resource(
    server_id: String,
    uri: String,
    app: AppHandle,
    mcp_state: tauri::State<'_, McpState>,
) -> Result<McpResourceResult, String> {
    ensure_loaded(&app, &mcp_state);

    let (transport, cfg, stdio_conn, http_session) = {
        let active = mcp_state
            .active
            .lock()
            .map_err(|_| "Не удалось получить состояние MCP".to_string())?;
        let srv = active
            .get(&server_id)
            .ok_or_else(|| format!("MCP-сервер «{server_id}» не подключён"))?;
        if !srv.connected {
            return Err(format!("MCP-сервер «{server_id}» не подключён"));
        }
        (
            srv.config.transport.clone(),
            srv.config.clone(),
            #[cfg(not(target_os = "android"))]
            srv.stdio.clone(),
            #[cfg(target_os = "android")]
            (),
            srv.http_session_id.clone(),
        )
    };

    let rpc_id = mcp_state.next_rpc_id.fetch_add(1, Ordering::Relaxed) + 1;
    let params = json!({ "uri": uri });

    let result_val = if transport == "http" {
        http_rpc_call(
            &cfg,
            &http_session,
            Some(rpc_id),
            "resources/read",
            Some(params),
            MCP_INIT_TIMEOUT_SECS,
        )
        .await?
    } else {
        #[cfg(target_os = "android")]
        {
            let _ = stdio_conn;
            return Err("Локальные stdio MCP-серверы недоступны на Android.".to_string());
        }
        #[cfg(not(target_os = "android"))]
        {
            let conn_arc = stdio_conn
                .ok_or_else(|| format!("Stdio-соединение MCP-сервера «{server_id}» потеряно"))?;
            tauri::async_runtime::spawn_blocking(move || {
                let mut conn = conn_arc
                    .lock()
                    .map_err(|_| "Не удалось заблокировать stdio MCP-соединение".to_string())?;
                stdio_rpc_call(
                    &mut conn,
                    rpc_id,
                    "resources/read",
                    params,
                    Duration::from_secs(MCP_INIT_TIMEOUT_SECS),
                )
            })
            .await
            .map_err(|e| format!("Ошибка потока MCP: {e}"))??
        }
    };

    let mut parts = Vec::new();
    if let Some(arr) = result_val.get("contents").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                parts.push(t.to_string());
            } else if item.get("blob").is_some() {
                parts.push("[Двоичный ресурс. Текст недоступен.]".to_string());
            }
        }
    }
    let joined = parts.join("\n\n");
    let (text, truncated) = crate::truncate_utf8(&joined, MAX_MCP_TEXT_BYTES);
    Ok(McpResourceResult {
        server_id,
        uri,
        text,
        truncated,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedMcpServer {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub hint: String,
}

#[tauri::command]
pub async fn mcp_detect_local() -> Result<Vec<DetectedMcpServer>, String> {
    #[cfg(target_os = "android")]
    {
        return Ok(Vec::new());
    }
    #[cfg(not(target_os = "android"))]
    tauri::async_runtime::spawn_blocking(|| {
        let mut found = Vec::new();
        let home = std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .unwrap_or_default();
        if !home.is_empty() {
            let home_p = PathBuf::from(&home);
            let candidates = [
                home_p.join("Проекты/locus/mcp/dist/server.mjs"),
                home_p.join("Projects/locus/mcp/dist/server.mjs"),
                home_p.join(".local/share/dev.qualbyy.locus/mcp/server.mjs"),
                home_p.join("Applications/locus-mcp/server.mjs"),
            ];
            for cand in candidates {
                if cand.is_file() {
                    found.push(DetectedMcpServer {
                        id: "locus".to_string(),
                        name: "Locus".to_string(),
                        command: "node".to_string(),
                        args: vec![cand.to_string_lossy().into_owned(), "--compact".to_string()],
                        hint: "Векторный редактор Locus (компактный режим: 11 инструментов)".to_string(),
                    });
                    break;
                }
            }
        }
        Ok(found)
    })
    .await
    .map_err(|e| format!("Ошибка поиска локальных MCP-серверов: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_mcp_json_stdio_and_http() {
        let raw = json!({
            "mcpServers": {
                "locus": {
                    "command": "node",
                    "args": ["/tmp/locus/server.mjs", "--compact"]
                },
                "remoteApi": {
                    "url": "https://example.com/mcp",
                    "headers": { "Authorization": "Bearer test" }
                }
            }
        });
        let list = parse_standard_mcp_json(&raw).expect("should parse valid mcpServers JSON");
        assert_eq!(list.len(), 2);
        let locus = list.iter().find(|s| s.id == "locus").expect("locus present");
        assert_eq!(locus.transport, "stdio");
        assert_eq!(locus.command.as_deref(), Some("node"));
        assert_eq!(locus.args, vec!["/tmp/locus/server.mjs", "--compact"]);

        let remote = list.iter().find(|s| s.id == "remoteapi").expect("remote present");
        assert_eq!(remote.transport, "http");
        assert_eq!(remote.url.as_deref(), Some("https://example.com/mcp"));
        assert_eq!(remote.headers.get("Authorization").map(String::as_str), Some("Bearer test"));
    }

    #[test]
    fn rejects_empty_mcp_json() {
        let raw = json!({ "mcpServers": {} });
        assert!(parse_standard_mcp_json(&raw).is_err());
    }

    #[test]
    fn live_stdio_handshake_with_local_locus_if_present() {
        let home = std::env::var("HOME").unwrap_or_default();
        let locus_script = PathBuf::from(home).join("Проекты/locus/mcp/dist/server.mjs");
        if !locus_script.is_file() {
            return; // Skip cleanly in CI where local Locus checkout does not exist
        }
        let cfg = McpServerConfig {
            id: "locus".to_string(),
            name: "Locus".to_string(),
            transport: "stdio".to_string(),
            enabled: true,
            auto_approve: true,
            command: Some("node".to_string()),
            args: vec![locus_script.to_string_lossy().into_owned(), "--compact".to_string()],
            env: HashMap::new(),
            cwd: None,
            url: None,
            headers: HashMap::new(),
        };
        let mut conn = spawn_stdio_connection(&cfg).expect("spawn locus mcp");
        let init = stdio_rpc_call(
            &mut conn,
            1,
            "initialize",
            json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "AezakamiAI-Test", "version": "0.3.0" }
            }),
            Duration::from_secs(15),
        )
        .expect("initialize locus mcp");
        assert!(init.get("serverInfo").is_some(), "serverInfo expected: {init}");
        stdio_send_notification(&mut conn, "notifications/initialized", None).expect("notify initialized");

        let tools_val = stdio_rpc_call(&mut conn, 2, "tools/list", json!({}), Duration::from_secs(15))
            .expect("tools/list");
        let (tools, _) = parse_tools_list("locus", "Locus", &tools_val);
        assert!(tools.len() >= 10, "expected >=10 compact Locus tools, got {}", tools.len());
        assert!(tools.iter().any(|t| t.name == "locus_status"), "locus_status tool must exist");

        let status_val = stdio_rpc_call(
            &mut conn,
            3,
            "tools/call",
            json!({ "name": "locus_status", "arguments": {} }),
            Duration::from_secs(15),
        )
        .expect("call locus_status");
        let parsed = parse_call_result("locus", "locus_status", &status_val);
        assert!(!parsed.is_error, "locus_status returned error: {}", parsed.text);
        assert!(!parsed.text.trim().is_empty(), "locus_status returned empty text");
    }
}
