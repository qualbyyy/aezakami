use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredLocalServer {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub online: bool,
    pub models: Vec<String>,
    #[serde(default)]
    pub custom: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomLocalServerInput {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub base_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDiscoveryResult {
    pub servers: Vec<DiscoveredLocalServer>,
}

struct LocalServerCandidate {
    id: String,
    name: String,
    base_url: String,
    ollama_tags_url: Option<String>,
    custom: bool,
}

const DEFAULT_LOCAL_CANDIDATES: &[(&str, &str, &str, Option<&str>)] = &[
    (
        "ollama",
        "Ollama",
        "http://127.0.0.1:11434/v1",
        Some("http://127.0.0.1:11434/api/tags"),
    ),
    ("lmstudio", "LM Studio", "http://127.0.0.1:1234/v1", None),
    ("llamacpp", "llama.cpp", "http://127.0.0.1:8080/v1", None),
    (
        "localai",
        "vLLM / LocalAI",
        "http://127.0.0.1:8000/v1",
        None,
    ),
];

const MAX_PROBE_BODY_BYTES: usize = 512 * 1024;
const MAX_DISCOVERED_MODELS: usize = 200;
const MAX_CUSTOM_LOCAL_SERVERS: usize = 24;

pub fn normalize_custom_base_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let parsed = reqwest::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return None;
    }
    parsed.host_str()?;
    Some(parsed.as_str().trim_end_matches('/').to_string())
}

fn parse_openai_models_checked(body: &str) -> Option<Vec<String>> {
    let val = serde_json::from_str::<Value>(body).ok()?;
    let arr = val.get("data")?.as_array()?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in arr {
        let id = item
            .get("id")
            .or_else(|| item.get("name"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(id_str) = id {
            if seen.insert(id_str.to_string()) {
                out.push(id_str.to_string());
                if out.len() >= MAX_DISCOVERED_MODELS {
                    break;
                }
            }
        }
    }
    out.sort();
    Some(out)
}

#[cfg(test)]
pub fn parse_openai_models_json(body: &str) -> Vec<String> {
    parse_openai_models_checked(body).unwrap_or_default()
}

fn parse_ollama_tags_checked(body: &str) -> Option<Vec<String>> {
    let val = serde_json::from_str::<Value>(body).ok()?;
    let arr = val.get("models")?.as_array()?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in arr {
        let id = item
            .get("name")
            .or_else(|| item.get("model"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(id_str) = id {
            if seen.insert(id_str.to_string()) {
                out.push(id_str.to_string());
                if out.len() >= MAX_DISCOVERED_MODELS {
                    break;
                }
            }
        }
    }
    out.sort();
    Some(out)
}

#[cfg(test)]
pub fn parse_ollama_tags_json(body: &str) -> Vec<String> {
    parse_ollama_tags_checked(body).unwrap_or_default()
}

async fn read_body_capped(mut resp: reqwest::Response) -> Option<String> {
    let mut buf = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        if buf.len().saturating_add(chunk.len()) > MAX_PROBE_BODY_BYTES {
            return None;
        }
        buf.extend_from_slice(&chunk);
    }
    String::from_utf8(buf).ok()
}

async fn probe_candidate(client: &Client, c: LocalServerCandidate) -> DiscoveredLocalServer {
    let base_trimmed = c.base_url.trim_end_matches('/');
    let models_url = format!("{base_trimmed}/models");
    let mut online = false;
    let mut models = Vec::new();
    let mut resolved_base = base_trimmed.to_string();

    if let Ok(resp) = client.get(&models_url).send().await {
        if resp.status().is_success() {
            if let Some(text) = read_body_capped(resp).await {
                if let Some(parsed) = parse_openai_models_checked(&text) {
                    online = true;
                    models = parsed;
                }
            }
        }
    }

    if c.custom && !online && !base_trimmed.ends_with("/v1") {
        let v1_base = format!("{base_trimmed}/v1");
        let v1_models = format!("{v1_base}/models");
        if let Ok(resp) = client.get(&v1_models).send().await {
            if resp.status().is_success() {
                if let Some(text) = read_body_capped(resp).await {
                    if let Some(parsed) = parse_openai_models_checked(&text) {
                        online = true;
                        resolved_base = v1_base;
                        models = parsed;
                    }
                }
            }
        }
    }

    if models.is_empty() {
        let root = base_trimmed.strip_suffix("/v1").unwrap_or(base_trimmed);
        let tags_url = c.ollama_tags_url.clone().or_else(|| {
            if c.custom {
                Some(format!("{root}/api/tags"))
            } else {
                None
            }
        });
        if let Some(url) = tags_url {
            if let Ok(resp) = client.get(&url).send().await {
                if resp.status().is_success() {
                    if let Some(text) = read_body_capped(resp).await {
                        if let Some(parsed) = parse_ollama_tags_checked(&text) {
                            online = true;
                            models = parsed;
                            if c.custom && !resolved_base.ends_with("/v1") {
                                resolved_base = format!("{root}/v1");
                            }
                        }
                    }
                }
            }
        }
    }

    DiscoveredLocalServer {
        id: c.id,
        name: c.name,
        base_url: resolved_base,
        online,
        models,
        custom: c.custom,
    }
}

#[tauri::command]
pub async fn discover_local_llm_servers(
    custom_servers: Option<Vec<CustomLocalServerInput>>,
) -> Result<LocalDiscoveryResult, String> {
    let client = Client::builder()
        .connect_timeout(Duration::from_millis(750))
        .timeout(Duration::from_millis(1600))
        .no_proxy()
        .build()
        .map_err(|e| format!("Не удалось создать HTTP-клиент для поиска локальных серверов: {e}"))?;

    let mut candidates: Vec<LocalServerCandidate> = DEFAULT_LOCAL_CANDIDATES
        .iter()
        .map(|(id, name, base_url, tags)| LocalServerCandidate {
            id: (*id).to_string(),
            name: (*name).to_string(),
            base_url: (*base_url).to_string(),
            ollama_tags_url: tags.map(str::to_string),
            custom: false,
        })
        .collect();

    if let Some(extra) = custom_servers {
        let mut seen_urls: HashSet<String> = candidates
            .iter()
            .map(|c| c.base_url.to_ascii_lowercase())
            .collect();
        for (idx, item) in extra.into_iter().take(MAX_CUSTOM_LOCAL_SERVERS).enumerate() {
            let Some(base_url) = normalize_custom_base_url(&item.base_url) else {
                continue;
            };
            if !seen_urls.insert(base_url.to_ascii_lowercase()) {
                continue;
            }
            let id = if item.id.trim().is_empty() {
                format!("custom-{idx}")
            } else {
                item.id.trim().to_string()
            };
            let name = if item.name.trim().is_empty() {
                reqwest::Url::parse(&base_url)
                    .ok()
                    .and_then(|u| {
                        u.host_str().map(|h| match u.port() {
                            Some(p) => format!("{h}:{p}"),
                            None => h.to_string(),
                        })
                    })
                    .unwrap_or_else(|| "Custom server".to_string())
            } else {
                item.name.trim().to_string()
            };
            candidates.push(LocalServerCandidate {
                id,
                name,
                base_url,
                ollama_tags_url: None,
                custom: true,
            });
        }
    }

    let mut handles = Vec::with_capacity(candidates.len());
    for c in candidates {
        let cl = client.clone();
        handles.push(tokio::spawn(async move { probe_candidate(&cl, c).await }));
    }

    let mut servers = Vec::with_capacity(handles.len());
    for h in handles {
        if let Ok(srv) = h.await {
            servers.push(srv);
        }
    }

    Ok(LocalDiscoveryResult { servers })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_openai_models_and_deduplicates() {
        let raw = r#"{"object":"list","data":[{"id":"qwen2.5:7b"},{"id":"gemma3:4b"},{"id":"qwen2.5:7b"},{"name":"llama3.2"}]}"#;
        assert_eq!(
            parse_openai_models_json(raw),
            vec!["gemma3:4b", "llama3.2", "qwen2.5:7b"]
        );
    }

    #[test]
    fn parses_ollama_tags_response() {
        let raw = r#"{"models":[{"name":"gemma4:e2b"},{"model":"deepseek-r1:8b"},{"name":"gemma4:e2b"}]}"#;
        assert_eq!(
            parse_ollama_tags_json(raw),
            vec!["deepseek-r1:8b", "gemma4:e2b"]
        );
    }

    #[test]
    fn handles_invalid_json_safely() {
        assert!(parse_openai_models_json("not json").is_empty());
        assert!(parse_ollama_tags_json("{}").is_empty());
        assert!(parse_openai_models_checked("<html>200 OK</html>").is_none());
        assert!(parse_ollama_tags_checked(r#"{"status":"ok"}"#).is_none());
        assert_eq!(parse_openai_models_checked(r#"{"data":[]}"#), Some(vec![]));
    }

    #[test]
    fn normalizes_and_validates_custom_base_urls() {
        assert_eq!(
            normalize_custom_base_url("  http://192.168.1.50:11434/v1/  "),
            Some("http://192.168.1.50:11434/v1".to_string())
        );
        assert_eq!(
            normalize_custom_base_url("https://my-box.ts.net:8000"),
            Some("https://my-box.ts.net:8000".to_string())
        );
        assert_eq!(normalize_custom_base_url("ftp://localhost:8080"), None);
        assert_eq!(normalize_custom_base_url("http://user:pass@127.0.0.1:8080"), None);
        assert_eq!(normalize_custom_base_url("http://127.0.0.1:8080/v1?key=1"), None);
        assert_eq!(normalize_custom_base_url("http://127.0.0.1:8080/v1#frag"), None);
        assert_eq!(normalize_custom_base_url("http://127.0.0.1:99999/v1"), None);
        assert_eq!(normalize_custom_base_url("not a url"), None);
        assert_eq!(normalize_custom_base_url("http://"), None);
    }
}
