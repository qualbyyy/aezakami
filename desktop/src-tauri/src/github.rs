use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager};

const GITHUB_API_BASE: &str = "https://api.github.com";
const GITHUB_DEVICE_CODE_URL: &str = "https://github.com/login/device/code";
const GITHUB_DEVICE_TOKEN_URL: &str = "https://github.com/login/oauth/access_token";
const GITHUB_API_VERSION: &str = "2022-11-28";
const GITHUB_USER_AGENT: &str = concat!("aezakami/", env!("CARGO_PKG_VERSION"));
const GITHUB_TIMEOUT_SECS: u64 = 25;
const MAX_FILE_READ_CHARS: usize = 120_000;

#[derive(Default)]
pub struct GitHubState {
    loaded: Mutex<bool>,
    auth: Mutex<Option<StoredGitHubAuth>>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredGitHubAuth {
    token: String,
    login: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    avatar_url: Option<String>,
    #[serde(default)]
    auth_method: String, // "token" | "device"
    #[serde(default)]
    client_id: Option<String>,
    #[serde(default)]
    active_repo: Option<String>,
    #[serde(default)]
    active_branch: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubStatus {
    pub connected: bool,
    pub login: Option<String>,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
    pub auth_method: Option<String>,
    pub client_id: Option<String>,
    pub active_repo: Option<String>,
    pub active_branch: Option<String>,
}

impl GitHubStatus {
    fn disconnected() -> Self {
        Self {
            connected: false,
            login: None,
            name: None,
            avatar_url: None,
            auth_method: None,
            client_id: None,
            active_repo: None,
            active_branch: None,
        }
    }

    fn from_stored(auth: &StoredGitHubAuth) -> Self {
        Self {
            connected: true,
            login: Some(auth.login.clone()),
            name: auth.name.clone(),
            avatar_url: auth.avatar_url.clone(),
            auth_method: if auth.auth_method.is_empty() {
                Some("token".to_string())
            } else {
                Some(auth.auth_method.clone())
            },
            client_id: auth.client_id.clone(),
            active_repo: auth.active_repo.clone(),
            active_branch: auth.active_branch.clone(),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubDeviceStart {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: u64,
    pub interval: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubDevicePoll {
    pub status: String, // "pending" | "slow_down" | "complete" | "expired" | "error"
    pub message: Option<String>,
    pub auth: Option<GitHubStatus>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubRepoInfo {
    pub full_name: String,
    pub name: String,
    pub owner: String,
    pub private: bool,
    pub default_branch: String,
    pub description: Option<String>,
    pub language: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubDirEntry {
    pub name: String,
    pub path: String,
    pub entry_type: String, // "dir" | "file" | "submodule" | "symlink"
    pub size: u64,
    pub sha: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubFileContent {
    pub repo: String,
    pub branch: String,
    pub path: String,
    pub sha: String,
    pub size: u64,
    pub content: String,
    pub truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubSearchMatch {
    pub path: String,
    pub repository: String,
    pub html_url: Option<String>,
    pub fragment: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubWriteResult {
    pub repo: String,
    pub branch: String,
    pub path: String,
    pub sha: Option<String>,
    pub commit_sha: Option<String>,
    pub html_url: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubPrResult {
    pub number: u64,
    pub title: String,
    pub html_url: String,
    pub state: String,
}

fn auth_file_path(app: &AppHandle) -> PathBuf {
    let base = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("github_auth.json")
}

fn ensure_loaded(app: &AppHandle, state: &GitHubState) {
    let mut loaded = match state.loaded.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    if *loaded {
        return;
    }
    let path = auth_file_path(app);
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(parsed) = serde_json::from_str::<StoredGitHubAuth>(&raw) {
            if !parsed.token.trim().is_empty() {
                if let Ok(mut guard) = state.auth.lock() {
                    *guard = Some(parsed);
                }
            }
        }
    }
    *loaded = true;
}

fn persist_auth(app: &AppHandle, auth: Option<&StoredGitHubAuth>) -> Result<(), String> {
    let path = auth_file_path(app);
    match auth {
        Some(data) => {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Не удалось создать папку данных приложения: {e}"))?;
            }
            let text = serde_json::to_string_pretty(data)
                .map_err(|e| format!("Не удалось сохранить данные GitHub: {e}"))?;
            fs::write(&path, text)
                .map_err(|e| format!("Не удалось записать файл входа GitHub: {e}"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
            }
            Ok(())
        }
        None => {
            if path.exists() {
                fs::remove_file(&path).map_err(|e| format!("Не удалось выйти из GitHub: {e}"))?;
            }
            Ok(())
        }
    }
}

fn get_stored_auth(app: &AppHandle, state: &GitHubState) -> Result<StoredGitHubAuth, String> {
    ensure_loaded(app, state);
    let guard = state
        .auth
        .lock()
        .map_err(|_| "Не удалось получить состояние GitHub".to_string())?;
    guard
        .clone()
        .ok_or_else(|| "Подключи GitHub в настройках агента, в разделе \"Подключения\".".to_string())
}

fn build_client() -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(GITHUB_TIMEOUT_SECS))
        .user_agent(GITHUB_USER_AGENT)
        .build()
        .map_err(|e| format!("Не удалось инициализировать HTTP-клиент GitHub: {e}"))
}

fn map_github_error(status: u16, body: &str) -> String {
    let detail = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v.get("message").and_then(|m| m.as_str()).map(String::from))
        .unwrap_or_default();
    match status {
        401 => "Токен GitHub недействителен или истёк. Переподключи аккаунт.".to_string(),
        403 => {
            if detail.to_lowercase().contains("rate limit") {
                "Превышен лимит запросов GitHub API. Подожди немного и повтори.".to_string()
            } else {
                format!("Нет доступа к репозиторию или действию GitHub ({detail}). Проверь права токена.")
            }
        }
        404 => "GitHub не нашёл объект. Проверь путь, ветку, тег и доступ к приватному репозиторию.".to_string(),
        409 => format!("Конфликт версии файла на GitHub ({detail}). Прочитай файл заново."),
        422 => format!("GitHub отклонил запрос: {detail}"),
        _ => {
            if detail.is_empty() {
                format!("Ошибка GitHub API (HTTP {status}).")
            } else {
                format!("Ошибка GitHub API ({status}): {detail}")
            }
        }
    }
}

async fn gh_get_json(client: &Client, token: &str, url: &str) -> Result<Value, String> {
    gh_get_optional(client, token, url).await?.ok_or_else(|| map_github_error(404, ""))
}

async fn gh_get_optional(client: &Client, token: &str, url: &str) -> Result<Option<Value>, String> {
    let resp = client
        .get(url)
        .header("Accept", "application/vnd.github+json")
        .header("Authorization", format!("Bearer {token}"))
        .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
        .send()
        .await
        .map_err(|e| format!("Ошибка сети при обращении к GitHub: {e}"))?;
    let status = resp.status().as_u16();
    if status == 404 {
        return Ok(None);
    }
    let text = resp
        .text()
        .await
        .map_err(|e| format!("Не удалось прочитать ответ GitHub: {e}"))?;
    if status >= 400 {
        return Err(map_github_error(status, &text));
    }
    serde_json::from_str(&text).map(Some).map_err(|e| format!("Некорректный JSON от GitHub: {e}"))
}

async fn gh_send_json(
    client: &Client,
    token: &str,
    method: reqwest::Method,
    url: &str,
    payload: &Value,
) -> Result<Value, String> {
    let body = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    let resp = client
        .request(method, url)
        .header("Accept", "application/vnd.github+json")
        .header("Content-Type", "application/json")
        .header("Authorization", format!("Bearer {token}"))
        .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Ошибка сети при обращении к GitHub: {e}"))?;
    let status = resp.status().as_u16();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("Не удалось прочитать ответ GitHub: {e}"))?;
    if status >= 400 {
        return Err(map_github_error(status, &text));
    }
    if text.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(&text).map_err(|e| format!("Некорректный JSON от GitHub: {e}"))
}

fn validate_repo_full_name(raw: &str) -> Result<String, String> {
    let clean = raw.trim().trim_matches('/').to_string();
    let mut parts = clean.split('/');
    let owner = parts.next().unwrap_or("");
    let repo = parts.next().unwrap_or("");
    if parts.next().is_some() || owner.is_empty() || repo.is_empty() {
        return Err("Укажи репозиторий в формате владелец/название".to_string());
    }
    let valid_part = |s: &str| {
        s != "."
            && s != ".."
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
    };
    if !valid_part(owner) || !valid_part(repo) {
        return Err("Некорректное имя репозитория GitHub".to_string());
    }
    Ok(format!("{owner}/{repo}"))
}

fn encode_uri_segment(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn encode_repo_path(path: &str) -> String {
    path.trim()
        .trim_start_matches('/')
        .split('/')
        .filter(|seg| !seg.is_empty())
        .map(encode_uri_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn encode_form(pairs: &[(&str, &str)]) -> String {
    pairs
        .iter()
        .map(|(k, v)| format!("{}={}", encode_uri_segment(k), encode_uri_segment(v)))
        .collect::<Vec<_>>()
        .join("&")
}

fn resolve_repo_and_branch(
    auth: &StoredGitHubAuth,
    repo_opt: Option<String>,
    branch_opt: Option<String>,
) -> Result<(String, Option<String>), String> {
    let raw_repo = repo_opt
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| auth.active_repo.clone())
        .ok_or_else(|| "Репозиторий GitHub не выбран. Выбери репозиторий в настройках GitHub.".to_string())?;
    let repo = validate_repo_full_name(&raw_repo)?;
    let branch = branch_opt
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            if auth.active_repo.as_deref() == Some(repo.as_str()) {
                auth.active_branch.clone()
            } else {
                None
            }
        });
    Ok((repo, branch))
}

async fn fetch_default_branch(client: &Client, token: &str, repo: &str) -> Result<String, String> {
    let val = gh_get_json(client, token, &format!("{GITHUB_API_BASE}/repos/{repo}")).await?;
    Ok(val
        .get("default_branch")
        .and_then(|v| v.as_str())
        .unwrap_or("main")
        .to_string())
}

const B64_CHARS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_CHARS[((n >> 18) & 0x3F) as usize] as char);
        out.push(B64_CHARS[((n >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_CHARS[((n >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_CHARS[(n & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut val = 0u32;
    let mut valb = -8i32;
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    for byte in input.bytes() {
        if byte.is_ascii_whitespace() {
            continue;
        }
        if byte == b'=' {
            break;
        }
        let d = match byte {
            b'A'..=b'Z' => (byte - b'A') as u32,
            b'a'..=b'z' => (byte - b'a' + 26) as u32,
            b'0'..=b'9' => (byte - b'0' + 52) as u32,
            b'+' => 62,
            b'/' => 63,
            _ => return Err("Некорректные base64-данные файла GitHub".to_string()),
        };
        val = (val << 6) | d;
        valb += 6;
        if valb >= 0 {
            out.push(((val >> valb) & 0xFF) as u8);
            valb -= 8;
        }
    }
    Ok(out)
}

async fn finish_token_login(
    app: &AppHandle,
    state: &GitHubState,
    token: String,
    auth_method: &str,
    client_id: Option<String>,
) -> Result<GitHubStatus, String> {
    let client = build_client()?;
    let user = gh_get_json(&client, &token, &format!("{GITHUB_API_BASE}/user")).await?;
    let login = user
        .get("login")
        .and_then(|v| v.as_str())
        .map(String::from)
        .ok_or_else(|| "GitHub не вернул логин пользователя".to_string())?;
    let stored = StoredGitHubAuth {
        token,
        login,
        name: user.get("name").and_then(|v| v.as_str()).map(String::from),
        avatar_url: user
            .get("avatar_url")
            .and_then(|v| v.as_str())
            .map(String::from),
        auth_method: auth_method.to_string(),
        client_id,
        active_repo: None,
        active_branch: None,
    };
    persist_auth(app, Some(&stored))?;
    let status = GitHubStatus::from_stored(&stored);
    if let Ok(mut guard) = state.auth.lock() {
        *guard = Some(stored);
    }
    if let Ok(mut loaded) = state.loaded.lock() {
        *loaded = true;
    }
    Ok(status)
}

#[tauri::command]
pub fn github_get_status(app: AppHandle, state: tauri::State<'_, GitHubState>) -> GitHubStatus {
    ensure_loaded(&app, &state);
    match state.auth.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(auth) => GitHubStatus::from_stored(auth),
            None => GitHubStatus::disconnected(),
        },
        Err(_) => GitHubStatus::disconnected(),
    }
}

#[tauri::command]
pub async fn github_connect_token(
    token: String,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<GitHubStatus, String> {
    let clean = token.trim().to_string();
    if clean.len() < 12 {
        return Err("Введи корректный токен доступа GitHub.".to_string());
    }
    finish_token_login(&app, &state, clean, "token", None).await
}

#[tauri::command]
pub async fn github_start_device_flow(client_id: String) -> Result<GitHubDeviceStart, String> {
    let cid = client_id.trim().to_string();
    if cid.is_empty() {
        return Err("Укажи Client ID OAuth-приложения GitHub (с включённым Device Flow).".to_string());
    }
    let client = build_client()?;
    let body = encode_form(&[("client_id", &cid), ("scope", "repo read:user")]);
    let resp = client
        .post(GITHUB_DEVICE_CODE_URL)
        .header("Accept", "application/json")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Ошибка сети при запуске входа GitHub: {e}"))?;
    let status = resp.status().as_u16();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("Не удалось прочитать ответ GitHub: {e}"))?;
    if status >= 400 {
        return Err(map_github_error(status, &text));
    }
    let val: Value =
        serde_json::from_str(&text).map_err(|e| format!("Некорректный JSON от GitHub: {e}"))?;
    if let Some(err) = val.get("error").and_then(|v| v.as_str()) {
        let desc = val
            .get("error_description")
            .and_then(|v| v.as_str())
            .unwrap_or(err);
        return Err(format!("GitHub отклонил вход: {desc}"));
    }
    Ok(GitHubDeviceStart {
        device_code: val
            .get("device_code")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "GitHub не вернул device_code".to_string())?
            .to_string(),
        user_code: val
            .get("user_code")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "GitHub не вернул код подтверждения".to_string())?
            .to_string(),
        verification_uri: val
            .get("verification_uri")
            .and_then(|v| v.as_str())
            .unwrap_or("https://github.com/login/device")
            .to_string(),
        expires_in: val.get("expires_in").and_then(|v| v.as_u64()).unwrap_or(900),
        interval: val.get("interval").and_then(|v| v.as_u64()).unwrap_or(5),
    })
}

#[tauri::command]
pub async fn github_poll_device_flow(
    client_id: String,
    device_code: String,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<GitHubDevicePoll, String> {
    let cid = client_id.trim().to_string();
    let dcode = device_code.trim().to_string();
    if cid.is_empty() || dcode.is_empty() {
        return Err("Недостаточно данных для проверки входа GitHub.".to_string());
    }
    let client = build_client()?;
    let body = encode_form(&[
        ("client_id", &cid),
        ("device_code", &dcode),
        ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
    ]);
    let resp = client
        .post(GITHUB_DEVICE_TOKEN_URL)
        .header("Accept", "application/json")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Ошибка сети при проверке входа GitHub: {e}"))?;
    let text = resp
        .text()
        .await
        .map_err(|e| format!("Не удалось прочитать ответ GitHub: {e}"))?;
    let val: Value =
        serde_json::from_str(&text).map_err(|e| format!("Некорректный JSON от GitHub: {e}"))?;

    if let Some(access_token) = val.get("access_token").and_then(|v| v.as_str()) {
        let status =
            finish_token_login(&app, &state, access_token.to_string(), "device", Some(cid)).await?;
        return Ok(GitHubDevicePoll {
            status: "complete".to_string(),
            message: None,
            auth: Some(status),
        });
    }

    let err = val.get("error").and_then(|v| v.as_str()).unwrap_or("error");
    let desc = val
        .get("error_description")
        .and_then(|v| v.as_str())
        .map(String::from);
    let mapped_status = match err {
        "authorization_pending" => "pending",
        "slow_down" => "slow_down",
        "expired_token" => "expired",
        _ => "error",
    };
    Ok(GitHubDevicePoll {
        status: mapped_status.to_string(),
        message: desc,
        auth: None,
    })
}

#[tauri::command]
pub fn github_disconnect(app: AppHandle, state: tauri::State<'_, GitHubState>) -> Result<GitHubStatus, String> {
    persist_auth(&app, None)?;
    if let Ok(mut guard) = state.auth.lock() {
        *guard = None;
    }
    if let Ok(mut loaded) = state.loaded.lock() {
        *loaded = true;
    }
    Ok(GitHubStatus::disconnected())
}

#[tauri::command]
pub async fn github_select_repo(
    full_name: String,
    branch: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<GitHubStatus, String> {
    let mut auth = get_stored_auth(&app, &state)?;
    let repo = if full_name.trim().is_empty() {
        auth.active_repo = None;
        auth.active_branch = None;
        persist_auth(&app, Some(&auth))?;
        let status = GitHubStatus::from_stored(&auth);
        if let Ok(mut guard) = state.auth.lock() {
            *guard = Some(auth);
        }
        return Ok(status);
    } else {
        validate_repo_full_name(&full_name)?
    };
    let chosen_branch = match branch.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        Some(b) => b,
        None => {
            let client = build_client()?;
            fetch_default_branch(&client, &auth.token, &repo).await?
        }
    };
    auth.active_repo = Some(repo);
    auth.active_branch = Some(chosen_branch);
    persist_auth(&app, Some(&auth))?;
    let status = GitHubStatus::from_stored(&auth);
    if let Ok(mut guard) = state.auth.lock() {
        *guard = Some(auth);
    }
    Ok(status)
}

#[tauri::command]
pub async fn github_list_repos(
    query: Option<String>,
    page: Option<u32>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<Vec<GitHubRepoInfo>, String> {
    let auth = get_stored_auth(&app, &state)?;
    let client = build_client()?;
    let page_num = page.unwrap_or(1).clamp(1, 20);
    let url = format!(
        "{GITHUB_API_BASE}/user/repos?sort=updated&per_page=50&page={page_num}&affiliation=owner,collaborator,organization_member"
    );
    let val = gh_get_json(&client, &auth.token, &url).await?;
    let q = query.unwrap_or_default().trim().to_lowercase();
    let mut repos = Vec::new();
    if let Some(arr) = val.as_array() {
        for item in arr {
            let full_name = item
                .get("full_name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let description = item
                .get("description")
                .and_then(|v| v.as_str())
                .map(String::from);
            if !q.is_empty() {
                let hay = format!(
                    "{} {}",
                    full_name.to_lowercase(),
                    description.as_deref().unwrap_or("").to_lowercase()
                );
                if !hay.contains(&q) {
                    continue;
                }
            }
            let owner = item
                .get("owner")
                .and_then(|o| o.get("login"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            repos.push(GitHubRepoInfo {
                full_name,
                name: item
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                owner,
                private: item
                    .get("private")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                default_branch: item
                    .get("default_branch")
                    .and_then(|v| v.as_str())
                    .unwrap_or("main")
                    .to_string(),
                description,
                language: item
                    .get("language")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                updated_at: item
                    .get("updated_at")
                    .and_then(|v| v.as_str())
                    .map(String::from),
            });
        }
    }
    Ok(repos)
}

#[tauri::command]
pub async fn github_list_branches(
    repo: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<Vec<String>, String> {
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, _) = resolve_repo_and_branch(&auth, repo, None)?;
    let client = build_client()?;
    let val = gh_get_json(
        &client,
        &auth.token,
        &format!("{GITHUB_API_BASE}/repos/{full_repo}/branches?per_page=100"),
    )
    .await?;
    let mut out = Vec::new();
    if let Some(arr) = val.as_array() {
        for b in arr {
            if let Some(name) = b.get("name").and_then(|v| v.as_str()) {
                out.push(name.to_string());
            }
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn github_list_dir(
    path: Option<String>,
    repo: Option<String>,
    branch: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<Vec<GitHubDirEntry>, String> {
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, branch_opt) = resolve_repo_and_branch(&auth, repo, branch)?;
    let client = build_client()?;
    let enc_path = encode_repo_path(path.as_deref().unwrap_or(""));
    let mut url = if enc_path.is_empty() {
        format!("{GITHUB_API_BASE}/repos/{full_repo}/contents")
    } else {
        format!("{GITHUB_API_BASE}/repos/{full_repo}/contents/{enc_path}")
    };
    if let Some(b) = branch_opt.as_deref() {
        url.push_str(&format!("?ref={}", encode_uri_segment(b)));
    }
    let val = gh_get_json(&client, &auth.token, &url).await?;
    let Some(arr) = val.as_array() else {
        return Err("Указанный путь является файлом, а не папкой.".to_string());
    };
    let mut entries = Vec::new();
    for item in arr.iter().take(150) {
        entries.push(GitHubDirEntry {
            name: item
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            path: item
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            entry_type: item
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or("file")
                .to_string(),
            size: item.get("size").and_then(|v| v.as_u64()).unwrap_or(0),
            sha: item
                .get("sha")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
        });
    }
    entries.sort_by(|a, b| {
        let ad = a.entry_type == "dir";
        let bd = b.entry_type == "dir";
        bd.cmp(&ad).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(entries)
}

#[tauri::command]
pub async fn github_read_file(
    path: String,
    repo: Option<String>,
    branch: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<GitHubFileContent, String> {
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, branch_opt) = resolve_repo_and_branch(&auth, repo, branch)?;
    let clean_path = path.trim().trim_start_matches('/').to_string();
    if clean_path.is_empty() {
        return Err("Укажи путь к файлу в репозитории.".to_string());
    }
    let client = build_client()?;
    let active_branch = match branch_opt {
        Some(b) => b,
        None => fetch_default_branch(&client, &auth.token, &full_repo).await?,
    };
    let enc_path = encode_repo_path(&clean_path);
    let url = format!(
        "{GITHUB_API_BASE}/repos/{full_repo}/contents/{enc_path}?ref={}",
        encode_uri_segment(&active_branch)
    );
    let val = gh_get_json(&client, &auth.token, &url).await?;
    if val.is_array() {
        return Err("Указанный путь является папкой. Используй github_list_dir.".to_string());
    }
    let sha = val
        .get("sha")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let size = val.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
    let b64 = val
        .get("content")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Файл слишком большой или недоступен для текстового чтения через GitHub API.".to_string())?;
    if val["encoding"] != "base64" || (size > 0 && b64.is_empty()) {
        return Err("GitHub не вернул содержимое файла. Проверь его размер через github_find_files.".into());
    }
    let bytes = base64_decode(b64)?;
    let raw_text = String::from_utf8(bytes)
        .ok().filter(|text| !text.contains('\0'))
        .ok_or("Файл не является текстом UTF-8. Для установщиков проверь github_list_releases.")?;
    let (content, truncated) = crate::truncate_utf8(&raw_text, MAX_FILE_READ_CHARS);
    Ok(GitHubFileContent {
        repo: full_repo,
        branch: active_branch,
        path: clean_path,
        sha,
        size,
        content,
        truncated,
    })
}

fn release_summary(release: &Value) -> Value {
    let assets: Vec<_> = release["assets"].as_array().into_iter().flatten().map(|asset| {
        json!({
            "name": asset["name"],
            "size": asset["size"],
            "content_type": asset["content_type"],
            "browser_download_url": asset["browser_download_url"],
            "download_count": asset["download_count"],
        })
    }).collect();
    json!({
        "tag": release["tag_name"],
        "name": release["name"],
        "draft": release["draft"],
        "prerelease": release["prerelease"],
        "published_at": release["published_at"],
        "notes": release["body"].as_str().unwrap_or_default().chars().take(320).collect::<String>(),
        "assets": assets,
    })
}

#[tauri::command]
pub async fn github_list_releases(
    repo: Option<String>,
    tag: Option<String>,
    limit: Option<usize>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<Vec<Value>, String> {
    let auth = get_stored_auth(&app, &state)?;
    let (repo, _) = resolve_repo_and_branch(&auth, repo, None)?;
    let client = build_client()?;
    let url = format!("{GITHUB_API_BASE}/repos/{repo}/releases");
    if let Some(tag) = tag.as_deref().map(str::trim).filter(|tag| !tag.is_empty()) {
        let url = format!("{url}/tags/{}", encode_uri_segment(tag));
        let release = gh_get_json(&client, &auth.token, &url).await?;
        return Ok(vec![release_summary(&release)]);
    }
    let limit = limit.unwrap_or(3).clamp(1, 20);
    let data = gh_get_json(&client, &auth.token, &format!("{url}?per_page={limit}")).await?;
    let releases = data.as_array().ok_or("GitHub не вернул список релизов.")?;
    Ok(releases.iter().map(release_summary).collect())
}

fn matching_files(data: &Value, pattern: &str, limit: usize) -> Result<Value, String> {
    let tree = data["tree"].as_array().ok_or("GitHub не вернул дерево файлов.")?;
    let mut files = Vec::new();
    let mut total = 0;
    for entry in tree {
        if entry["type"] != "blob" {
            continue;
        }
        let Some(path) = entry["path"].as_str() else { continue };
        let lower = path.to_lowercase();
        let matches = if pattern.starts_with('.') && !pattern.contains(['/', '*', '?']) {
            lower.ends_with(pattern)
        } else {
            crate::wildcard_match(pattern, &lower)
                || pattern.strip_prefix("**/").is_some_and(|p| crate::wildcard_match(p, &lower))
        };
        if matches {
            total += 1;
            if files.len() < limit {
                files.push(json!({ "path": path, "size": entry["size"] }));
            }
        }
    }
    Ok(json!({
        "tree_truncated": data["truncated"].as_bool().unwrap_or(false),
        "matched": total,
        "has_more": total > files.len(),
        "files": files,
    }))
}

#[tauri::command]
pub async fn github_find_files(
    pattern: String,
    repo: Option<String>,
    branch: Option<String>,
    limit: Option<usize>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<Value, String> {
    let pattern = pattern.trim().replace('\\', "/").trim_start_matches('/').to_lowercase();
    if pattern.is_empty() {
        return Err("Укажи часть пути, расширение или маску файла.".to_string());
    }
    let auth = get_stored_auth(&app, &state)?;
    let (repo, branch) = resolve_repo_and_branch(&auth, repo, branch)?;
    let client = build_client()?;
    let branch = match branch {
        Some(branch) => branch,
        None => fetch_default_branch(&client, &auth.token, &repo).await?,
    };
    let url = format!("{GITHUB_API_BASE}/repos/{repo}/git/trees/{}?recursive=1", encode_uri_segment(&branch));
    let data = gh_get_json(&client, &auth.token, &url).await?;
    let mut result = matching_files(&data, &pattern, limit.unwrap_or(60).clamp(1, 200))?;
    result["branch"] = json!(branch);
    result["repo"] = json!(repo);
    Ok(result)
}

#[tauri::command]
pub async fn github_search_code(
    query: String,
    repo: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<Value, String> {
    let auth = get_stored_auth(&app, &state)?;
    let q = query.trim();
    if q.is_empty() {
        return Err("Пустой поисковый запрос.".to_string());
    }
    let (full_repo, _) = resolve_repo_and_branch(&auth, repo, None)?;
    let client = build_client()?;
    let full_q = format!("{q} repo:{full_repo}");
    let url = format!(
        "{GITHUB_API_BASE}/search/code?q={}&per_page=20",
        encode_uri_segment(&full_q)
    );
    let resp = client
        .get(&url)
        .header("Accept", "application/vnd.github.text-match+json")
        .header("Authorization", format!("Bearer {}", auth.token))
        .header("X-GitHub-Api-Version", GITHUB_API_VERSION)
        .send()
        .await
        .map_err(|e| format!("Ошибка сети при поиске на GitHub: {}", e.without_url()))?;
    let status = resp.status().as_u16();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("Не удалось прочитать ответ GitHub: {e}"))?;
    if status >= 400 {
        return Err(map_github_error(status, &text));
    }
    let val: Value =
        serde_json::from_str(&text).map_err(|e| format!("Некорректный JSON от GitHub: {e}"))?;
    let mut matches = Vec::new();
    if let Some(items) = val.get("items").and_then(|v| v.as_array()) {
        for item in items {
            let fragment = item
                .get("text_matches")
                .and_then(|v| v.as_array())
                .and_then(|a| a.first())
                .and_then(|m| m.get("fragment"))
                .and_then(|v| v.as_str())
                .map(String::from);
            matches.push(GitHubSearchMatch {
                path: item
                    .get("path")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                repository: item
                    .get("repository")
                    .and_then(|r| r.get("full_name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(&full_repo)
                    .to_string(),
                html_url: item
                    .get("html_url")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                fragment,
            });
        }
    }
    Ok(json!({
        "matches": matches,
        "incomplete": val["incomplete_results"],
        "total": val["total_count"],
    }))
}

#[tauri::command]
pub async fn github_write_file(
    path: String,
    content: String,
    message: String,
    branch: Option<String>,
    sha: Option<String>,
    repo: Option<String>,
    approval_token: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
    app_state: tauri::State<'_, crate::AppState>,
) -> Result<GitHubWriteResult, String> {
    crate::require_approval(
        &app_state,
        "github_write_file",
        crate::ActionKind::Edit,
        approval_token.as_deref(),
    )?;
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, branch_opt) = resolve_repo_and_branch(&auth, repo, branch)?;
    let clean_path = path.trim().trim_start_matches('/').to_string();
    if clean_path.is_empty() {
        return Err("Укажи путь к файлу.".to_string());
    }
    let commit_msg = message.trim();
    if commit_msg.is_empty() {
        return Err("Укажи текст коммита.".to_string());
    }
    let client = build_client()?;
    let active_branch = match branch_opt {
        Some(b) => b,
        None => fetch_default_branch(&client, &auth.token, &full_repo).await?,
    };
    let enc_path = encode_repo_path(&clean_path);
    let existing_sha = match sha.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        Some(s) => Some(s),
        None => {
            let check_url = format!(
                "{GITHUB_API_BASE}/repos/{full_repo}/contents/{enc_path}?ref={}",
                encode_uri_segment(&active_branch)
            );
            match gh_get_optional(&client, &auth.token, &check_url).await? {
                Some(v) => Some(v["sha"].as_str().ok_or("Путь не указывает на файл GitHub.")?.to_owned()),
                None => None,
            }
        }
    };
    let mut payload = json!({
        "message": commit_msg,
        "content": base64_encode(content.as_bytes()),
        "branch": active_branch,
    });
    if let Some(s) = existing_sha {
        payload["sha"] = json!(s);
    }
    let url = format!("{GITHUB_API_BASE}/repos/{full_repo}/contents/{enc_path}");
    let val = gh_send_json(&client, &auth.token, reqwest::Method::PUT, &url, &payload).await?;
    Ok(GitHubWriteResult {
        repo: full_repo,
        branch: active_branch,
        path: clean_path,
        sha: val
            .get("content")
            .and_then(|c| c.get("sha"))
            .and_then(|v| v.as_str())
            .map(String::from),
        commit_sha: val
            .get("commit")
            .and_then(|c| c.get("sha"))
            .and_then(|v| v.as_str())
            .map(String::from),
        html_url: val
            .get("content")
            .and_then(|c| c.get("html_url"))
            .and_then(|v| v.as_str())
            .map(String::from),
    })
}

#[tauri::command]
pub async fn github_create_branch(
    branch: String,
    from_branch: Option<String>,
    repo: Option<String>,
    approval_token: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
    app_state: tauri::State<'_, crate::AppState>,
) -> Result<Value, String> {
    crate::require_approval(
        &app_state,
        "github_create_branch",
        crate::ActionKind::Edit,
        approval_token.as_deref(),
    )?;
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, base_opt) = resolve_repo_and_branch(&auth, repo, from_branch)?;
    let new_branch = branch.trim().trim_start_matches("refs/heads/").to_string();
    if new_branch.is_empty() || new_branch.contains(char::is_whitespace) || new_branch.contains("..") {
        return Err("Некорректное имя новой ветки.".to_string());
    }
    let client = build_client()?;
    let base_branch = match base_opt {
        Some(b) => b,
        None => fetch_default_branch(&client, &auth.token, &full_repo).await?,
    };
    let ref_val = gh_get_json(
        &client,
        &auth.token,
        &format!(
            "{GITHUB_API_BASE}/repos/{full_repo}/git/ref/heads/{}",
            encode_repo_path(&base_branch)
        ),
    )
    .await?;
    let base_sha = ref_val
        .get("object")
        .and_then(|o| o.get("sha"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Не удалось получить SHA базовой ветки.".to_string())?;
    let created = gh_send_json(
        &client,
        &auth.token,
        reqwest::Method::POST,
        &format!("{GITHUB_API_BASE}/repos/{full_repo}/git/refs"),
        &json!({
            "ref": format!("refs/heads/{new_branch}"),
            "sha": base_sha
        }),
    )
    .await?;
    Ok(json!({
        "repo": full_repo,
        "branch": new_branch,
        "fromBranch": base_branch,
        "sha": created.get("object").and_then(|o| o.get("sha")).and_then(|v| v.as_str()).unwrap_or(base_sha),
    }))
}

#[tauri::command]
pub async fn github_create_pr(
    title: String,
    body: Option<String>,
    head: String,
    base: Option<String>,
    repo: Option<String>,
    approval_token: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
    app_state: tauri::State<'_, crate::AppState>,
) -> Result<GitHubPrResult, String> {
    crate::require_approval(
        &app_state,
        "github_create_pr",
        crate::ActionKind::ExecOrDelete,
        approval_token.as_deref(),
    )?;
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, _) = resolve_repo_and_branch(&auth, repo, None)?;
    let base_opt = base.map(|b| b.trim().to_string()).filter(|b| !b.is_empty());
    let clean_title = title.trim();
    let clean_head = head.trim();
    if clean_title.is_empty() || clean_head.is_empty() {
        return Err("Укажи заголовок и исходную ветку для Pull Request.".to_string());
    }
    let client = build_client()?;
    let base_branch = match base_opt {
        Some(b) => b,
        None => fetch_default_branch(&client, &auth.token, &full_repo).await?,
    };
    let val = gh_send_json(
        &client,
        &auth.token,
        reqwest::Method::POST,
        &format!("{GITHUB_API_BASE}/repos/{full_repo}/pulls"),
        &json!({
            "title": clean_title,
            "body": body.unwrap_or_default(),
            "head": clean_head,
            "base": base_branch,
        }),
    )
    .await?;
    Ok(GitHubPrResult {
        number: val.get("number").and_then(|v| v.as_u64()).unwrap_or(0),
        title: val
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or(clean_title)
            .to_string(),
        html_url: val
            .get("html_url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        state: val
            .get("state")
            .and_then(|v| v.as_str())
            .unwrap_or("open")
            .to_string(),
    })
}

#[tauri::command]
pub async fn github_edit_file(
    path: String,
    target: String,
    replacement: String,
    message: String,
    replace_all: Option<bool>,
    branch: Option<String>,
    repo: Option<String>,
    approval_token: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
    app_state: tauri::State<'_, crate::AppState>,
) -> Result<Value, String> {
    crate::require_approval(
        &app_state,
        "github_edit_file",
        crate::ActionKind::Edit,
        approval_token.as_deref(),
    )?;
    if target.is_empty() {
        return Err("Укажи непустой фрагмент target для замены.".to_string());
    }
    let commit_msg = message.trim();
    if commit_msg.is_empty() {
        return Err("Укажи текст коммита.".to_string());
    }
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, branch_opt) = resolve_repo_and_branch(&auth, repo, branch)?;
    let clean_path = path.trim().trim_start_matches('/').to_string();
    if clean_path.is_empty() {
        return Err("Укажи путь к файлу.".to_string());
    }
    let client = build_client()?;
    let active_branch = match branch_opt {
        Some(b) => b,
        None => fetch_default_branch(&client, &auth.token, &full_repo).await?,
    };
    let enc_path = encode_repo_path(&clean_path);
    let url = format!(
        "{GITHUB_API_BASE}/repos/{full_repo}/contents/{enc_path}?ref={}",
        encode_uri_segment(&active_branch)
    );
    let file_val = gh_get_json(&client, &auth.token, &url).await?;
    let sha = file_val
        .get("sha")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Путь не указывает на файл GitHub.".to_string())?
        .to_string();
    let encoded = file_val
        .get("content")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Файл слишком большой или не содержит текстового содержимого.".to_string())?;
    let raw_bytes = crate::decode_base64(encoded)?;
    let before = String::from_utf8(raw_bytes)
        .map_err(|_| "Файл не является текстом UTF-8 и не может быть отредактирован точечно.".to_string())?;

    let eol = crate::detect_dominant_eol(&before);
    let norm_before = before.replace("\r\n", "\n");
    let norm_target = target.replace("\r\n", "\n");
    let norm_repl = replacement.replace("\r\n", "\n");

    let count = norm_before.matches(&norm_target).count();
    if count == 0 {
        return Err("Указанный фрагмент target не найден в файле GitHub. Сначала прочитай актуальную версию файла.".to_string());
    }
    let do_all = replace_all.unwrap_or(false);
    let (norm_after, replacements) = if do_all {
        (norm_before.replace(&norm_target, &norm_repl), count)
    } else {
        (norm_before.replacen(&norm_target, &norm_repl, 1), 1)
    };
    let after = crate::convert_eol(&norm_after, eol);
    let diff = crate::build_compact_diff(&clean_path, &norm_before, &norm_after);

    let put_url = format!("{GITHUB_API_BASE}/repos/{full_repo}/contents/{enc_path}");
    let payload = json!({
        "message": commit_msg,
        "content": base64_encode(after.as_bytes()),
        "sha": sha,
        "branch": active_branch,
    });
    let val = gh_send_json(&client, &auth.token, reqwest::Method::PUT, &put_url, &payload).await?;
    Ok(json!({
        "repo": full_repo,
        "branch": active_branch,
        "path": clean_path,
        "replacements": replacements,
        "diff": diff,
        "commitSha": val.get("commit").and_then(|c| c.get("sha")).and_then(|v| v.as_str()),
        "htmlUrl": val.get("content").and_then(|c| c.get("html_url")).and_then(|v| v.as_str()),
    }))
}

#[tauri::command]
pub async fn github_delete_file(
    path: String,
    message: String,
    branch: Option<String>,
    sha: Option<String>,
    repo: Option<String>,
    approval_token: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
    app_state: tauri::State<'_, crate::AppState>,
) -> Result<Value, String> {
    crate::require_approval(
        &app_state,
        "github_delete_file",
        crate::ActionKind::ExecOrDelete,
        approval_token.as_deref(),
    )?;
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, branch_opt) = resolve_repo_and_branch(&auth, repo, branch)?;
    let clean_path = path.trim().trim_start_matches('/').to_string();
    let commit_msg = message.trim();
    if clean_path.is_empty() || commit_msg.is_empty() {
        return Err("Укажи путь к файлу и текст коммита.".to_string());
    }
    let client = build_client()?;
    let active_branch = match branch_opt {
        Some(b) => b,
        None => fetch_default_branch(&client, &auth.token, &full_repo).await?,
    };
    let enc_path = encode_repo_path(&clean_path);
    let target_sha = match sha.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        Some(s) => s,
        None => {
            let check_url = format!(
                "{GITHUB_API_BASE}/repos/{full_repo}/contents/{enc_path}?ref={}",
                encode_uri_segment(&active_branch)
            );
            let v = gh_get_json(&client, &auth.token, &check_url).await?;
            v["sha"]
                .as_str()
                .ok_or("Путь не указывает на файл GitHub.")?
                .to_owned()
        }
    };
    let url = format!("{GITHUB_API_BASE}/repos/{full_repo}/contents/{enc_path}");
    let val = gh_send_json(
        &client,
        &auth.token,
        reqwest::Method::DELETE,
        &url,
        &json!({
            "message": commit_msg,
            "sha": target_sha,
            "branch": active_branch,
        }),
    )
    .await?;
    Ok(json!({
        "ok": true,
        "repo": full_repo,
        "branch": active_branch,
        "path": clean_path,
        "commitSha": val.get("commit").and_then(|c| c.get("sha")).and_then(|v| v.as_str()),
    }))
}

#[tauri::command]
pub async fn github_list_issues(
    state_filter: Option<String>,
    limit: Option<usize>,
    repo: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<Value, String> {
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, _) = resolve_repo_and_branch(&auth, repo, None)?;
    let st = match state_filter.as_deref().map(str::trim) {
        Some("closed") => "closed",
        Some("all") => "all",
        _ => "open",
    };
    let lim = limit.unwrap_or(20).clamp(1, 50);
    let client = build_client()?;
    let url = format!(
        "{GITHUB_API_BASE}/repos/{full_repo}/issues?state={st}&per_page={}",
        (lim + 10).min(60)
    );
    let val = gh_get_json(&client, &auth.token, &url).await?;
    let mut items = Vec::new();
    if let Some(arr) = val.as_array() {
        for item in arr {
            if item.get("pull_request").is_some() {
                continue;
            }
            let labels: Vec<String> = item
                .get("labels")
                .and_then(|v| v.as_array())
                .map(|ls| {
                    ls.iter()
                        .filter_map(|l| l.get("name").and_then(|n| n.as_str()).map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            items.push(json!({
                "number": item["number"],
                "title": item["title"],
                "state": item["state"],
                "author": item.get("user").and_then(|u| u.get("login")).and_then(|v| v.as_str()).unwrap_or(""),
                "comments": item.get("comments").and_then(|v| v.as_u64()).unwrap_or(0),
                "labels": labels,
                "updatedAt": item["updated_at"],
                "htmlUrl": item["html_url"],
            }));
            if items.len() >= lim {
                break;
            }
        }
    }
    Ok(json!({ "repo": full_repo, "state": st, "issues": items }))
}

#[tauri::command]
pub async fn github_get_issue(
    number: u64,
    repo: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<Value, String> {
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, _) = resolve_repo_and_branch(&auth, repo, None)?;
    let client = build_client()?;
    let issue_url = format!("{GITHUB_API_BASE}/repos/{full_repo}/issues/{number}");
    let comments_url = format!("{GITHUB_API_BASE}/repos/{full_repo}/issues/{number}/comments?per_page=20");
    let issue = gh_get_json(&client, &auth.token, &issue_url).await?;
    let comments_val = gh_get_json(&client, &auth.token, &comments_url).await.unwrap_or_else(|_| json!([]));
    let comments: Vec<Value> = comments_val
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|c| {
                    let body = c.get("body").and_then(|v| v.as_str()).unwrap_or("");
                    let (clipped, _) = crate::truncate_utf8(body, 2000);
                    json!({
                        "author": c.get("user").and_then(|u| u.get("login")).and_then(|v| v.as_str()).unwrap_or(""),
                        "createdAt": c["created_at"],
                        "body": clipped,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let body = issue.get("body").and_then(|v| v.as_str()).unwrap_or("");
    let (clipped_body, _) = crate::truncate_utf8(body, 8000);
    Ok(json!({
        "repo": full_repo,
        "number": issue["number"],
        "title": issue["title"],
        "state": issue["state"],
        "author": issue.get("user").and_then(|u| u.get("login")).and_then(|v| v.as_str()).unwrap_or(""),
        "body": clipped_body,
        "htmlUrl": issue["html_url"],
        "comments": comments,
    }))
}

#[tauri::command]
pub async fn github_create_issue(
    title: String,
    body: Option<String>,
    labels: Option<Vec<String>>,
    repo: Option<String>,
    approval_token: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
    app_state: tauri::State<'_, crate::AppState>,
) -> Result<Value, String> {
    crate::require_approval(
        &app_state,
        "github_create_issue",
        crate::ActionKind::Edit,
        approval_token.as_deref(),
    )?;
    let clean_title = title.trim();
    if clean_title.is_empty() {
        return Err("Укажи заголовок задачи.".to_string());
    }
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, _) = resolve_repo_and_branch(&auth, repo, None)?;
    let client = build_client()?;
    let mut payload = json!({
        "title": clean_title,
        "body": body.unwrap_or_default(),
    });
    if let Some(ls) = labels.filter(|v| !v.is_empty()) {
        payload["labels"] = json!(ls);
    }
    let val = gh_send_json(
        &client,
        &auth.token,
        reqwest::Method::POST,
        &format!("{GITHUB_API_BASE}/repos/{full_repo}/issues"),
        &payload,
    )
    .await?;
    Ok(json!({
        "repo": full_repo,
        "number": val["number"],
        "title": val["title"],
        "state": val["state"],
        "htmlUrl": val["html_url"],
    }))
}

#[tauri::command]
pub async fn github_comment_issue(
    number: u64,
    body: String,
    repo: Option<String>,
    approval_token: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
    app_state: tauri::State<'_, crate::AppState>,
) -> Result<Value, String> {
    crate::require_approval(
        &app_state,
        "github_comment_issue",
        crate::ActionKind::Edit,
        approval_token.as_deref(),
    )?;
    let clean_body = body.trim();
    if clean_body.is_empty() {
        return Err("Комментарий не может быть пустым.".to_string());
    }
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, _) = resolve_repo_and_branch(&auth, repo, None)?;
    let client = build_client()?;
    let val = gh_send_json(
        &client,
        &auth.token,
        reqwest::Method::POST,
        &format!("{GITHUB_API_BASE}/repos/{full_repo}/issues/{number}/comments"),
        &json!({ "body": clean_body }),
    )
    .await?;
    Ok(json!({
        "repo": full_repo,
        "number": number,
        "id": val["id"],
        "htmlUrl": val["html_url"],
    }))
}

#[tauri::command]
pub async fn github_list_prs(
    state_filter: Option<String>,
    limit: Option<usize>,
    repo: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<Value, String> {
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, _) = resolve_repo_and_branch(&auth, repo, None)?;
    let st = match state_filter.as_deref().map(str::trim) {
        Some("closed") => "closed",
        Some("all") => "all",
        _ => "open",
    };
    let lim = limit.unwrap_or(15).clamp(1, 40);
    let client = build_client()?;
    let url = format!("{GITHUB_API_BASE}/repos/{full_repo}/pulls?state={st}&per_page={lim}");
    let val = gh_get_json(&client, &auth.token, &url).await?;
    let prs: Vec<Value> = val
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|p| {
                    json!({
                        "number": p["number"],
                        "title": p["title"],
                        "state": p["state"],
                        "draft": p.get("draft").and_then(|v| v.as_bool()).unwrap_or(false),
                        "author": p.get("user").and_then(|u| u.get("login")).and_then(|v| v.as_str()).unwrap_or(""),
                        "head": p.get("head").and_then(|h| h.get("ref")).and_then(|v| v.as_str()).unwrap_or(""),
                        "base": p.get("base").and_then(|b| b.get("ref")).and_then(|v| v.as_str()).unwrap_or(""),
                        "updatedAt": p["updated_at"],
                        "htmlUrl": p["html_url"],
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(json!({ "repo": full_repo, "state": st, "prs": prs }))
}

#[tauri::command]
pub async fn github_get_pr(
    number: u64,
    repo: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<Value, String> {
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, _) = resolve_repo_and_branch(&auth, repo, None)?;
    let client = build_client()?;
    let pr = gh_get_json(
        &client,
        &auth.token,
        &format!("{GITHUB_API_BASE}/repos/{full_repo}/pulls/{number}"),
    )
    .await?;
    let files_val = gh_get_json(
        &client,
        &auth.token,
        &format!("{GITHUB_API_BASE}/repos/{full_repo}/pulls/{number}/files?per_page=30"),
    )
    .await
    .unwrap_or_else(|_| json!([]));
    let files: Vec<Value> = files_val
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|f| {
                    let patch = f.get("patch").and_then(|v| v.as_str()).unwrap_or("");
                    let (clipped_patch, _) = crate::truncate_utf8(patch, 1500);
                    json!({
                        "filename": f["filename"],
                        "status": f["status"],
                        "additions": f["additions"],
                        "deletions": f["deletions"],
                        "patch": clipped_patch,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let body = pr.get("body").and_then(|v| v.as_str()).unwrap_or("");
    let (clipped_body, _) = crate::truncate_utf8(body, 6000);
    Ok(json!({
        "repo": full_repo,
        "number": pr["number"],
        "title": pr["title"],
        "state": pr["state"],
        "draft": pr.get("draft").and_then(|v| v.as_bool()).unwrap_or(false),
        "merged": pr.get("merged").and_then(|v| v.as_bool()).unwrap_or(false),
        "mergeable": pr["mergeable"],
        "author": pr.get("user").and_then(|u| u.get("login")).and_then(|v| v.as_str()).unwrap_or(""),
        "head": pr.get("head").and_then(|h| h.get("ref")).and_then(|v| v.as_str()).unwrap_or(""),
        "base": pr.get("base").and_then(|b| b.get("ref")).and_then(|v| v.as_str()).unwrap_or(""),
        "additions": pr["additions"],
        "deletions": pr["deletions"],
        "changedFiles": pr["changed_files"],
        "body": clipped_body,
        "htmlUrl": pr["html_url"],
        "files": files,
    }))
}

#[tauri::command]
pub async fn github_merge_pr(
    number: u64,
    merge_method: Option<String>,
    commit_title: Option<String>,
    repo: Option<String>,
    approval_token: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
    app_state: tauri::State<'_, crate::AppState>,
) -> Result<Value, String> {
    crate::require_approval(
        &app_state,
        "github_merge_pr",
        crate::ActionKind::ExecOrDelete,
        approval_token.as_deref(),
    )?;
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, _) = resolve_repo_and_branch(&auth, repo, None)?;
    let method = match merge_method.as_deref().map(str::trim) {
        Some("squash") => "squash",
        Some("rebase") => "rebase",
        _ => "merge",
    };
    let mut payload = json!({ "merge_method": method });
    if let Some(t) = commit_title.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        payload["commit_title"] = json!(t);
    }
    let client = build_client()?;
    let val = gh_send_json(
        &client,
        &auth.token,
        reqwest::Method::PUT,
        &format!("{GITHUB_API_BASE}/repos/{full_repo}/pulls/{number}/merge"),
        &payload,
    )
    .await?;
    Ok(json!({
        "repo": full_repo,
        "number": number,
        "merged": val.get("merged").and_then(|v| v.as_bool()).unwrap_or(true),
        "sha": val["sha"],
        "message": val["message"],
    }))
}

#[tauri::command]
pub async fn github_list_workflow_runs(
    limit: Option<usize>,
    run_id: Option<u64>,
    repo: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<Value, String> {
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, _) = resolve_repo_and_branch(&auth, repo, None)?;
    let client = build_client()?;

    if let Some(rid) = run_id {
        let jobs_val = gh_get_json(
            &client,
            &auth.token,
            &format!("{GITHUB_API_BASE}/repos/{full_repo}/actions/runs/{rid}/jobs?per_page=30"),
        )
        .await?;
        let jobs: Vec<Value> = jobs_val
            .get("jobs")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|j| {
                        let failed_steps: Vec<Value> = j
                            .get("steps")
                            .and_then(|s| s.as_array())
                            .map(|steps| {
                                steps
                                    .iter()
                                    .filter(|st| {
                                        let c = st.get("conclusion").and_then(|v| v.as_str()).unwrap_or("");
                                        c == "failure" || c == "cancelled" || c == "timed_out"
                                    })
                                    .map(|st| json!({ "name": st["name"], "conclusion": st["conclusion"], "number": st["number"] }))
                                    .collect()
                            })
                            .unwrap_or_default();
                        json!({
                            "id": j["id"],
                            "name": j["name"],
                            "status": j["status"],
                            "conclusion": j["conclusion"],
                            "htmlUrl": j["html_url"],
                            "failedSteps": failed_steps,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        return Ok(json!({ "repo": full_repo, "runId": rid, "jobs": jobs }));
    }

    let lim = limit.unwrap_or(10).clamp(1, 25);
    let val = gh_get_json(
        &client,
        &auth.token,
        &format!("{GITHUB_API_BASE}/repos/{full_repo}/actions/runs?per_page={lim}"),
    )
    .await?;
    let runs: Vec<Value> = val
        .get("workflow_runs")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|r| {
                    json!({
                        "id": r["id"],
                        "name": r["name"],
                        "displayTitle": r["display_title"],
                        "status": r["status"],
                        "conclusion": r["conclusion"],
                        "branch": r["head_branch"],
                        "event": r["event"],
                        "createdAt": r["created_at"],
                        "htmlUrl": r["html_url"],
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(json!({ "repo": full_repo, "runs": runs }))
}

#[tauri::command]
pub async fn github_rerun_workflow(
    run_id: u64,
    failed_only: Option<bool>,
    repo: Option<String>,
    approval_token: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
    app_state: tauri::State<'_, crate::AppState>,
) -> Result<Value, String> {
    crate::require_approval(
        &app_state,
        "github_rerun_workflow",
        crate::ActionKind::ExecOrDelete,
        approval_token.as_deref(),
    )?;
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, _) = resolve_repo_and_branch(&auth, repo, None)?;
    let endpoint = if failed_only.unwrap_or(false) {
        format!("{GITHUB_API_BASE}/repos/{full_repo}/actions/runs/{run_id}/rerun-failed-jobs")
    } else {
        format!("{GITHUB_API_BASE}/repos/{full_repo}/actions/runs/{run_id}/rerun")
    };
    let client = build_client()?;
    let _ = gh_send_json(&client, &auth.token, reqwest::Method::POST, &endpoint, &json!({})).await?;
    Ok(json!({ "ok": true, "repo": full_repo, "runId": run_id, "failedOnly": failed_only.unwrap_or(false) }))
}

#[tauri::command]
pub async fn github_list_commits(
    branch: Option<String>,
    limit: Option<usize>,
    repo: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<Value, String> {
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, branch_opt) = resolve_repo_and_branch(&auth, repo, branch)?;
    let lim = limit.unwrap_or(15).clamp(1, 40);
    let mut url = format!("{GITHUB_API_BASE}/repos/{full_repo}/commits?per_page={lim}");
    if let Some(br) = branch_opt.as_deref() {
        url.push_str(&format!("&sha={}", encode_uri_segment(br)));
    }
    let client = build_client()?;
    let val = gh_get_json(&client, &auth.token, &url).await?;
    let commits: Vec<Value> = val
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|c| {
                    let sha = c.get("sha").and_then(|v| v.as_str()).unwrap_or("");
                    let msg = c
                        .get("commit")
                        .and_then(|m| m.get("message"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let first_line = msg.lines().next().unwrap_or("");
                    json!({
                        "sha": sha.chars().take(7).collect::<String>(),
                        "fullSha": sha,
                        "message": first_line,
                        "author": c.get("commit").and_then(|m| m.get("author")).and_then(|a| a.get("name")).and_then(|v| v.as_str()).unwrap_or(""),
                        "date": c.get("commit").and_then(|m| m.get("author")).and_then(|a| a.get("date")).and_then(|v| v.as_str()).unwrap_or(""),
                        "htmlUrl": c["html_url"],
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(json!({ "repo": full_repo, "branch": branch_opt, "commits": commits }))
}

#[tauri::command]
pub async fn github_compare_branches(
    base: String,
    head: String,
    repo: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
) -> Result<Value, String> {
    let clean_base = base.trim();
    let clean_head = head.trim();
    if clean_base.is_empty() || clean_head.is_empty() {
        return Err("Укажи ветки base и head для сравнения.".to_string());
    }
    let auth = get_stored_auth(&app, &state)?;
    let (full_repo, _) = resolve_repo_and_branch(&auth, repo, None)?;
    let client = build_client()?;
    let url = format!(
        "{GITHUB_API_BASE}/repos/{full_repo}/compare/{}...{}",
        encode_uri_segment(clean_base),
        encode_uri_segment(clean_head)
    );
    let val = gh_get_json(&client, &auth.token, &url).await?;
    let files: Vec<Value> = val
        .get("files")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .take(40)
                .map(|f| {
                    json!({
                        "filename": f["filename"],
                        "status": f["status"],
                        "additions": f["additions"],
                        "deletions": f["deletions"],
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(json!({
        "repo": full_repo,
        "status": val["status"],
        "aheadBy": val["ahead_by"],
        "behindBy": val["behind_by"],
        "totalCommits": val["total_commits"],
        "htmlUrl": val["html_url"],
        "files": files,
    }))
}

fn parse_github_remote_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let rest = if let Some(s) = trimmed.strip_prefix("https://github.com/") {
        s
    } else if let Some(s) = trimmed.strip_prefix("http://github.com/") {
        s
    } else if let Some(s) = trimmed.strip_prefix("git@github.com:") {
        s
    } else if let Some(s) = trimmed.strip_prefix("ssh://git@github.com/") {
        s
    } else {
        return None;
    };
    let clean = rest.strip_suffix(".git").unwrap_or(rest).trim_matches('/');
    validate_repo_full_name(clean).ok()
}

#[tauri::command]
pub async fn detect_workspace_github_repo(
    app_state: tauri::State<'_, crate::AppState>,
) -> Result<Value, String> {
    let root = crate::get_workspace_root(&app_state)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<Value, String> {
        let git_dir = root.join(".git");
        let config_path = if git_dir.is_dir() {
            git_dir.join("config")
        } else if git_dir.is_file() {
            let pointer = fs::read_to_string(&git_dir).unwrap_or_default();
            let linked = pointer
                .trim()
                .strip_prefix("gitdir:")
                .map(|s| root.join(s.trim()));
            match linked {
                Some(p) => p.join("config"),
                None => return Ok(json!({ "repo": null, "branch": null })),
            }
        } else {
            return Ok(json!({ "repo": null, "branch": null }));
        };

        let mut detected_repo: Option<String> = None;
        if let Ok(cfg) = fs::read_to_string(&config_path) {
            let mut in_origin = false;
            for line in cfg.lines() {
                let l = line.trim();
                if l.starts_with('[') && l.ends_with(']') {
                    in_origin = l.eq_ignore_ascii_case("[remote \"origin\"]");
                    continue;
                }
                if in_origin {
                    if let Some((k, v)) = l.split_once('=') {
                        if k.trim().eq_ignore_ascii_case("url") {
                            detected_repo = parse_github_remote_url(v);
                            break;
                        }
                    }
                }
            }
        }

        let head_path = config_path.parent().map(|p| p.join("HEAD"));
        let detected_branch = head_path
            .and_then(|p| fs::read_to_string(p).ok())
            .and_then(|h| {
                h.trim()
                    .strip_prefix("ref: refs/heads/")
                    .map(|b| b.trim().to_string())
            });

        Ok(json!({
            "repo": detected_repo,
            "branch": detected_branch,
        }))
    })
    .await
    .map_err(|e| format!("Ошибка проверки git-конфига: {e}"))?
}

#[tauri::command]
pub async fn github_clone_repo(
    repo: Option<String>,
    branch: Option<String>,
    approval_token: Option<String>,
    app: AppHandle,
    state: tauri::State<'_, GitHubState>,
    app_state: tauri::State<'_, crate::AppState>,
) -> Result<Value, String> {
    #[cfg(target_os = "android")]
    {
        let _ = (repo, branch, approval_token, app, state, app_state);
        return Err("Клонирование через локальный git доступно только на ПК.".to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
        crate::require_approval(
            &app_state,
            "github_clone_repo",
            crate::ActionKind::ExecOrDelete,
            approval_token.as_deref(),
        )?;
        let auth = get_stored_auth(&app, &state)?;
        let (full_repo, branch_opt) = resolve_repo_and_branch(&auth, repo, branch)?;
        let repo_name = full_repo.split('/').nth(1).unwrap_or("repo").to_string();
        let parent = tauri::async_runtime::spawn_blocking(|| {
            rfd::FileDialog::new()
                .set_title("Выбери папку, куда клонировать репозиторий")
                .pick_folder()
        })
        .await
        .map_err(|e| format!("Ошибка диалога: {e}"))?;
        let Some(parent_dir) = parent else {
            return Ok(json!({ "cancelled": true }));
        };
        let dest_dir = parent_dir.join(&repo_name);
        if dest_dir.exists() {
            return Err(format!("Папка «{}» уже существует.", dest_dir.display()));
        }
        let token = auth.token.clone();
        let clone_url = format!("https://github.com/{full_repo}.git");
        let dest_clone = dest_dir.clone();
        let out_res = tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
            let auth_basic = base64_encode(format!("x-access-token:{token}").as_bytes());
            let mut cmd = std::process::Command::new("git");
            crate::sanitize_child_env(&mut cmd);
            cmd.args([
                "-c",
                &format!("http.https://github.com/.extraheader=AUTHORIZATION: basic {auth_basic}"),
                "clone",
                "--depth",
                "1",
            ]);
            if let Some(br) = branch_opt.as_deref() {
                cmd.args(["--branch", br]);
            }
            cmd.arg(&clone_url).arg(&dest_clone);
            cmd.stdin(std::process::Stdio::null());
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x08000000);
            }
            let output = cmd.output().map_err(|e| format!("Не удалось запустить git clone: {e}"))?;
            if !output.status.success() {
                let err = String::from_utf8_lossy(&output.stderr);
                return Err(format!("Ошибка клонирования: {}", err.trim()));
            }
            Ok(dest_clone.to_string_lossy().into_owned())
        })
        .await
        .map_err(|e| format!("Ошибка потока клонирования: {e}"))??;

        Ok(json!({
            "cancelled": false,
            "repo": full_repo,
            "path": out_res,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::parse_github_remote_url;

    #[test]
    fn parses_github_remote_urls_safely() {
        assert_eq!(
            parse_github_remote_url("https://github.com/qualbyyy/aezakami.git"),
            Some("qualbyyy/aezakami".to_string())
        );
        assert_eq!(
            parse_github_remote_url("git@github.com:qualbyyy/aezakami.git"),
            Some("qualbyyy/aezakami".to_string())
        );
        assert_eq!(
            parse_github_remote_url("ssh://git@github.com/qualbyyy/aezakami/"),
            Some("qualbyyy/aezakami".to_string())
        );
        assert_eq!(parse_github_remote_url("https://gitlab.com/user/repo.git"), None);
        assert_eq!(parse_github_remote_url("https://github.com/user/repo/extra"), None);
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub release_url: String,
    pub download_url: String,
    pub asset_name: Option<String>,
    pub published_at: Option<String>,
}

fn parse_semver_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim().trim_start_matches('v').trim_start_matches('V');
    let core = trimmed.split(['-', '+']).next().unwrap_or(trimmed);
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

fn pick_update_asset(assets: &[Value]) -> Option<(String, String)> {
    let match_name = |predicate: &dyn Fn(&str) -> bool| -> Option<(String, String)> {
        for item in assets {
            let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let url = item
                .get("browser_download_url")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !name.is_empty() && !url.is_empty() && predicate(&name.to_lowercase()) {
                return Some((name.to_string(), url.to_string()));
            }
        }
        None
    };

    if cfg!(target_os = "android") {
        return match_name(&|n| n.ends_with(".apk"));
    }
    if cfg!(target_os = "windows") {
        return match_name(&|n| n.ends_with("-setup.exe"))
            .or_else(|| match_name(&|n| n.ends_with(".exe")))
            .or_else(|| match_name(&|n| n.ends_with(".msi")));
    }
    match_name(&|n| n.ends_with(".appimage"))
        .or_else(|| match_name(&|n| n.ends_with(".deb")))
        .or_else(|| match_name(&|n| n.ends_with(".rpm")))
}

#[tauri::command]
pub async fn check_app_update(app: AppHandle) -> Result<AppUpdateInfo, String> {
    let current = app.package_info().version.to_string();
    let client = build_client()?;
    let resp = client
        .get(format!("{GITHUB_API_BASE}/repos/qualbyyy/aezakami/releases/latest"))
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header("User-Agent", format!("aezakami-agent/{current}"))
        .send()
        .await
        .map_err(|e| format!("Не удалось связаться с GitHub: {e}"))?;

    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("Ошибка чтения ответа GitHub: {e}"))?;

    if status.as_u16() == 404 {
        return Err("Опубликованных релизов пока нет.".to_string());
    }
    if status.as_u16() == 403 || status.as_u16() == 429 {
        return Err("GitHub временно ограничил запросы. Попробуй позже.".to_string());
    }
    if !status.is_success() {
        return Err(map_github_error(status.as_u16(), &text));
    }

    let val: Value = serde_json::from_str(&text)
        .map_err(|_| "Не удалось разобрать ответ о последнем релизе.".to_string())?;
    let tag = val
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if tag.is_empty() {
        return Err("В последнем релизе не указана версия.".to_string());
    }
    let latest_clean = tag.trim_start_matches('v').trim_start_matches('V').to_string();
    let release_url = val
        .get("html_url")
        .and_then(|v| v.as_str())
        .unwrap_or("https://github.com/qualbyyy/aezakami/releases/latest")
        .to_string();
    let assets = val
        .get("assets")
        .and_then(|v| v.as_array())
        .map(|a| a.as_slice())
        .unwrap_or(&[]);
    let (asset_name, download_url) = match pick_update_asset(assets) {
        Some((name, url)) => (Some(name), url),
        None => (None, release_url.clone()),
    };

    let update_available = match (parse_semver_tuple(&current), parse_semver_tuple(&latest_clean)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => latest_clean != current,
    };

    Ok(AppUpdateInfo {
        current_version: current,
        latest_version: latest_clean,
        update_available,
        release_url,
        download_url,
        asset_name,
        published_at: val
            .get("published_at")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
    })
}
