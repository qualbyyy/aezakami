use futures_util::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Client, Method, Url};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::{IpAddr, ToSocketAddrs};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;

const MAX_REQUEST_BYTES: usize = 2 * 1024 * 1024;
const MAX_LOCAL_REQUEST_BYTES: usize = 12 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const CONNECT_TIMEOUT_SECS: u64 = 12;
const REQUEST_TIMEOUT_SECS: u64 = 120;
const TCP_KEEPALIVE_SECS: u64 = 30;
const POOL_IDLE_TIMEOUT_SECS: u64 = 90;

const ALLOWED_PATHS: &[&str] = &[
    "/models",
    "/chat/completions",
    "/messages",
    "/search",
    "/res/v1/web/search",
];
const ALLOWED_WEB_HOST: &str = "nethers-gemini.qualbyy.workers.dev";
const ALLOWED_WEB_PREFIXES: &[&str] = &[
    "/web/chat",
    "/web/status",
    "/web/chats",
    "/web/pro-request",
    "/web/stars-invoice",
    "/web/revoke",
    "/web/tavily",
    "/web/search",
    "/web/transcribe",
    "/web/models",
    "/web/providers",
    "/web/auth",
    "/web/personas",
    "/web/projects",
    "/web/live-voice",
    "/web/tts",
    "/web/avatar",
    "/web/bot",
];
const ALLOWED_YANDEX_HOST: &str = "functions.yandexcloud.net";
const ALLOWED_HEADERS: &[&str] = &[
    "authorization",
    "content-type",
    "accept",
    "x-api-key",
    "x-subscription-token",
    "x-proxy-target",
    "x-upstream-authorization",
    "x-telegram-init-data",
    "user-agent",
    "anthropic-version",
    "anthropic-dangerous-direct-browser-access",
];

#[derive(Default)]
pub struct HttpProxyState {
    aborts: Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>,
    client: Mutex<Option<Client>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpProxyRequest {
    pub id: String,
    pub url: String,
    pub method: String,
    pub headers: Option<HashMap<String, String>>,
    pub body: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpProxyResponseMeta {
    pub id: String,
    pub status: u16,
    pub status_text: String,
    pub headers: HashMap<String, String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct HttpProxyChunkPayload {
    id: String,
    data: String,
    #[serde(skip_serializing_if = "is_false")]
    is_base64: bool,
    done: bool,
    error: Option<String>,
}

fn is_false(v: &bool) -> bool {
    !*v
}

fn is_binary_content_type(content_type: Option<&str>) -> bool {
    let ct = content_type
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    ct.starts_with("image/")
        || ct.starts_with("audio/")
        || ct.starts_with("video/")
        || ct == "application/pdf"
        || ct == "application/octet-stream"
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let mut chunks = bytes.chunks_exact(3);
    for c in &mut chunks {
        let n = ((c[0] as u32) << 16) | ((c[1] as u32) << 8) | (c[2] as u32);
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(TABLE[(n & 0x3f) as usize] as char);
    }
    let rem = chunks.remainder();
    match rem.len() {
        1 => {
            let n = (rem[0] as u32) << 16;
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push('=');
            out.push('=');
        }
        2 => {
            let n = ((rem[0] as u32) << 16) | ((rem[1] as u32) << 8);
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

fn is_loopback_host(host: &str) -> bool {
    let clean = host
        .trim()
        .to_ascii_lowercase()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    clean == "localhost" || clean == "127.0.0.1" || clean == "::1"
}

fn is_disallowed_ip(ip: IpAddr) -> bool {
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
                return is_disallowed_ip(IpAddr::V4(mapped));
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // ULA fc00::/7
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
        }
    }
}

fn is_metadata_or_link_local_host(host: &str) -> bool {
    let clean = host
        .trim()
        .to_ascii_lowercase()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    if clean == "169.254.169.254" || clean == "metadata.google.internal" {
        return true;
    }
    if let Ok(ip) = clean.parse::<IpAddr>() {
        return is_disallowed_ip(ip);
    }
    false
}

fn is_allowed_web_endpoint(host: &str, path: &str) -> bool {
    if !host.eq_ignore_ascii_case(ALLOWED_WEB_HOST) {
        return false;
    }
    if path.contains("..") {
        return false;
    }
    ALLOWED_WEB_PREFIXES
        .iter()
        .any(|prefix| path == *prefix || path.starts_with(&format!("{prefix}/")))
}

fn is_allowed_yandex_relay(host: &str, path: &str) -> bool {
    if !host.eq_ignore_ascii_case(ALLOWED_YANDEX_HOST) {
        return false;
    }
    let clean = path.trim_matches('/');
    !clean.is_empty()
        && !clean.contains('/')
        && !clean.contains("..")
        && clean.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn validate_target_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Пустой адрес запроса.".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "Некорректный URL провайдера.".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("URL не должен содержать учётные данные.".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "В URL отсутствует хост.".to_string())?;
    let host_unbracketed = host
        .trim()
        .to_ascii_lowercase()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let is_local_http = parsed.scheme() == "http" && is_loopback_host(&host_unbracketed);
    if !is_local_http
        && (is_loopback_host(&host_unbracketed)
            || is_metadata_or_link_local_host(&host_unbracketed))
    {
        return Err("Этот адрес заблокирован политикой безопасности.".to_string());
    }
    if let Ok(ip) = host_unbracketed.parse::<IpAddr>() {
        let allowed_loopback = is_local_http && ip.is_loopback();
        if !allowed_loopback && is_disallowed_ip(ip) {
            return Err("Этот адрес заблокирован политикой безопасности.".to_string());
        }
    }
    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback_host(&host_unbracketed) => {}
        _ => {
            return Err(
                "Разрешены только HTTPS-адреса (или HTTP для localhost/127.0.0.1).".to_string(),
            );
        }
    }
    let path = parsed.path();
    let is_ddg_html =
        host.eq_ignore_ascii_case("html.duckduckgo.com") && (path == "/html/" || path == "/html");
    let is_web_api = parsed.scheme() == "https" && is_allowed_web_endpoint(host, path);
    let is_yandex_relay = parsed.scheme() == "https" && is_allowed_yandex_relay(host, path);
    if !is_ddg_html
        && !is_web_api
        && !is_yandex_relay
        && !ALLOWED_PATHS.iter().any(|suffix| path.ends_with(suffix))
    {
        return Err(
            "Недопустимый путь API. Разрешены только конечные точки ИИ-провайдеров, встроенной модели и поиска."
                .to_string(),
        );
    }
    Ok(parsed)
}

fn build_client() -> Result<Client, String> {
    // Reject all automatic redirects at client level; http_proxy_stream follows
    // same-origin redirects manually with strict validation to prevent header leaks.
    Client::builder()
        .connect_timeout(Duration::from_secs(CONNECT_TIMEOUT_SECS))
        .read_timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
        .tcp_keepalive(Duration::from_secs(TCP_KEEPALIVE_SECS))
        .pool_idle_timeout(Duration::from_secs(POOL_IDLE_TIMEOUT_SECS))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("Не удалось инициализировать встроенный HTTP-клиент: {e}"))
}

fn get_or_build_client(state: &HttpProxyState) -> Result<Client, String> {
    {
        let guard = state
            .client
            .lock()
            .map_err(|_| "Не удалось получить состояние HTTP-клиента".to_string())?;
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.clone());
        }
    }
    let created = build_client()?;
    if let Ok(mut guard) = state.client.lock() {
        if guard.is_none() {
            *guard = Some(created.clone());
        }
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.clone());
        }
    }
    Ok(created)
}

#[tauri::command]
pub async fn http_proxy_abort(
    id: String,
    state: tauri::State<'_, HttpProxyState>,
) -> Result<bool, String> {
    let sender = state
        .aborts
        .lock()
        .map_err(|_| "Не удалось получить состояние запросов".to_string())?
        .remove(id.trim());
    if let Some(tx) = sender {
        let _ = tx.send(());
        return Ok(true);
    }
    Ok(false)
}

fn is_same_origin(a: &Url, b: &Url) -> bool {
    a.scheme().eq_ignore_ascii_case(b.scheme())
        && a.host_str().map(|h| h.to_ascii_lowercase())
            == b.host_str().map(|h| h.to_ascii_lowercase())
        && a.port_or_known_default() == b.port_or_known_default()
}

fn resolve_and_validate_target_url(raw: &str) -> Result<(Url, Vec<std::net::SocketAddr>), String> {
    let parsed = validate_target_url(raw)?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "В URL отсутствует хост.".to_string())?;
    let host_unbracketed = host
        .trim()
        .to_ascii_lowercase()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let port = parsed.port_or_known_default().unwrap_or(443);
    if parsed.scheme() == "http" && is_loopback_host(&host_unbracketed) {
        return Ok((parsed, Vec::new()));
    }
    if let Ok(ip) = host_unbracketed.parse::<IpAddr>() {
        return Ok((parsed, vec![std::net::SocketAddr::new(ip, port)]));
    }
    let addrs: Vec<std::net::SocketAddr> = (host_unbracketed.as_str(), port)
        .to_socket_addrs()
        .map_err(|_| "Не удалось разрешить адрес сервера (DNS).".to_string())?
        .collect();
    if addrs.is_empty() {
        return Err("Не удалось разрешить адрес сервера (DNS).".to_string());
    }
    for addr in &addrs {
        if is_disallowed_ip(addr.ip()) {
            return Err(
                "Адрес указывает на локальную или приватную сеть, запрос заблокирован."
                    .to_string(),
            );
        }
    }
    Ok((parsed, addrs))
}

fn build_pinned_client(host: &str, addrs: &[std::net::SocketAddr]) -> Result<Client, String> {
    let mut b = Client::builder()
        .connect_timeout(Duration::from_secs(CONNECT_TIMEOUT_SECS))
        .read_timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
        .tcp_keepalive(Duration::from_secs(TCP_KEEPALIVE_SECS))
        .pool_idle_timeout(Duration::from_secs(POOL_IDLE_TIMEOUT_SECS))
        .redirect(reqwest::redirect::Policy::none());
    if !addrs.is_empty() {
        b = b.resolve_to_addrs(host, addrs);
    }
    b.build()
        .map_err(|e| format!("Не удалось инициализировать встроенный HTTP-клиент: {e}"))
}

#[tauri::command]
pub async fn http_proxy_stream(
    req: HttpProxyRequest,
    app: AppHandle,
    state: tauri::State<'_, HttpProxyState>,
) -> Result<HttpProxyResponseMeta, String> {
    let req_id = req.id.trim().to_string();
    if req_id.is_empty() || req_id.len() > 80 {
        return Err("Некорректный идентификатор запроса.".to_string());
    }
    let (url, resolved_addrs) = {
        let candidate = req.url.clone();
        tauri::async_runtime::spawn_blocking(move || resolve_and_validate_target_url(&candidate))
            .await
            .map_err(|e| format!("Ошибка проверки URL: {e}"))??
    };
    let method = match req.method.trim().to_ascii_uppercase().as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "PATCH" => Method::PATCH,
        "DELETE" => Method::DELETE,
        _ => return Err("Разрешены только методы GET, POST, PATCH и DELETE.".to_string()),
    };

    let mut headers = HeaderMap::new();
    let is_yandex_host = url
        .host_str()
        .map(|h| h.eq_ignore_ascii_case(ALLOWED_YANDEX_HOST))
        .unwrap_or(false);
    if let Some(map) = req.headers {
        for (k, v) in map {
            let key_lc = k.trim().to_ascii_lowercase();
            if !ALLOWED_HEADERS.contains(&key_lc.as_str()) {
                continue;
            }
            if key_lc == "x-proxy-target" {
                let target_candidate = v.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    resolve_and_validate_target_url(&target_candidate)
                })
                .await
                .map_err(|e| format!("Ошибка проверки X-Proxy-Target: {e}"))??;
            }
            if let (Ok(name), Ok(val)) = (
                HeaderName::from_bytes(key_lc.as_bytes()),
                HeaderValue::from_str(v.trim()),
            ) {
                headers.insert(name, val);
            }
        }
    }
    if is_yandex_host {
        if !headers.contains_key("x-proxy-target") {
            return Err("Для релея Yandex Cloud требуется заголовок X-Proxy-Target.".to_string());
        }
        headers.insert(
            HeaderName::from_static("origin"),
            HeaderValue::from_static("https://tauri.localhost"),
        );
    }

    let is_local_loopback = url
        .host_str()
        .map(|h| url.scheme() == "http" && is_loopback_host(h))
        .unwrap_or(false);
    let max_body_limit = if is_local_loopback {
        MAX_LOCAL_REQUEST_BYTES
    } else {
        MAX_REQUEST_BYTES
    };
    let body_bytes = if let Some(b) = req.body {
        if b.len() > max_body_limit {
            return Err("Тело запроса превышает допустимый лимит.".to_string());
        }
        Some(b)
    } else {
        None
    };

    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    {
        let mut guard = state
            .aborts
            .lock()
            .map_err(|_| "Не удалось зарегистрировать запрос".to_string())?;
        guard.retain(|_, tx| !tx.is_closed());
        if guard.len() >= 64 {
            return Err("Слишком много одновременных запросов. Подожди завершения текущих.".to_string());
        }
        guard.insert(req_id.clone(), cancel_tx);
    }

    let client = if resolved_addrs.is_empty() {
        match get_or_build_client(&state) {
            Ok(c) => c,
            Err(e) => {
                if let Ok(mut g) = state.aborts.lock() {
                    g.remove(&req_id);
                }
                return Err(e);
            }
        }
    } else {
        let host_for_pin = url
            .host_str()
            .unwrap_or("")
            .trim()
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_ascii_lowercase();
        match build_pinned_client(&host_for_pin, &resolved_addrs) {
            Ok(c) => c,
            Err(e) => {
                if let Ok(mut g) = state.aborts.lock() {
                    g.remove(&req_id);
                }
                return Err(e);
            }
        }
    };

    let mut current_url = url.clone();
    let mut current_client = client;
    let mut response = {
        let mut builder = current_client.request(method.clone(), current_url.clone()).headers(headers.clone());
        if let Some(ref body) = body_bytes {
            builder = builder.body(body.clone());
        }
        tokio::select! {
            res = builder.send() => res.map_err(|e| {
                if let Ok(mut g) = state.aborts.lock() {
                    g.remove(&req_id);
                }
                if e.is_timeout() {
                    "Сервер модели не ответил вовремя (таймаут).".to_string()
                } else {
                    format!("Ошибка соединения с провайдером: {}", e.without_url())
                }
            })?,
            _ = &mut cancel_rx => {
                if let Ok(mut g) = state.aborts.lock() {
                    g.remove(&req_id);
                }
                return Err("Запрос отменён пользователем.".to_string());
            }
        }
    };

    // Follow up to 3 same-origin redirects manually with strict validation and DNS pinning
    for _ in 0..3 {
        if !response.status().is_redirection() {
            break;
        }
        let loc = match response.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) {
            Some(l) if !l.trim().is_empty() => l.trim().to_string(),
            _ => break,
        };
        let next_raw = match current_url.join(&loc) {
            Ok(u) => u.to_string(),
            Err(_) => {
                if let Ok(mut g) = state.aborts.lock() { g.remove(&req_id); }
                return Err("Некорректный адрес перенаправления.".to_string());
            }
        };
        let (next_url, next_addrs) = match tauri::async_runtime::spawn_blocking(move || resolve_and_validate_target_url(&next_raw)).await {
            Ok(Ok(pair)) => pair,
            Ok(Err(e)) => {
                if let Ok(mut g) = state.aborts.lock() { g.remove(&req_id); }
                return Err(e);
            }
            Err(e) => {
                if let Ok(mut g) = state.aborts.lock() { g.remove(&req_id); }
                return Err(format!("Ошибка проверки перенаправления: {e}"));
            }
        };
        if !is_same_origin(&current_url, &next_url) {
            if let Ok(mut g) = state.aborts.lock() { g.remove(&req_id); }
            return Err("Перенаправление на другой хост или протокол заблокировано политикой безопасности.".to_string());
        }
        let status = response.status();
        let next_method = if status == reqwest::StatusCode::SEE_OTHER { Method::GET } else { method.clone() };
        let next_host = next_url.host_str().unwrap_or("").trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
        current_client = if next_addrs.is_empty() {
            current_client
        } else {
            build_pinned_client(&next_host, &next_addrs).map_err(|e| {
                if let Ok(mut g) = state.aborts.lock() { g.remove(&req_id); }
                e
            })?
        };
        current_url = next_url;
        let mut builder = current_client.request(next_method.clone(), current_url.clone()).headers(headers.clone());
        if next_method != Method::GET {
            if let Some(ref body) = body_bytes {
                builder = builder.body(body.clone());
            }
        }
        response = tokio::select! {
            res = builder.send() => res.map_err(|e| {
                if let Ok(mut g) = state.aborts.lock() { g.remove(&req_id); }
                if e.is_timeout() { "Сервер модели не ответил вовремя (таймаут).".to_string() }
                else { format!("Ошибка соединения с провайдером: {}", e.without_url()) }
            })?,
            _ = &mut cancel_rx => {
                if let Ok(mut g) = state.aborts.lock() { g.remove(&req_id); }
                return Err("Запрос отменён пользователем.".to_string());
            }
        };
    }

    let status = response.status().as_u16();
    let status_text = response
        .status()
        .canonical_reason()
        .unwrap_or("")
        .to_string();
    let mut resp_headers = HashMap::new();
    for (k, v) in response.headers() {
        if let Ok(val) = v.to_str() {
            resp_headers.insert(k.as_str().to_ascii_lowercase(), val.to_string());
        }
    }

    let is_binary_response =
        is_binary_content_type(resp_headers.get("content-type").map(String::as_str));
    let aborts_ref = Arc::clone(&state.aborts);
    let stream_id = req_id.clone();
    tokio::spawn(async move {
        let mut stream = response.bytes_stream();
        let mut total_bytes: usize = 0;
        let mut pending: Vec<u8> = Vec::new();
        let mut error_msg: Option<String> = None;

        loop {
            tokio::select! {
                _ = &mut cancel_rx => {
                    error_msg = Some("Запрос отменён.".to_string());
                    break;
                }
                next = stream.next() => {
                    match next {
                        Some(Ok(chunk)) => {
                            total_bytes = total_bytes.saturating_add(chunk.len());
                            if total_bytes > MAX_RESPONSE_BYTES {
                                error_msg = Some("Ответ провайдера превысил лимит (8 МБ).".to_string());
                                break;
                            }
                            pending.extend_from_slice(&chunk);
                            if is_binary_response {
                                // Emit 3-byte aligned base64 slices so every chunk decodes independently
                                let emit_len = (pending.len() / 3) * 3;
                                if emit_len > 0 {
                                    let b64 = encode_base64(&pending[..emit_len]);
                                    pending.drain(..emit_len);
                                    let _ = app.emit(
                                        "http-proxy-chunk",
                                        HttpProxyChunkPayload {
                                            id: stream_id.clone(),
                                            data: b64,
                                            is_base64: true,
                                            done: false,
                                            error: None,
                                        },
                                    );
                                }
                            } else {
                                // Emit only complete UTF-8 prefix so multi-byte Cyrillic/emoji never split
                                let valid_len = match std::str::from_utf8(&pending) {
                                    Ok(_) => pending.len(),
                                    Err(e) => e.valid_up_to(),
                                };
                                if valid_len > 0 {
                                    let text = String::from_utf8_lossy(&pending[..valid_len]).into_owned();
                                    pending.drain(..valid_len);
                                    let _ = app.emit(
                                        "http-proxy-chunk",
                                        HttpProxyChunkPayload {
                                            id: stream_id.clone(),
                                            data: text,
                                            is_base64: false,
                                            done: false,
                                            error: None,
                                        },
                                    );
                                }
                            }
                        }
                        Some(Err(e)) => {
                            error_msg = Some(format!("Ошибка чтения потока: {}", e.without_url()));
                            break;
                        }
                        None => break,
                    }
                }
            }
        }

        let tail = if !pending.is_empty() {
            if is_binary_response {
                encode_base64(&pending)
            } else {
                String::from_utf8_lossy(&pending).into_owned()
            }
        } else {
            String::new()
        };

        if let Ok(mut g) = aborts_ref.lock() {
            g.remove(&stream_id);
        }

        let _ = app.emit(
            "http-proxy-chunk",
            HttpProxyChunkPayload {
                id: stream_id,
                data: tail,
                is_base64: is_binary_response,
                done: true,
                error: error_msg,
            },
        );
    });

    Ok(HttpProxyResponseMeta {
        id: req_id,
        status,
        status_text,
        headers: resp_headers,
    })
}

#[cfg(test)]
mod tests {
    use super::{encode_base64, is_binary_content_type, validate_target_url};

    #[test]
    fn allows_builtin_web_endpoints_and_yandex_relay() {
        assert!(validate_target_url("https://nethers-gemini.qualbyy.workers.dev/web/chat").is_ok());
        assert!(validate_target_url("https://nethers-gemini.qualbyy.workers.dev/web/status").is_ok());
        assert!(validate_target_url("https://nethers-gemini.qualbyy.workers.dev/web/chats/abc-123").is_ok());
        assert!(validate_target_url("https://nethers-gemini.qualbyy.workers.dev/web/projects").is_ok());
        assert!(validate_target_url("https://nethers-gemini.qualbyy.workers.dev/web/live-voice").is_ok());
        assert!(validate_target_url("https://nethers-gemini.qualbyy.workers.dev/web/avatar").is_ok());
        assert!(validate_target_url("https://nethers-gemini.qualbyy.workers.dev/web/bot?start=web").is_ok());
        assert!(validate_target_url("https://nethers-gemini.qualbyy.workers.dev/web/models").is_ok());
        assert!(validate_target_url("https://nethers-gemini.qualbyy.workers.dev/web/auth/start").is_ok());
        assert!(validate_target_url("https://nethers-gemini.qualbyy.workers.dev/web/auth/poll").is_ok());
        assert!(validate_target_url("https://nethers-gemini.qualbyy.workers.dev/web/auth/cancel").is_ok());
        assert!(validate_target_url("https://nethers-gemini.qualbyy.workers.dev/web/providers/abc-123").is_ok());
        assert!(validate_target_url("https://functions.yandexcloud.net/d4ejhdgq420dskr1gqff").is_ok());
    }

    #[test]
    fn detects_binary_content_types_and_encodes_base64() {
        assert!(is_binary_content_type(Some("image/jpeg")));
        assert!(is_binary_content_type(Some("image/webp; charset=binary")));
        assert!(is_binary_content_type(Some("application/pdf")));
        assert!(!is_binary_content_type(Some("application/json; charset=utf-8")));
        assert!(!is_binary_content_type(Some("text/event-stream")));
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(&[0xff, 0xd8, 0xff, 0xe0]), "/9j/4A==");
    }

    #[test]
    fn rejects_ssrf_and_unexpected_paths() {
        assert!(validate_target_url("https://nethers-gemini.qualbyy.workers.dev/web/admin").is_err());
        assert!(validate_target_url("https://evil.example.com/web/chat").is_err());
        assert!(validate_target_url("https://169.254.169.254/latest/meta-data/").is_err());
        assert!(validate_target_url("http://functions.yandexcloud.net/d4ejhdgq420dskr1gqff").is_err());
        assert!(validate_target_url("https://functions.yandexcloud.net/a/b").is_err());
    }

    #[test]
    fn blocks_private_and_https_loopback_ips_while_allowing_local_http() {
        assert!(validate_target_url("https://192.168.1.1/v1/models").is_err());
        assert!(validate_target_url("https://10.0.0.1/v1/models").is_err());
        assert!(validate_target_url("https://172.16.0.1/v1/models").is_err());
        assert!(validate_target_url("https://100.64.0.1/v1/models").is_err());
        assert!(validate_target_url("https://[fc00::1]/v1/models").is_err());
        assert!(validate_target_url("https://[fe80::1]/v1/models").is_err());
        assert!(validate_target_url("https://127.0.0.1/v1/models").is_err());
        assert!(validate_target_url("https://localhost/v1/models").is_err());
        assert!(validate_target_url("http://127.0.0.1:11434/v1/models").is_ok());
        assert!(validate_target_url("http://localhost:1234/v1/chat/completions").is_ok());
    }
}
