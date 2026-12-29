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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDiscoveryResult {
    pub servers: Vec<DiscoveredLocalServer>,
}

struct LocalServerCandidate {
    id: &'static str,
    name: &'static str,
    base_url: &'static str,
    ollama_tags_url: Option<&'static str>,
}

const DEFAULT_LOCAL_CANDIDATES: &[LocalServerCandidate] = &[
    LocalServerCandidate {
        id: "ollama",
        name: "Ollama",
        base_url: "http://127.0.0.1:11434/v1",
        ollama_tags_url: Some("http://127.0.0.1:11434/api/tags"),
    },
    LocalServerCandidate {
        id: "lmstudio",
        name: "LM Studio",
        base_url: "http://127.0.0.1:1234/v1",
        ollama_tags_url: None,
    },
    LocalServerCandidate {
        id: "llamacpp",
        name: "llama.cpp",
        base_url: "http://127.0.0.1:8080/v1",
        ollama_tags_url: None,
    },
    LocalServerCandidate {
        id: "localai",
        name: "vLLM / LocalAI",
        base_url: "http://127.0.0.1:8000/v1",
        ollama_tags_url: None,
    },
];

pub fn parse_openai_models_json(body: &str) -> Vec<String> {
    let Ok(val) = serde_json::from_str::<Value>(body) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    if let Some(arr) = val.get("data").and_then(|d| d.as_array()) {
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
                }
            }
        }
    }
    out.sort();
    out
}

pub fn parse_ollama_tags_json(body: &str) -> Vec<String> {
    let Ok(val) = serde_json::from_str::<Value>(body) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    if let Some(arr) = val.get("models").and_then(|m| m.as_array()) {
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
                }
            }
        }
    }
    out.sort();
    out
}

async fn probe_candidate(client: &Client, c: &LocalServerCandidate) -> DiscoveredLocalServer {
    let models_url = format!("{}/models", c.base_url);
    let mut online = false;
    let mut models = Vec::new();

    if let Ok(resp) = client.get(&models_url).send().await {
        if resp.status().is_success() {
            online = true;
            if let Ok(text) = resp.text().await {
                models = parse_openai_models_json(&text);
            }
        }
    }

    if models.is_empty() {
        if let Some(tags_url) = c.ollama_tags_url {
            if let Ok(resp) = client.get(tags_url).send().await {
                if resp.status().is_success() {
                    online = true;
                    if let Ok(text) = resp.text().await {
                        models = parse_ollama_tags_json(&text);
                    }
                }
            }
        }
    }

    DiscoveredLocalServer {
        id: c.id.to_string(),
        name: c.name.to_string(),
        base_url: c.base_url.to_string(),
        online,
        models,
    }
}

#[tauri::command]
pub async fn discover_local_llm_servers() -> Result<LocalDiscoveryResult, String> {
    let client = Client::builder()
        .connect_timeout(Duration::from_millis(750))
        .timeout(Duration::from_millis(1600))
        .no_proxy()
        .build()
        .map_err(|e| format!("Не удалось создать HTTP-клиент для поиска локальных серверов: {e}"))?;

    let mut handles = Vec::with_capacity(DEFAULT_LOCAL_CANDIDATES.len());
    for c in DEFAULT_LOCAL_CANDIDATES {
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
    }
}
