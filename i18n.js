(function () {
  "use strict";

  const STORAGE_KEY = "aez_ui_lang_v1";
  const SUPPORTED_LANGS = ["ru", "en", "zh", "es", "de"];
  const LOCALE_LABELS = {
    auto: "Авто (по системе)",
    ru: "Русский",
    en: "English",
    zh: "中文 (简体)",
    es: "Español",
    de: "Deutsch",
  };
  const BCP47_MAP = {
    ru: "ru-RU",
    en: "en-US",
    zh: "zh-CN",
    es: "es-ES",
    de: "de-DE",
    uk: "uk-UA",
    kk: "kk-KZ",
    fr: "fr-FR",
    it: "it-IT",
    pt: "pt-BR",
    ja: "ja-JP",
    ko: "ko-KR",
    ar: "ar-SA",
    tr: "tr-TR",
    pl: "pl-PL",
    hi: "hi-IN",
    el: "el-GR",
    he: "he-IL",
    nl: "nl-NL",
    sv: "sv-SE",
    cs: "cs-CZ",
    vi: "vi-VN",
    id: "id-ID",
    th: "th-TH",
  };

  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "CODE", "PRE", "TEXTAREA", "SVG", "PATH", "NOSCRIPT"]);
  const SKIP_SELECTOR = [
    ".message-body",
    ".msg-user .msg-bubble",
    ".msg-assistant .msg-bubble .md p",
    ".msg-assistant .msg-bubble .md li",
    ".msg-assistant .msg-bubble .md blockquote",
    ".msg-assistant .msg-bubble .md table",
    ".msg-assistant .msg-bubble .md h1",
    ".msg-assistant .msg-bubble .md h2",
    ".msg-assistant .msg-bubble .md h3",
    ".msg-assistant .msg-bubble .md h4",
    ".think-content",
    ".think-tail-preview",
    ".msg-compacted-body",
    ".chat-item-title",
    ".top-chat-title",
    ".sidebar-project-name",
    ".active-project-name",
    ".project-source-title",
    ".artifact-card-title",
    ".agent-checkpoint-diff",
    "#sidebarTariffLabel",
    "#sidebarTariffQuota",
    "#statusBadgeText",
    "#modelPillText",
    "#tariffPlanBadge",
    "#tariffPlanMeta",
    "#quotaRpmText",
    "#quotaDayText",
    "#quotaImgText",
    "#liveVoiceModelName",
    "#liveVoiceOverlayState",
    "#liveVoiceOverlayTimer",
    "#liveVoicePrimaryLabel",
    ".agent-confirm-preview",
    "code",
    "pre",
    "textarea",
    "script",
    "style",
    "svg",
  ].join(",");

  const TRANSLATABLE_ATTRS = ["placeholder", "title", "aria-label", "alt"];
  const ATTR_I18N_MAP = {
    placeholder: "data-i18n-placeholder",
    title: "data-i18n-title",
    "aria-label": "data-i18n-aria-label",
    alt: "data-i18n-alt",
  };

  const cache = new Map();
  let ruPhraseToKey = new Map();
  let ruTemplates = [];
  let preferred = "auto";
  let current = "ru";
  let listeners = [];
  let observer = null;
  let observerPending = false;
  let isApplying = false;

  try {
    const saved = String(localStorage.getItem(STORAGE_KEY) || "auto").trim().toLowerCase();
    if (saved === "auto" || SUPPORTED_LANGS.includes(saved)) preferred = saved;
  } catch {
    // ignore storage errors
  }

  function resolveSystemLang() {
    const candidates = Array.isArray(navigator?.languages) && navigator.languages.length > 0
      ? navigator.languages
      : [navigator?.language || "ru"];
    for (const raw of candidates) {
      const code = String(raw || "").toLowerCase().split(/[-_]/)[0];
      if (SUPPORTED_LANGS.includes(code)) return code;
    }
    return "en";
  }

  function getResolvedLang() {
    return preferred === "auto" ? resolveSystemLang() : preferred;
  }

  current = getResolvedLang();

  // Lightweight script + stopword language detector for TTS, STT and Live Mode
  function detectLanguage(text, fallback) {
    const sample = String(text || "").trim();
    const fb = String(fallback || current || "ru").toLowerCase().split(/[-_]/)[0];
    if (!sample) return SUPPORTED_LANGS.includes(fb) || BCP47_MAP[fb] ? fb : "ru";

    const clean = sample
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/https?:\/\/\S+/g, " ")
      .replace(/`[^`]+`/g, " ");

    const cyr = (clean.match(/[а-яёіїєґәғқңөұүһ]/gi) || []).length;
    const cjk = (clean.match(/[\u4e00-\u9fff]/g) || []).length;
    const kana = (clean.match(/[\u3040-\u30ff]/g) || []).length;
    const hangul = (clean.match(/[\uac00-\ud7af]/g) || []).length;
    const arabic = (clean.match(/[\u0600-\u06ff]/g) || []).length;
    const hebrew = (clean.match(/[\u0590-\u05ff]/g) || []).length;
    const greek = (clean.match(/[\u0370-\u03ff]/g) || []).length;
    const devanagari = (clean.match(/[\u0900-\u097f]/g) || []).length;
    const thai = (clean.match(/[\u0e00-\u0e7f]/g) || []).length;
    const lat = (clean.match(/[a-zäöüßñáéíóúüçãõêàèìòù]/gi) || []).length;

    if (kana >= 2) return "ja";
    if (hangul >= 2) return "ko";
    if (cjk >= 2 && cjk >= lat * 0.4) return "zh";
    if (arabic >= 2 && arabic >= lat * 0.4) return "ar";
    if (hebrew >= 2 && hebrew >= lat * 0.4) return "he";
    if (greek >= 2 && greek >= lat * 0.4) return "el";
    if (devanagari >= 2 && devanagari >= lat * 0.4) return "hi";
    if (thai >= 2 && thai >= lat * 0.4) return "th";

    if (cyr >= 2 && cyr >= lat * 0.35) {
      if (/[іїєґ]/i.test(clean)) return "uk";
      if (/[әғқңөұүһ]/i.test(clean)) return "kk";
      return "ru";
    }

    if (lat >= 2) {
      const lower = clean.toLowerCase();
      const tokens = lower.match(/[a-zäöüßñáéíóúüçãõêàèìòù]+/g) || [];
      const countSet = (set) => tokens.reduce((acc, w) => acc + (set.has(w) ? 1 : 0), 0);

      const scores = {
        de: countSet(new Set(["der", "die", "das", "und", "ist", "ich", "nicht", "ein", "eine", "mit", "für", "auf", "wie", "du", "wir", "sie", "zu", "auch", "sind", "hab", "habe", "hallo", "danke", "bitte"])) + (/[äöüß]/.test(lower) ? 2 : 0),
        es: countSet(new Set(["el", "la", "los", "las", "de", "que", "y", "en", "un", "una", "es", "por", "para", "con", "no", "hola", "gracias", "como", "está", "esto", "más", "pero", "si", "yo", "muy"])) + (/[ñ¿¡]/.test(lower) ? 2 : 0),
        fr: countSet(new Set(["le", "la", "les", "des", "et", "est", "une", "pour", "dans", "que", "qui", "pas", "avec", "bonjour", "merci", "vous", "nous", "mais", "sur", "plus", "cest"])) + (/[œçèê]/.test(lower) ? 2 : 0),
        pt: countSet(new Set(["o", "a", "os", "as", "de", "do", "da", "que", "e", "em", "um", "uma", "não", "para", "com", "você", "obrigado", "olá", "muito", "isso", "mais"])) + (/[ãõ]/.test(lower) ? 2 : 0),
        it: countSet(new Set(["il", "lo", "la", "gli", "di", "che", "è", "un", "una", "per", "con", "non", "ciao", "grazie", "sono", "come", "anche", "più", "questo"])),
        en: countSet(new Set(["the", "and", "is", "are", "to", "of", "in", "that", "it", "for", "on", "with", "as", "this", "not", "you", "we", "have", "from", "can", "will", "what", "how", "hello", "thanks", "yes", "no", "my", "your"])),
      };

      let bestLang = "";
      let bestScore = 0;
      for (const [code, score] of Object.entries(scores)) {
        if (score > bestScore) {
          bestScore = score;
          bestLang = code;
        }
      }
      if (bestScore >= 1) return bestLang;
      return "en";
    }

    return BCP47_MAP[fb] ? fb : "ru";
  }

  function langToBcp47(lang) {
    const raw = String(lang || current || "ru").trim();
    if (/^[a-z]{2,3}-[A-Z]{2}$/.test(raw)) return raw;
    const base = raw.toLowerCase().split(/[-_]/)[0];
    return BCP47_MAP[base] || "en-US";
  }

  function formatTemplate(str, params) {
    if (!params || typeof str !== "string") return str;
    return str.replace(/\{(\w+)\}/g, (_, k) => (params[k] !== undefined ? String(params[k]) : `{${k}}`));
  }

  function escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function rebuildRuIndex(ruDict) {
    ruPhraseToKey = new Map();
    ruTemplates = [];
    if (!ruDict || typeof ruDict !== "object") return;
    for (const [key, val] of Object.entries(ruDict)) {
      if (typeof val !== "string") continue;
      const trimmed = val.trim();
      if (!trimmed) continue;
      if (key.startsWith("tpl.") && /\{\w+\}/.test(trimmed)) {
        const paramNames = [];
        const parts = trimmed.split(/(\{\w+\})/);
        let pattern = "^";
        for (const p of parts) {
          const m = p.match(/^\{(\w+)\}$/);
          if (m) {
            paramNames.push(m[1]);
            pattern += "(.+?)";
          } else {
            pattern += escapeRegex(p);
          }
        }
        pattern += "$";
        try {
          ruTemplates.push({ key, regex: new RegExp(pattern), paramNames });
        } catch {
          // ignore malformed regex
        }
      } else if (!ruPhraseToKey.has(trimmed)) {
        ruPhraseToKey.set(trimmed, key);
      }
    }
  }

  function t(key, fallbackOrParams, maybeParams) {
    const dict = cache.get(current) || {};
    const ruDict = cache.get("ru") || {};
    const hasFallback = typeof fallbackOrParams === "string";
    const fallback = hasFallback ? fallbackOrParams : key;
    const params = hasFallback ? maybeParams : fallbackOrParams;
    const raw = dict[key] ?? ruDict[key] ?? fallback;
    return formatTemplate(raw, params);
  }

  function translatePhrase(rawText) {
    if (typeof rawText !== "string" || !rawText) return null;
    if (current === "ru") return null;
    const dict = cache.get(current);
    if (!dict) return null;

    const leading = rawText.match(/^\s*/)[0];
    const trailing = rawText.match(/\s*$/)[0];
    const core = rawText.trim();
    if (!core) return null;

    const exactPhrase = dict.__phrases && Object.prototype.hasOwnProperty.call(dict.__phrases, core)
      ? dict.__phrases[core]
      : undefined;
    if (typeof exactPhrase === "string") {
      return leading + exactPhrase + trailing;
    }

    const exactKey = ruPhraseToKey.get(core);
    if (exactKey && typeof dict[exactKey] === "string") {
      return leading + dict[exactKey] + trailing;
    }

    if (/[А-Яа-яЁё]/.test(core)) {
      for (const tpl of ruTemplates) {
        const m = core.match(tpl.regex);
        if (m && dict[tpl.key] !== undefined) {
          const params = {};
          for (let i = 0; i < tpl.paramNames.length; i += 1) {
            let v = m[i + 1];
            const innerKey = ruPhraseToKey.get(v.trim());
            if (innerKey && dict[innerKey] !== undefined) v = dict[innerKey];
            params[tpl.paramNames[i]] = v;
          }
          return leading + formatTemplate(dict[tpl.key], params) + trailing;
        }
      }
    }
    return null;
  }

  function isSkippedElement(el) {
    if (!el || el.nodeType !== 1) return true;
    if (SKIP_TAGS.has(el.tagName)) return true;
    if (typeof el.closest === "function") {
      try {
        if (el.closest(SKIP_SELECTOR)) return true;
      } catch {
        // ignore selector errors in minimal DOM mocks
      }
    }
    return false;
  }

  function applyPhrasePass(scope) {
    if (!scope || typeof document === "undefined") return;
    const rootEl = scope === document ? document.body : scope;
    if (!rootEl || typeof document.createTreeWalker !== "function") return;

    const showText = typeof NodeFilter !== "undefined" ? NodeFilter.SHOW_TEXT : 4;
    const walker = document.createTreeWalker(rootEl, showText);
    let node = walker.nextNode();
    while (node) {
      const parent = node.parentElement;
      if (parent && !parent.hasAttribute?.("data-i18n") && !isSkippedElement(parent)) {
        const val = node.nodeValue || "";
        if (current === "ru") {
          if (node.__aezOrigText !== undefined && val === node.__aezLastTranslated) {
            node.nodeValue = node.__aezOrigText;
            node.__aezLastTranslated = undefined;
          }
        } else {
          if (node.__aezLastTranslated !== val && /[А-Яа-яЁё]/.test(val)) {
            node.__aezOrigText = val;
          }
          const source = node.__aezOrigText !== undefined ? node.__aezOrigText : val;
          const translated = translatePhrase(source);
          if (translated !== null) {
            node.__aezOrigText = source;
            node.__aezLastTranslated = translated;
            if (val !== translated) node.nodeValue = translated;
          }
        }
      }
      node = walker.nextNode();
    }

    if (typeof rootEl.querySelectorAll !== "function") return;
    const allEls = rootEl.querySelectorAll("[placeholder], [title], [aria-label], [alt]");
    allEls.forEach((el) => {
      if (isSkippedElement(el)) return;
      for (const attr of TRANSLATABLE_ATTRS) {
        if (el.hasAttribute(ATTR_I18N_MAP[attr])) continue;
        const val = el.getAttribute(attr);
        if (!val) continue;
        const origKey = `data-i18n-orig-${attr}`;
        if (!el.__aezLastAttrs) el.__aezLastAttrs = {};
        if (current === "ru") {
          const orig = el.getAttribute(origKey);
          if (orig !== null && val === el.__aezLastAttrs[attr]) {
            el.setAttribute(attr, orig);
            el.__aezLastAttrs[attr] = undefined;
          }
        } else {
          if (el.__aezLastAttrs[attr] !== val && /[А-Яа-яЁё]/.test(val)) {
            el.setAttribute(origKey, val);
          }
          const source = el.getAttribute(origKey) ?? val;
          const translated = translatePhrase(source);
          if (translated !== null) {
            el.setAttribute(origKey, source);
            el.__aezLastAttrs[attr] = translated;
            if (val !== translated) el.setAttribute(attr, translated);
          }
        }
      }
    });
  }

  function applyI18n(root) {
    const scope = root || (typeof document !== "undefined" ? document : null);
    if (!scope || typeof scope.querySelectorAll !== "function") return;
    if (isApplying) return;
    isApplying = true;
    try {
      if (typeof document !== "undefined" && document.documentElement) {
        document.documentElement.lang = current;
      }
      const dict = cache.get(current);
      const ruDict = cache.get("ru");
      if (!dict && !ruDict) return;

      const resolve = (key) => (dict && dict[key] !== undefined ? dict[key] : ruDict?.[key]);

      scope.querySelectorAll("[data-i18n]").forEach((el) => {
        const val = resolve(el.getAttribute("data-i18n"));
        if (val !== undefined && el.textContent !== val) el.textContent = val;
      });
      scope.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
        const val = resolve(el.getAttribute("data-i18n-placeholder"));
        if (val !== undefined && el.getAttribute("placeholder") !== val) el.setAttribute("placeholder", val);
      });
      scope.querySelectorAll("[data-i18n-title]").forEach((el) => {
        const val = resolve(el.getAttribute("data-i18n-title"));
        if (val !== undefined && el.getAttribute("title") !== val) el.setAttribute("title", val);
      });
      scope.querySelectorAll("[data-i18n-aria-label]").forEach((el) => {
        const val = resolve(el.getAttribute("data-i18n-aria-label"));
        if (val !== undefined && el.getAttribute("aria-label") !== val) el.setAttribute("aria-label", val);
      });
      scope.querySelectorAll("[data-i18n-alt]").forEach((el) => {
        const val = resolve(el.getAttribute("data-i18n-alt"));
        if (val !== undefined && el.getAttribute("alt") !== val) el.setAttribute("alt", val);
      });
      scope.querySelectorAll("[data-i18n-content]").forEach((el) => {
        const val = resolve(el.getAttribute("data-i18n-content"));
        if (val !== undefined && el.getAttribute("content") !== val) el.setAttribute("content", val);
      });

      applyPhrasePass(scope);
    } finally {
      isApplying = false;
    }
  }

  function ensureObserver() {
    if (typeof MutationObserver === "undefined" || typeof document === "undefined" || !document.body) return;
    if (current === "ru") {
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      return;
    }
    if (observer) return;
    const schedule = () => {
      if (observerPending || isApplying || current === "ru") return;
      observerPending = true;
      const run = () => {
        observerPending = false;
        if (current !== "ru") applyI18n(document.body);
      };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
      else setTimeout(run, 16);
    };
    observer = new MutationObserver((mutations) => {
      if (isApplying || current === "ru") return;
      for (const m of mutations) {
        if (m.type === "childList" && m.addedNodes.length > 0) {
          schedule();
          return;
        }
        if (m.type === "attributes" && TRANSLATABLE_ATTRS.includes(m.attributeName)) {
          schedule();
          return;
        }
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: TRANSLATABLE_ATTRS,
    });
  }

  async function loadLocale(lang) {
    if (cache.has(lang)) return cache.get(lang);
    try {
      const res = await fetch(`./locales/${lang}.json`);
      if (!res.ok) return null;
      const json = await res.json();
      if (json && typeof json === "object") {
        cache.set(lang, json);
        if (lang === "ru") rebuildRuIndex(json);
        return json;
      }
    } catch {
      // offline or missing file
    }
    return null;
  }

  async function setLanguage(nextPref) {
    const clean = String(nextPref || "auto").trim().toLowerCase();
    preferred = clean === "auto" || SUPPORTED_LANGS.includes(clean) ? clean : "auto";
    try {
      localStorage.setItem(STORAGE_KEY, preferred);
    } catch {
      // ignore
    }
    current = getResolvedLang();
    await Promise.all([
      cache.has("ru") ? Promise.resolve(cache.get("ru")) : loadLocale("ru"),
      current !== "ru" ? loadLocale(current) : Promise.resolve(null),
    ]);
    applyI18n();
    ensureObserver();
    for (const cb of listeners) {
      try { cb(current, preferred); } catch { /* ignore */ }
    }
    return current;
  }

  async function initI18n() {
    current = getResolvedLang();
    await Promise.all([loadLocale("ru"), current !== "ru" ? loadLocale(current) : Promise.resolve(null)]);
    applyI18n();
    ensureObserver();
    return current;
  }

  window.AezI18n = {
    SUPPORTED_LANGS,
    LOCALE_LABELS,
    getPreferredLanguage: () => preferred,
    getLanguage: () => current,
    getBcp47: (lang) => langToBcp47(lang || current),
    detectLanguage,
    t,
    translatePhrase,
    applyI18n,
    setLanguage,
    init: initI18n,
    onChange(fn) {
      if (typeof fn === "function") listeners.push(fn);
    },
  };
})();
