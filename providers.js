/* ============================================================
   providers.js — пресеты провайдеров, загрузка моделей,
   проверка связи и SSE-стриминг (OpenAI-compatible + Anthropic).
   ============================================================ */
(function () {
  "use strict";

  const DEFAULT_CFG = (typeof window !== "undefined" && window.QCHAT_DEFAULTS) || {};
  let knownWebIsPro = null;

  const PRESETS = [
    {
      id: "qualby_builtin",
      label: "Встроенная",
      type: "builtin",
      baseUrl: "",
      defaultModel: String(DEFAULT_CFG.defaultModel || "deepseek-v4.1-flash-free"),
      keyPlaceholder: "Ключ не нужен",
      requiresKey: false,
    },
    {
      id: "openrouter",
      label: "OpenRouter",
      type: "openai",
      baseUrl: "https://openrouter.ai/api/v1",
      defaultModel: "openai/gpt-4o-mini",
      keyPlaceholder: "sk-or-v1-...",
      requiresKey: true,
    },
    {
      id: "openai",
      label: "OpenAI",
      type: "openai",
      baseUrl: "https://api.openai.com/v1",
      defaultModel: "gpt-4o-mini",
      keyPlaceholder: "sk-...",
      requiresKey: true,
    },
    {
      id: "anthropic",
      label: "Anthropic (Claude)",
      type: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      defaultModel: "claude-sonnet-4-20250514",
      keyPlaceholder: "sk-ant-...",
      requiresKey: true,
      suggestedModels: [
        "claude-sonnet-4-20250514",
        "claude-opus-4-20250514",
        "claude-3-5-haiku-20241022",
      ],
    },
    {
      id: "gemini",
      label: "Google Gemini",
      type: "openai",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      defaultModel: "gemini-2.5-flash",
      keyPlaceholder: "AIza...",
      requiresKey: true,
      suggestedModels: [
        "gemini-2.5-flash",
        "gemini-2.5-pro",
        "gemini-2.0-flash",
      ],
    },
    {
      id: "groq",
      label: "Groq",
      type: "openai",
      baseUrl: "https://api.groq.com/openai/v1",
      defaultModel: "llama-3.3-70b-versatile",
      keyPlaceholder: "gsk_...",
      requiresKey: true,
    },
    {
      id: "deepseek",
      label: "DeepSeek",
      type: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      defaultModel: "deepseek-chat",
      keyPlaceholder: "sk-...",
      requiresKey: true,
      suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
    },
    {
      id: "ollama",
      label: "Локальный Ollama",
      type: "openai",
      baseUrl: "http://localhost:11434/v1",
      defaultModel: "llama3.2",
      keyPlaceholder: "Не нужен (можно оставить пустым)",
      requiresKey: false,
    },
    {
      id: "custom",
      label: "Свой OpenAI-compatible",
      type: "openai",
      baseUrl: "",
      defaultModel: "",
      keyPlaceholder: "sk-... или пусто для локального",
      requiresKey: false,
    },
  ];

  function getPreset(id) {
    return PRESETS.find((p) => p.id === id) || PRESETS[0];
  }

  function normalizeBaseUrl(url) {
    return String(url || "").trim().replace(/\/+$/, "");
  }

  function isLocalEndpoint(baseUrl) {
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(baseUrl);
  }

  function buildHeaders(settings, hasBody = true) {
    const preset = getPreset(settings.providerId);
    const headers = {};
    if (hasBody) {
      headers["Content-Type"] = "application/json";
    }
    const key = String(settings.apiKey || "").trim();

    if (preset.type === "anthropic") {
      if (key) headers["x-api-key"] = key;
      headers["anthropic-version"] = "2023-06-01";
      headers["anthropic-dangerous-direct-browser-access"] = "true";
    } else {
      if (key) headers["Authorization"] = `Bearer ${key}`;
    }
    return headers;
  }

  function wrapFetchError(err, baseUrl) {
    if (err?.name === "AbortError") return err;
    const msg = String(err?.message || "");
    const isNetworkErr =
      err instanceof TypeError || /networkerror|failed to fetch|load failed/i.test(msg);

    if (!isNetworkErr) return err;

    const webApi = normalizeBaseUrl(DEFAULT_CFG.webApiUrl || "");
    if (webApi && normalizeBaseUrl(baseUrl) === webApi) {
      return new Error(
        "Нет ответа от сервера модели. Возможно, модель временно перегружена, оборвалось соединение или мешает VPN/блокировщик — попробуй ещё раз или выбери другую модель."
      );
    }

    const hints = [];
    if (typeof window !== "undefined" && window.location?.protocol === "file:") {
      hints.push("страница открыта через file:// — запусти через локальный http-сервер");
    } else if (
      typeof window !== "undefined" &&
      window.location?.protocol === "https:" &&
      /^http:\/\//i.test(baseUrl)
    ) {
      hints.push("HTTPS-страница блокирует запросы на http:// (mixed content)");
    } else if (isLocalEndpoint(baseUrl)) {
      hints.push("локальный сервер недоступен или блокирует CORS");
    } else {
      hints.push("сервер модели временно недоступен, оборвалось соединение или мешает VPN/блокировщик");
    }

    return new Error(`Сетевая ошибка: ${hints.join("; ")}.`);
  }

  async function extractErrorMessage(res) {
    const text = (await res.text().catch(() => "")).trim();
    if (!text) return `Ошибка сервера (HTTP ${res.status}). Попробуй ещё раз.`;
    if (/^<!doctype|^<html/i.test(text)) {
      return res.status >= 500
        ? `Сервер модели временно недоступен (HTTP ${res.status}). Попробуй ещё раз или выбери другую модель.`
        : `Ошибка запроса (HTTP ${res.status}).`;
    }
    try {
      const parsed = JSON.parse(text);
      const data = Array.isArray(parsed) ? parsed[0] : parsed;
      const msg =
        data?.error?.message ||
        (typeof data?.error === "string" ? data.error : "") ||
        data?.message ||
        data?.detail ||
        "";
      if (msg) {
        return /\(HTTP \d+\)/.test(msg) ? msg : `${msg}`;
      }
    } catch {
      // не JSON
    }
    return `${text.slice(0, 220)} (HTTP ${res.status})`;
  }

  function resolveRequest(targetUrl, settings, hasBody = true, proxyOverride = null) {
    const proxyUrl = normalizeBaseUrl(proxyOverride !== null ? proxyOverride : settings.proxyUrl);
    const headers = buildHeaders(settings, hasBody);

    if (proxyUrl && !isLocalEndpoint(targetUrl)) {
      headers["X-Proxy-Target"] = targetUrl;
      return { url: proxyUrl, headers, errorTarget: proxyUrl, usedProxy: true };
    }
    return { url: targetUrl, headers, errorTarget: normalizeBaseUrl(settings.baseUrl), usedProxy: false };
  }

  async function fetchViaProxy(targetUrl, settings, init, hasBody = true) {
    const req = resolveRequest(targetUrl, settings, hasBody);
    const fallbackProxy = normalizeBaseUrl(DEFAULT_CFG.fallbackProxyUrl || "");
    const hasCustomProxy = Boolean(normalizeBaseUrl(settings.customProxyUrl || ""));
    const canFallback =
      req.usedProxy && !hasCustomProxy && fallbackProxy && fallbackProxy !== req.url;

    async function retryOnFallback() {
      const fbReq = resolveRequest(targetUrl, settings, hasBody, fallbackProxy);
      try {
        return await fetch(fbReq.url, { ...init, headers: fbReq.headers });
      } catch (fbErr) {
        throw wrapFetchError(fbErr, fbReq.errorTarget);
      }
    }

    let res;
    try {
      res = await fetch(req.url, { ...init, headers: req.headers });
    } catch (err) {
      if (err?.name === "AbortError") throw err;
      if (canFallback) return retryOnFallback();
      throw wrapFetchError(err, req.errorTarget);
    }

    if (canFallback && (res.status === 502 || res.status === 503 || res.status === 504)) {
      return retryOnFallback();
    }
    return res;
  }

  async function fetchModels(settings) {
    const baseUrl = normalizeBaseUrl(settings.baseUrl);
    if (!baseUrl) throw new Error("Укажи Base URL");
    const preset = getPreset(settings.providerId);
    const res = await fetchViaProxy(`${baseUrl}/models`, settings, { method: "GET" }, false);

    if (!res.ok) {
      throw new Error(await extractErrorMessage(res));
    }

    const data = await res.json();
    const list = Array.isArray(data?.data) ? data.data : [];
    const ids = list
      .map((item) => item.id || item.name)
      .filter(Boolean)
      .map((id) => String(id));

    if (ids.length === 0 && Array.isArray(preset.suggestedModels)) {
      return [...preset.suggestedModels];
    }

    return Array.from(new Set(ids)).sort((a, b) => a.localeCompare(b));
  }

  async function testConnection(settings) {
    const baseUrl = normalizeBaseUrl(settings.baseUrl);
    if (!baseUrl) throw new Error("Укажи Base URL");

    const preset = getPreset(settings.providerId);
    if (preset.requiresKey && !String(settings.apiKey || "").trim() && !isLocalEndpoint(baseUrl)) {
      throw new Error("Введи API-ключ");
    }

    const models = await fetchModels(settings);
    return {
      ok: true,
      count: models.length,
      models,
    };
  }

  function parseSseBuffer(buffer, onEvent) {
    const chunks = buffer.split(/\r?\n\r?\n/);
    const rest = chunks.pop() || "";

    for (const chunk of chunks) {
      const lines = chunk.split(/\r?\n/);
      let eventName = "";
      const dataLines = [];

      for (const line of lines) {
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trim());
        }
      }

      if (dataLines.length > 0) {
        onEvent(eventName, dataLines.join("\n"));
      }
    }

    return rest;
  }

  async function searchTavily({ query, apiKey, maxResults = 5, signal }) {
    const key = String(apiKey || "").trim();
    if (!key) throw new Error("Укажи Tavily API-ключ в Настройки → Поиск");

    let res;
    try {
      res = await fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: key,
          query: String(query || "").trim(),
          max_results: Math.min(8, Math.max(1, Number(maxResults) || 5)),
          include_answer: false,
        }),
        signal,
      });
    } catch (err) {
      throw wrapFetchError(err, "https://api.tavily.com/search");
    }

    if (!res.ok) {
      throw new Error(`Ошибка поиска Tavily: ${await extractErrorMessage(res)}`);
    }

    const data = await res.json();
    const results = Array.isArray(data?.results) ? data.results : [];
    return results
      .filter((r) => r?.url)
      .map((r) => ({
        title: String(r.title || r.url).trim(),
        url: String(r.url).trim(),
        snippet: String(r.content || "").trim().slice(0, 600),
      }));
  }

  function formatSearchContext(sources, searchQuery = "") {
    if (!sources?.length) return "";
    const today = new Date().toISOString().slice(0, 10);
    const lines = sources.map(
      (s, idx) => `[${idx + 1}] ${s.title}\nURL: ${s.url}\n${s.snippet}`
    );
    const queryNote = searchQuery ? ` Запрос: «${searchQuery}».` : "";
    return (
      `Результаты поиска в интернете (дата: ${today}).${queryNote} ` +
      `Опирайся на них для актуальных фактов. НЕ вставляй в текст ответа номера в квадратных скобках вроде [1], [2], [4] и не пиши голые ссылки — источники показываются пользователю отдельной капсулой под сообщением:\n\n` +
      lines.join("\n\n")
    );
  }

  function getWebApiUrl(settings) {
    return normalizeBaseUrl(settings?.webApiUrl || DEFAULT_CFG.webApiUrl || "");
  }

  function requireWebApiUrl(settings) {
    const webApiUrl = getWebApiUrl(settings);
    if (!webApiUrl) throw new Error("Не задан адрес сервера");
    return webApiUrl;
  }

  async function fetchWebJson(settings, path, init = {}, hasBody = false) {
    const webApiUrl = requireWebApiUrl(settings);
    let res;
    try {
      res = await fetch(`${webApiUrl}${path}`, {
        ...init,
        headers: buildWebHeaders(settings, hasBody),
      });
    } catch (err) {
      throw wrapFetchError(err, webApiUrl);
    }
    if (!res.ok) throw new Error(await extractErrorMessage(res));
    return res.json();
  }

  function getTelegramInitData() {
    try {
      return String(window?.Telegram?.WebApp?.initData || "").trim();
    } catch {
      return "";
    }
  }

  function isTelegramMiniApp() {
    return Boolean(getTelegramInitData());
  }

  function buildWebHeaders(settings, hasBody = false) {
    const headers = {};
    if (hasBody) headers["Content-Type"] = "application/json";
    const tmaInitData = getTelegramInitData();
    if (tmaInitData) {
      headers["Authorization"] = `tma ${tmaInitData}`;
    } else {
      const token = String(settings?.webAccessToken || "").trim();
      if (token) headers["Authorization"] = `Bearer ${token}`;
    }
    return headers;
  }

  async function fetchWebStatus(settings) {
    const webApiUrl = getWebApiUrl(settings);
    if (!webApiUrl) throw new Error("Не задан адрес сервера встроенной модели");

    let res;
    try {
      res = await fetch(`${webApiUrl}/status`, {
        method: "GET",
        headers: buildWebHeaders(settings, false),
      });
    } catch (err) {
      throw wrapFetchError(err, webApiUrl);
    }

    if (!res.ok) {
      throw new Error(await extractErrorMessage(res));
    }
    const data = await res.json();
    if (typeof data?.isPro === "boolean") knownWebIsPro = data.isPro;
    return data;
  }

  async function requestWebPro(settings) {
    const webApiUrl = requireWebApiUrl(settings);

    let res;
    try {
      res = await fetch(`${webApiUrl}/pro-request`, {
        method: "POST",
        headers: buildWebHeaders(settings, true),
        body: "{}",
      });
    } catch (err) {
      throw wrapFetchError(err, webApiUrl);
    }

    if (!res.ok) {
      throw new Error(await extractErrorMessage(res));
    }
    return res.json();
  }

  async function createWebStarsInvoice(settings) {
    return fetchWebJson(settings, "/stars-invoice", { method: "POST", body: "{}" }, true);
  }

  async function revokeWebToken(settings) {
    return fetchWebJson(settings, "/revoke", { method: "POST", body: "{}" }, true);
  }

  async function fetchWebChats(settings) {
    const data = await fetchWebJson(settings, "/chats", { method: "GET" }, false);
    return Array.isArray(data?.chats) ? data.chats : [];
  }

  async function saveWebChat(settings, chat) {
    const webApiUrl = getWebApiUrl(settings);
    if (!webApiUrl || !chat?.id) return null;
    const res = await fetch(`${webApiUrl}/chats`, {
      method: "POST",
      headers: buildWebHeaders(settings, true),
      body: JSON.stringify({
        id: chat.id,
        title: chat.title,
        pinned: Boolean(chat.pinned),
        messages: Array.isArray(chat.messages)
          ? chat.messages.filter((m) => !m.error).slice(-60).map((m) => ({
              id: m.id,
              role: m.role,
              content: m.content,
              sources: m.sources,
              searchQuery: m.searchQuery,
              model: m.model,
              createdAt: m.createdAt,
            }))
          : [],
        updatedAt: chat.updatedAt,
        createdAt: chat.createdAt,
      }),
    });
    if (!res.ok) throw new Error(await extractErrorMessage(res));
    return res.json();
  }

  async function deleteWebChat(settings, chatId) {
    const webApiUrl = getWebApiUrl(settings);
    if (!webApiUrl || !chatId) return null;
    const res = await fetch(`${webApiUrl}/chats/${encodeURIComponent(chatId)}`, {
      method: "DELETE",
      headers: buildWebHeaders(settings, false),
    });
    if (!res.ok) throw new Error(await extractErrorMessage(res));
    return res.json();
  }

  async function saveWebTavily(settings, apiKey) {
    const webApiUrl = getWebApiUrl(settings);
    if (!webApiUrl) throw new Error("Не задан адрес сервера");
    let res;
    try {
      res = await fetch(`${webApiUrl}/tavily`, {
        method: "POST",
        headers: buildWebHeaders(settings, true),
        body: JSON.stringify({ apiKey: String(apiKey || "").trim() }),
      });
    } catch (err) {
      throw wrapFetchError(err, webApiUrl);
    }
    if (!res.ok) throw new Error(await extractErrorMessage(res));
    return res.json();
  }

  async function searchWebTavily({ settings, query, maxResults = 5, signal }) {
    const webApiUrl = getWebApiUrl(settings);
    if (!webApiUrl) throw new Error("Не задан адрес сервера");
    let res;
    try {
      res = await fetch(`${webApiUrl}/search`, {
        method: "POST",
        headers: buildWebHeaders(settings, true),
        body: JSON.stringify({ query: String(query || "").trim(), maxResults }),
        signal,
      });
    } catch (err) {
      throw wrapFetchError(err, webApiUrl);
    }
    if (!res.ok) throw new Error(await extractErrorMessage(res));
    const data = await res.json();
    return Array.isArray(data?.results) ? data.results : [];
  }

  async function transcribeWebAudio({ settings, audioBase64, mimeType, signal }) {
    const webApiUrl = getWebApiUrl(settings);
    if (!webApiUrl) throw new Error("Не задан адрес сервера");
    let res;
    try {
      res = await fetch(`${webApiUrl}/transcribe`, {
        method: "POST",
        headers: buildWebHeaders(settings, true),
        body: JSON.stringify({ audioBase64, mimeType: mimeType || "audio/webm" }),
        signal,
      });
    } catch (err) {
      throw wrapFetchError(err, webApiUrl);
    }
    if (!res.ok) throw new Error(await extractErrorMessage(res));
    const data = await res.json();
    return String(data?.text || "").trim();
  }

  async function fetchWebSyncedModels(settings, providerId) {
    const webApiUrl = getWebApiUrl(settings);
    if (!webApiUrl) return [];
    const res = await fetch(`${webApiUrl}/models?providerId=${encodeURIComponent(providerId)}`, {
      method: "GET",
      headers: buildWebHeaders(settings, false),
    });
    if (!res.ok) throw new Error(await extractErrorMessage(res));
    const data = await res.json();
    return Array.isArray(data?.models) ? data.models : [];
  }

  async function createWebPersona(settings, name, systemPrompt) {
    return fetchWebJson(
      settings,
      "/personas",
      { method: "POST", body: JSON.stringify({ name, systemPrompt }) },
      true
    );
  }

  async function updateWebPersona(settings, id, name, systemPrompt) {
    const cleanId = String(id || "").replace(/^tg:/, "");
    return fetchWebJson(
      settings,
      `/personas/${encodeURIComponent(cleanId)}`,
      { method: "PATCH", body: JSON.stringify({ name, systemPrompt }) },
      true
    );
  }

  async function deleteWebPersona(settings, id) {
    const cleanId = String(id || "").replace(/^tg:/, "");
    return fetchWebJson(
      settings,
      `/personas/${encodeURIComponent(cleanId)}`,
      { method: "DELETE" },
      false
    );
  }

  async function resetWebPersonas(settings) {
    return fetchWebJson(settings, "/personas/reset", { method: "POST", body: "{}" }, true);
  }

  async function fetchWebProjects(settings) {
    return fetchWebJson(settings, "/projects", { method: "GET" }, false);
  }

  async function createWebProject(settings, name) {
    return fetchWebJson(
      settings,
      "/projects",
      { method: "POST", body: JSON.stringify({ name }) },
      true
    );
  }

  async function deleteWebProject(settings, projectId) {
    return fetchWebJson(
      settings,
      `/projects/${encodeURIComponent(projectId)}`,
      { method: "DELETE" },
      false
    );
  }

  async function fetchWebProjectSources(settings, projectId) {
    return fetchWebJson(
      settings,
      `/projects/${encodeURIComponent(projectId)}/sources`,
      { method: "GET" },
      false
    );
  }

  async function addWebProjectSource(settings, projectId, payload) {
    return fetchWebJson(
      settings,
      `/projects/${encodeURIComponent(projectId)}/sources`,
      { method: "POST", body: JSON.stringify(payload) },
      true
    );
  }

  async function deleteWebProjectSource(settings, projectId, sourceId) {
    return fetchWebJson(
      settings,
      `/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(sourceId)}`,
      { method: "DELETE" },
      false
    );
  }

  const EXPLICIT_SEARCH_CMD_RE =
    /(?:погугл|гугл(?:и|ни)|поищи|ищи\s+в|найди\s+(?:в\s+(?:интернете|сети|гугле)|информац|инфу|новост|курс|цен|отзыв|когда|где|кто|что|про\b|о\b|об\b)|посмотр(?:и|еть)\s+в\s+(?:интернете|сети|гугле)|проверь\s+(?:в\s+(?:интернете|сети|гугле)|инфу|информац)|в\s+интернете|в\s+сети|в\s+гугле|\b(?:search\s+(?:the\s+)?(?:web|online|net)|google\s+(?:it|that|this)|look\s+(?:it\s+)?up|find\s+(?:out|info))\b)/i;

  const NON_SEARCH_CHITCHAT_RE =
    /^(?:привет|здравствуй(?:те)?|хай|ку|даров|добрый\s+(?:день|вечер)|доброе\s+утро|как\s+дела|что\s+делаешь|спасибо|благодарю|пока|до\s+свидания|ок(?:ей)?|хорошо|ладно|понял(?:а)?|ясно|ага|угу|да|нет|класс|супер|отлично|круто|молодец|hi|hello|hey|how\s+are\s+you|thanks|thank\s+you|bye|ok(?:ay)?|got\s+it|nice|cool|great|yes|no)(?:[,\s]+(?:как\s+дела|как\s+ты|как\s+жизнь|how\s+are\s+you))?[!.?,\s]*$/i;

  const NON_SEARCH_TRANSFORM_RE =
    /^(?:переведи|translate|перепиши|rewrite|исправь\s+(?:ошибки|грамматику|текст|орфографию|пунктуацию)|сократи|сделай\s+короче|короче|подробнее|продолж(?:и|ай)|объясни\s+проще|ещё\s+раз|повтори|оформи\s+текст|напиши\s+(?:код|функцию|скрипт|класс|тест|сочинение|письмо|пост|реферат|стих|рассказ)|сгенерируй\s+(?:код|функцию|скрипт|текст|письмо|пост)|рефактор)/i;

  const SEARCH_STOP_WORDS = new Set([
    "в", "во", "на", "о", "об", "обо", "про", "от", "до", "из", "за", "к", "ко",
    "по", "с", "со", "у", "для", "при", "над", "под", "без", "и", "а", "но", "или",
    "да", "ли", "же", "бы", "то", "не", "ни", "ну", "вот", "это", "то", "та", "те",
    "этот", "эту", "этого", "этой", "этих", "он", "она", "они", "оно", "его", "её",
    "ее", "их", "него", "неё", "нее", "них", "нём", "нем", "ней", "мне", "меня",
    "нам", "тебе", "тебя", "сам", "сама", "сами", "себя", "уже", "ещё", "еще",
    "просто", "пожалуйста", "плз", "pls", "please", "сейчас", "теперь", "тогда",
    "тут", "там", "здесь", "опять", "снова", "заново", "поищи", "ищи", "найди",
    "погугли", "гугли", "погуглить", "найти", "поискать", "проверь", "проверить",
    "посмотри", "посмотреть", "можешь", "можно", "сможешь", "нужно", "надо",
    "давай", "попробуй", "сделай", "интернет", "интернете", "интернета", "сеть",
    "сети", "гугл", "гугле", "онлайн", "информация", "информацию", "информации",
    "инфу", "инфа", "инфы", "данные", "данных", "ответ", "ответы", "результат",
    "результаты", "search", "web", "online", "google", "it", "this", "that", "him",
    "her", "them", "info", "information", "find", "look", "up", "for", "about", "the",
    "a", "an", "in", "on", "of", "me", "can", "you", "again",
    "кто", "что", "как", "где", "когда", "почему", "зачем", "какой", "какая", "какое",
    "какие", "такой", "такая", "такое", "такие", "этом", "этим", "расскажи", "подробнее",
    "who", "what", "where", "when", "why", "how",
  ]);

  const FOLLOWUP_PRONOUN_RE =
    /^(?:а\s+)?(?:его|её|ее|их|про\s+него|про\s+неё|про\s+нее|про\s+них|про\s+это|о\s+нём|о\s+нем|о\s+ней|о\s+них|об\s+этом|сколько\s+он|сколько\s+она|сколько\s+они|когда\s+он|когда\s+она|где\s+он|где\s+она)/i;

  function normalizeSearchText(text) {
    return String(text || "")
      .replace(/https?:\/\/\S+/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function stripSearchWrappers(text) {
    let q = normalizeSearchText(text);
    if (!q) return "";
    // Убираем вводные просьбы поискать/погуглить (могут идти цепочкой: "ну можешь пожалуйста поищи в интернете про ...")
    let prev = "";
    while (q !== prev) {
      prev = q;
      q = q
        .replace(/^(?:ну|эй|слушай|а|и|но|тогда|теперь|ладно|хорошо|ок|окей|давай|можешь|сможешь|пожалуйста|плз|please)[,\s]+/i, "")
        .replace(/^(?:погугл(?:и|ить)?|гугли|поищ(?:и|ать)|ищи|найди|найти|поискать|проверь|проверить|посмотр(?:и|еть)|search(?:\s+the\s+web|\s+online)?|google|look\s+up|find(?:\s+out)?)[,\s]+/i, "")
        .replace(/^(?:мне|нам|сам|сама|плиз|пожалуйста)[,\s]+/i, "")
        .replace(/^(?:в\s+(?:интернете|сети|гугле|вебе)|онлайн|on\s+the\s+web|online|on\s+google)[,\s]+/i, "")
        .replace(/^(?:информацию|информации|информация|инфу|инфы|данные|подробности|ответ|сведения|info(?:rmation)?)[,\s]+/i, "")
        .replace(/^(?:про|об|обо|о|насчёт|насчет|на\s+тему|for|about)[,\s]+/i, "");
    }
    q = q
      .replace(/\s+(?:в\s+(?:интернете|сети|гугле|вебе)|онлайн|пожалуйста|плз|please|on\s+the\s+web|online|in\s+google)[.!?,\s]*$/i, "")
      .replace(/^[\s,.:;!?–—-]+|[\s,.:;!?–—-]+$/g, "")
      .trim();
    return q;
  }

  function hasMeaningfulSearchTokens(text) {
    const words = String(text || "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]+/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !SEARCH_STOP_WORDS.has(w));
    return words.length > 0;
  }

  function buildWebSearchQuery(messagesOrText) {
    const userTexts = Array.isArray(messagesOrText)
      ? messagesOrText
          .filter((m) => m?.role === "user" && typeof m.content === "string" && m.content.trim())
          .map((m) => m.content.trim())
      : [String(messagesOrText || "").trim()].filter(Boolean);

    if (userTexts.length === 0) return "";

    const lastRaw = userTexts[userTexts.length - 1];
    const lastClean = stripSearchWrappers(lastRaw);
    const hasTopicInLast = hasMeaningfulSearchTokens(lastClean);

    // Если последнее сообщение — команда вроде "поищи в интернете" / "найди инфу про него" — берём тему из предыдущих сообщений пользователя
    if (!hasTopicInLast) {
      for (let i = userTexts.length - 2; i >= 0; i--) {
        const prevClean = stripSearchWrappers(userTexts[i]);
        if (hasMeaningfulSearchTokens(prevClean)) {
          return prevClean.slice(0, 260);
        }
      }
      return lastClean.slice(0, 260);
    }

    // Если уточнение с местоимением ("сколько он стоит", "его рост") — подмешиваем предыдущую тему
    if (FOLLOWUP_PRONOUN_RE.test(lastClean) && userTexts.length >= 2) {
      for (let i = userTexts.length - 2; i >= 0; i--) {
        const prevClean = stripSearchWrappers(userTexts[i]);
        if (hasMeaningfulSearchTokens(prevClean)) {
          return `${prevClean.slice(0, 120)} ${lastClean}`.slice(0, 260);
        }
      }
    }

    return lastClean.slice(0, 260);
  }

  function shouldRunWebSearch(text, messages) {
    const clean = String(text || "").trim();
    if (!clean) return false;
    // Явная просьба поискать — всегда ищем
    if (EXPLICIT_SEARCH_CMD_RE.test(clean)) {
      return Boolean(buildWebSearchQuery(messages || clean));
    }
    // Короткие приветствия/подтверждения и чистые трансформации текста/кода пропускаем
    if (clean.length <= 40 && NON_SEARCH_CHITCHAT_RE.test(clean)) return false;
    if (NON_SEARCH_TRANSFORM_RE.test(clean) && !/https?:\/\//i.test(clean)) return false;
    // Во всём остальном при включённом тумблере «Поиск» — ищем!
    return hasMeaningfulSearchTokens(stripSearchWrappers(clean));
  }

  async function sendChat({ settings, messages, signal, onDelta, onReasoning, webSearch = false }) {
    const preset = getPreset(settings.providerId);
    const stream = Boolean(settings.stream);
    const baseSystemPrompt = String(settings.systemPrompt || "").trim();
    const temperature = Number.isFinite(Number(settings.temperature))
      ? Number(settings.temperature)
      : undefined;
    const maxTokens = Number(settings.maxTokens) > 0 ? Math.floor(Number(settings.maxTokens)) : undefined;

    let sources = [];
    let searchQueryUsed = "";
    let systemPrompt = baseSystemPrompt;
    let useOpenRouterWebTool = false;

    if (webSearch) {
      const tavilyKey = String(settings.tavilyKey || "").trim();
      const lastUser = [...messages].reverse().find((m) => m.role === "user");
      const needsSearch = shouldRunWebSearch(lastUser?.content, messages);
      if (needsSearch) {
        searchQueryUsed = buildWebSearchQuery(messages);
        if (searchQueryUsed) {
          if (tavilyKey) {
            sources = await searchTavily({
              query: searchQueryUsed,
              apiKey: tavilyKey,
              maxResults: settings.searchMaxResults || 5,
              signal,
            });
            const ctx = formatSearchContext(sources, searchQueryUsed);
            systemPrompt = [baseSystemPrompt, ctx].filter(Boolean).join("\n\n");
          } else if (settings.tavilySynced && (settings.webAccessToken || isTelegramMiniApp())) {
            sources = await searchWebTavily({
              settings,
              query: searchQueryUsed,
              maxResults: settings.searchMaxResults || 5,
              signal,
            });
            const ctx = formatSearchContext(sources, searchQueryUsed);
            systemPrompt = [baseSystemPrompt, ctx].filter(Boolean).join("\n\n");
          } else if (settings.providerId === "openrouter") {
            useOpenRouterWebTool = true;
          } else {
            throw new Error(
              "Для поиска в интернете добавь ключ Tavily в «Настройки → Поиск» (либо используй OpenRouter)."
            );
          }
        }
      }
    }

    const isSyncedTgProvider = String(settings.providerId || "").startsWith("tg:");
    if (preset.type === "builtin" || isSyncedTgProvider) {
      const result = await sendBuiltinChat({
        settings,
        systemPrompt,
        messages,
        temperature,
        maxTokens,
        stream,
        signal,
        onDelta,
        syncedProviderId: isSyncedTgProvider ? String(settings.providerId).slice(3) : undefined,
        syncedModel: isSyncedTgProvider ? String(settings.model || "").trim() : undefined,
      });
      return { text: result.text, sources, searchQuery: searchQueryUsed, quotaUpdate: result.quotaUpdate };
    }

    const baseUrl = normalizeBaseUrl(settings.baseUrl);
    if (!baseUrl) throw new Error("Укажи Base URL в настройках");
    const model = String(settings.model || "").trim();
    if (!model) throw new Error("Укажи модель в настройках");

    if (preset.requiresKey && !String(settings.apiKey || "").trim() && !isLocalEndpoint(baseUrl)) {
      throw new Error("Не указан API-ключ");
    }

    if (preset.type === "anthropic") {
      const text = await sendAnthropic({
        baseUrl,
        settings,
        model,
        systemPrompt,
        messages,
        temperature,
        maxTokens,
        stream,
        signal,
        onDelta,
        onReasoning,
      });
      return { text, sources, searchQuery: searchQueryUsed };
    }

    const text = await sendOpenAI({
      baseUrl,
      settings,
      model,
      systemPrompt,
      messages,
      temperature,
      maxTokens,
      stream,
      signal,
      onDelta,
      sources,
      useOpenRouterWebTool,
    });
    return { text, sources, searchQuery: searchQueryUsed };
  }

  function buildOpenAIMessageContent(m, { includeTextFiles = true, stripFileBlocks = false } = {}) {
    const attachments = Array.isArray(m.attachments) ? m.attachments : [];
    const textFiles = includeTextFiles
      ? attachments.filter((a) => a.kind === "text" && a.text)
      : [];
    const images = attachments.filter((a) => a.kind === "image" && a.dataUrl);

    let fullText = String(m.content || "");
    if (stripFileBlocks) {
      fullText = fullText.replace(/<file name="[^"]*">[\s\S]*?<\/file>/g, "").trim();
    }
    if (textFiles.length > 0) {
      const blocks = textFiles.map((f) => `<file name="${f.name}">\n${f.text}\n</file>`);
      fullText = [blocks.join("\n\n"), fullText].filter(Boolean).join("\n\n");
    }

    if (images.length === 0) return fullText;

    const parts = [];
    if (fullText) parts.push({ type: "text", text: fullText });
    for (const img of images) {
      parts.push({ type: "image_url", image_url: { url: img.dataUrl } });
    }
    return parts;
  }

  function buildAnthropicMessageContent(m) {
    const attachments = Array.isArray(m.attachments) ? m.attachments : [];
    const textFiles = attachments.filter((a) => a.kind === "text" && a.text);
    const images = attachments.filter((a) => a.kind === "image" && a.dataUrl);

    let fullText = String(m.content || "");
    if (textFiles.length > 0) {
      const blocks = textFiles.map((f) => `<file name="${f.name}">\n${f.text}\n</file>`);
      fullText = [blocks.join("\n\n"), fullText].filter(Boolean).join("\n\n");
    }

    if (images.length === 0) return fullText;

    const blocks = [];
    for (const img of images) {
      const match = String(img.dataUrl).match(/^data:([^;]+);base64,(.+)$/);
      if (!match) continue;
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: match[1],
          data: match[2],
        },
      });
    }
    if (fullText) blocks.push({ type: "text", text: fullText });
    return blocks;
  }

  async function sendBuiltinChat({
    settings,
    systemPrompt,
    messages,
    temperature,
    maxTokens,
    stream,
    signal,
    onDelta,
    syncedProviderId,
    syncedModel,
  }) {
    const webApiUrl = getWebApiUrl(settings);
    if (!webApiUrl) throw new Error("Встроенная модель не настроена");

    const apiMessages = [];
    if (systemPrompt) {
      apiMessages.push({ role: "system", content: systemPrompt });
    }
    let hasTextFiles = false;
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    if (lastUser && Array.isArray(lastUser.attachments)) {
      hasTextFiles = lastUser.attachments.some((a) => a.kind === "text" && a.text);
    }
    const isPro = settings.isPro === true || knownWebIsPro === true;

    for (const m of messages) {
      if (m.role === "user" || m.role === "assistant") {
        const stripHistoricalFiles = !isPro && m.role === "user" && m !== lastUser;
        apiMessages.push({
          role: m.role,
          content: buildOpenAIMessageContent(m, {
            includeTextFiles: !stripHistoricalFiles,
            stripFileBlocks: stripHistoricalFiles,
          }),
        });
      }
    }

    const body = {
      messages: apiMessages,
      stream,
      hasTextFiles,
    };
    if (syncedProviderId) body.providerId = syncedProviderId;
    if (syncedModel) body.model = syncedModel;
    if (settings.activeProjectId) body.projectId = settings.activeProjectId;
    if (temperature !== undefined) body.temperature = temperature;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    const effort = String(settings.reasoningEffort || "auto");
    if (effort === "off") body.reasoning_effort = "none";
    else if (effort === "low" || effort === "medium" || effort === "high") body.reasoning_effort = effort;

    let res;
    try {
      res = await fetch(`${webApiUrl}/chat`, {
        method: "POST",
        headers: buildWebHeaders(settings, true),
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      throw wrapFetchError(err, webApiUrl);
    }

    if (!res.ok) {
      throw new Error(await extractErrorMessage(res));
    }

    const quotaUpdate = readQuotaHeaders(res.headers);
    if (quotaUpdate && typeof quotaUpdate.isPro === "boolean") {
      knownWebIsPro = quotaUpdate.isPro;
    }

    if (!stream || !res.body) {
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content || "";
      if (text) onDelta(text);
      return { text, quotaUpdate };
    }

    const text = await readOpenAISseStream(res.body, onDelta);
    return { text, quotaUpdate };
  }

  function readQuotaHeaders(headers) {
    const parseNum = (raw) => (raw == null || raw === "" ? undefined : Number(raw));
    const tier = headers.get("X-QChat-Tier");
    const isPremium = headers.get("X-QChat-Premium") === "1";
    const unlimited = headers.get("X-QChat-Unlimited") === "1";
    if (isPremium || unlimited) {
      return {
        tier: "premium",
        isPro: true,
        isPremium: true,
        unlimited: true,
      };
    }
    const dayUsed = parseNum(headers.get("X-QChat-Day-Used"));
    const dayLimit = parseNum(headers.get("X-QChat-Day-Limit"));
    const rpmLimit = parseNum(headers.get("X-QChat-Rpm-Limit"));
    const imgUsed = parseNum(headers.get("X-QChat-Img-Used"));
    const imgLimit = parseNum(headers.get("X-QChat-Img-Limit"));
    if (!tier || !Number.isFinite(dayUsed) || !Number.isFinite(dayLimit)) return null;
    return {
      tier,
      isPro: tier === "plus",
      dayUsed,
      dailyLimit: dayLimit,
      rpmLimit: Number.isFinite(rpmLimit) ? rpmLimit : undefined,
      imageDayUsed: Number.isFinite(imgUsed) ? imgUsed : undefined,
      imageDailyLimit: Number.isFinite(imgLimit) ? imgLimit : undefined,
    };
  }

  function collectUrlCitations(container, sources) {
    if (!Array.isArray(sources)) return;
    const annotations = Array.isArray(container?.annotations) ? container.annotations : [];
    for (const ann of annotations) {
      if (ann?.type && ann.type !== "url_citation" && !ann?.url_citation) continue;
      const citation = ann?.url_citation || ann;
      const url = String(citation?.url || "").trim();
      if (!url || sources.some((s) => s && s.url === url)) continue;
      sources.push({
        title: String(citation?.title || url).trim(),
        url,
        snippet: String(citation?.content || citation?.snippet || "").trim().slice(0, 600),
      });
    }
  }

  async function readOpenAISseStream(bodyStream, onDelta, { sources } = {}) {
    const reader = bodyStream.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let fullText = "";
    let reasoningOpen = false;

    const handleEvent = (_, dataStr) => {
      if (dataStr === "[DONE]") return;
      let json;
      try {
        json = JSON.parse(dataStr);
      } catch {
        return;
      }
      if (json?.error?.message || typeof json?.error === "string") {
        const errText = json.error.message || json.error;
        throw new Error(String(errText));
      }
      collectUrlCitations(json?.choices?.[0]?.delta, sources);
      collectUrlCitations(json?.choices?.[0]?.message, sources);
      collectUrlCitations(json?.choices?.[0], sources);

      const delta = json?.choices?.[0]?.delta;
      if (!delta) return;

      // Поддержка reasoning_content (DeepSeek R1 / OpenRouter)
      const reasoning = delta.reasoning_content || delta.reasoning;
      if (reasoning) {
        if (!reasoningOpen) {
          fullText += "<think>";
          reasoningOpen = true;
        }
        fullText += reasoning;
        onDelta(fullText);
      }

      if (delta.content) {
        if (reasoningOpen) {
          fullText += "</think>\n\n";
          reasoningOpen = false;
        }
        fullText += delta.content;
        onDelta(fullText);
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        buffer = parseSseBuffer(buffer, handleEvent);
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        parseSseBuffer(`${buffer}\n\n`, handleEvent);
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // поток уже закрыт
      }
      try {
        reader.releaseLock();
      } catch {
        // lock уже снят
      }
    }

    if (reasoningOpen) {
      fullText += "</think>";
      onDelta(fullText);
    }

    return fullText;
  }

  async function sendOpenAI({
    baseUrl,
    settings,
    model,
    systemPrompt,
    messages,
    temperature,
    maxTokens,
    stream,
    signal,
    onDelta,
    sources,
    useOpenRouterWebTool = false,
  }) {
    const apiMessages = [];
    if (systemPrompt) {
      apiMessages.push({ role: "system", content: systemPrompt });
    }
    for (const m of messages) {
      if (m.role === "user" || m.role === "assistant") {
        apiMessages.push({ role: m.role, content: buildOpenAIMessageContent(m) });
      }
    }

    const body = {
      model,
      messages: apiMessages,
      stream,
    };
    if (temperature !== undefined) body.temperature = temperature;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    const effort = String(settings.reasoningEffort || "auto");
    if (effort === "low" || effort === "medium" || effort === "high") {
      body.reasoning_effort = effort;
    } else if (effort === "off") {
      body.reasoning_effort = "none";
    }
    if (useOpenRouterWebTool) {
      body.tools = [{ type: "openrouter:web_search" }];
    }

    let res = await fetchViaProxy(
      `${baseUrl}/chat/completions`,
      settings,
      { method: "POST", body: JSON.stringify(body), signal },
      true
    );

    if (!res.ok && res.status === 400 && body.reasoning_effort) {
      const retryBody = { ...body };
      delete retryBody.reasoning_effort;
      res = await fetchViaProxy(
        `${baseUrl}/chat/completions`,
        settings,
        { method: "POST", body: JSON.stringify(retryBody), signal },
        true
      );
    }

    if (!res.ok) {
      throw new Error(await extractErrorMessage(res));
    }

    if (!stream || !res.body) {
      const data = await res.json();
      collectUrlCitations(data?.choices?.[0]?.message, sources);
      collectUrlCitations(data?.choices?.[0], sources);
      const text = data?.choices?.[0]?.message?.content || "";
      if (text) onDelta(text);
      return text;
    }

    return readOpenAISseStream(res.body, onDelta, { sources });
  }

  async function sendAnthropic({
    baseUrl,
    settings,
    model,
    systemPrompt,
    messages,
    temperature,
    maxTokens,
    stream,
    signal,
    onDelta,
    onReasoning,
  }) {
    const apiMessages = [];
    for (const m of messages) {
      if (m.role !== "user" && m.role !== "assistant") continue;
      const entry = { role: m.role, content: buildAnthropicMessageContent(m) };
      const prev = apiMessages[apiMessages.length - 1];
      if (prev && prev.role === entry.role) {
        const prevBlocks =
          typeof prev.content === "string"
            ? [{ type: "text", text: prev.content }]
            : prev.content;
        const nextBlocks =
          typeof entry.content === "string"
            ? [{ type: "text", text: entry.content }]
            : entry.content;
        prev.content = [...prevBlocks, ...nextBlocks];
      } else {
        apiMessages.push(entry);
      }
    }

    const body = {
      model,
      messages: apiMessages,
      max_tokens: maxTokens || 2048,
      stream,
    };
    if (systemPrompt) body.system = systemPrompt;
    if (temperature !== undefined) body.temperature = Math.min(1, Math.max(0, temperature));

    const res = await fetchViaProxy(
      `${baseUrl}/messages`,
      settings,
      { method: "POST", body: JSON.stringify(body), signal },
      true
    );

    if (!res.ok) {
      throw new Error(await extractErrorMessage(res));
    }

    if (!stream || !res.body) {
      const data = await res.json();
      const text = (data?.content || [])
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");
      if (text) onDelta(text);
      return text;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let fullText = "";

    const handleEvent = (eventName, dataStr) => {
      let json;
      try {
        json = JSON.parse(dataStr);
      } catch {
        return;
      }
      if (eventName === "error" || json?.type === "error") {
        const errText =
          json?.error?.message ||
          (typeof json?.error === "string" ? json.error : "") ||
          json?.message ||
          "Ошибка потока Anthropic";
        throw new Error(String(errText));
      }
      if (eventName !== "content_block_delta") return;
      const delta = json?.delta;
      if (delta?.type === "text_delta") {
        fullText += delta.text || "";
        onDelta(fullText);
      } else if (delta?.type === "thinking_delta" && typeof onReasoning === "function") {
        onReasoning(delta.thinking || "");
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        buffer = parseSseBuffer(buffer, handleEvent);
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        parseSseBuffer(`${buffer}\n\n`, handleEvent);
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // поток уже закрыт
      }
      try {
        reader.releaseLock();
      } catch {
        // lock уже снят
      }
    }

    return fullText;
  }

  window.QChatProviders = {
    PRESETS,
    getPreset,
    normalizeBaseUrl,
    isLocalEndpoint,
    isTelegramMiniApp,
    fetchModels,
    testConnection,
    fetchWebStatus,
    requestWebPro,
    createWebStarsInvoice,
    revokeWebToken,
    fetchWebChats,
    saveWebChat,
    deleteWebChat,
    saveWebTavily,
    searchWebTavily,
    transcribeWebAudio,
    fetchWebSyncedModels,
    createWebPersona,
    updateWebPersona,
    deleteWebPersona,
    resetWebPersonas,
    fetchWebProjects,
    createWebProject,
    deleteWebProject,
    fetchWebProjectSources,
    addWebProjectSource,
    deleteWebProjectSource,
    searchTavily,
    shouldRunWebSearch,
    buildWebSearchQuery,
    sendChat,
  };
})();
