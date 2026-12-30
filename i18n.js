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

  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "CODE", "PRE", "SVG", "PATH", "NOSCRIPT"]);
  const SKIP_SELECTOR = ".message-body, .msg-text, .msg-content, .chat-item-title, .md-prose, code, pre";
  const ATTRS = ["placeholder", "title", "aria-label", "content"];

  const cache = new Map();
  const origTextNodes = new WeakMap();
  const origAttrs = new WeakMap();
  let preferred = "auto";
  let current = "ru";
  let listeners = [];
  let observer = null;
  let observerTimer = null;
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

  function t(key, fallbackOrParams, maybeParams) {
    const dict = cache.get(current) || {};
    const ruDict = cache.get("ru") || {};
    const hasFallback = typeof fallbackOrParams === "string";
    const fallback = hasFallback ? fallbackOrParams : key;
    const params = hasFallback ? maybeParams : fallbackOrParams;
    const raw = dict[key] ?? ruDict[key] ?? fallback;
    return formatTemplate(raw, params);
  }

  function normPhrase(s) {
    return String(s || "").replace(/\s+/g, " ").trim();
  }

  function translatePhrase(raw) {
    const clean = normPhrase(raw);
    if (!clean) return null;
    const dict = cache.get(current);
    if (!dict) return null;
    const phrases = dict.__phrases;
    if (phrases && Object.prototype.hasOwnProperty.call(phrases, clean)) {
      return phrases[clean];
    }
    return null;
  }

  function shouldSkipElement(el) {
    if (!el || el.nodeType !== 1) return true;
    if (SKIP_TAGS.has(el.tagName)) return true;
    if (typeof el.closest === "function" && el.closest(SKIP_SELECTOR)) return true;
    return false;
  }

  function translateSubtreeByPhrases(root) {
    if (!root || typeof document === "undefined" || typeof document.createTreeWalker !== "function") return;
    const restoringRu = current === "ru";
    const dict = cache.get(current);
    if (!restoringRu && (!dict || !dict.__phrases)) return;

    // 1. Text nodes
    const walker = document.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || shouldSkipElement(parent)) continue;
      if (parent.hasAttribute && parent.hasAttribute("data-i18n")) continue;
      const curVal = node.nodeValue || "";
      if (!origTextNodes.has(node)) {
        if (!/[А-Яа-яЁё]/.test(curVal)) continue;
        origTextNodes.set(node, curVal);
      }
      const origVal = origTextNodes.get(node);
      if (restoringRu) {
        if (node.nodeValue !== origVal) node.nodeValue = origVal;
        continue;
      }
      const mapped = translatePhrase(origVal);
      if (mapped !== null) {
        const leading = (origVal.match(/^\s*/) || [""])[0];
        const trailing = (origVal.match(/\s*$/) || [""])[0];
        const nextVal = `${leading}${mapped}${trailing}`;
        if (node.nodeValue !== nextVal) node.nodeValue = nextVal;
      }
    }

    // 2. Attributes (placeholder, title, aria-label)
    if (typeof root.querySelectorAll !== "function") return;
    const els = root.querySelectorAll("[placeholder], [title], [aria-label]");
    for (const el of els) {
      if (shouldSkipElement(el)) continue;
      let stored = origAttrs.get(el);
      for (const attr of ATTRS) {
        if (attr === "content") continue;
        if (el.hasAttribute(`data-i18n-${attr}`)) continue;
        const val = el.getAttribute(attr);
        if (val === null) continue;
        if (!stored) {
          stored = {};
          origAttrs.set(el, stored);
        }
        if (!(attr in stored)) {
          if (!/[А-Яа-яЁё]/.test(val)) continue;
          stored[attr] = val;
        }
        const orig = stored[attr];
        if (restoringRu) {
          if (val !== orig) el.setAttribute(attr, orig);
          continue;
        }
        const mapped = translatePhrase(orig);
        if (mapped !== null && val !== mapped) el.setAttribute(attr, mapped);
      }
    }
  }

  function applyI18n(root) {
    if (isApplying) return;
    const scope = root || (typeof document !== "undefined" ? document : null);
    if (!scope || typeof scope.querySelectorAll !== "function") return;
    isApplying = true;
    try {
      if (typeof document !== "undefined" && document.documentElement) {
        document.documentElement.lang = current;
      }
      const dict = cache.get(current);
      const ruDict = cache.get("ru");
      if (dict || ruDict) {
        const resolve = (key) => (dict && dict[key] !== undefined ? dict[key] : ruDict?.[key]);
        scope.querySelectorAll("[data-i18n]").forEach((el) => {
          const val = resolve(el.getAttribute("data-i18n"));
          if (val !== undefined && el.textContent !== val) el.textContent = val;
        });
        for (const attr of ATTRS) {
          scope.querySelectorAll(`[data-i18n-${attr}]`).forEach((el) => {
            const val = resolve(el.getAttribute(`data-i18n-${attr}`));
            if (val !== undefined && el.getAttribute(attr) !== val) el.setAttribute(attr, val);
          });
        }
      }
      translateSubtreeByPhrases(scope === document ? document.body : scope);
    } finally {
      isApplying = false;
    }
  }

  function startObserver() {
    if (observer || typeof MutationObserver !== "function" || typeof document === "undefined" || !document.body) return;
    observer = new MutationObserver(() => {
      if (current === "ru" || isApplying) return;
      if (observerTimer) return;
      observerTimer = setTimeout(() => {
        observerTimer = null;
        if (current !== "ru") applyI18n(document.body);
      }, 60);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  async function loadLocale(lang) {
    if (cache.has(lang)) return cache.get(lang);
    try {
      const res = await fetch(`./locales/${lang}.json`);
      if (!res.ok) return null;
      const json = await res.json();
      if (json && typeof json === "object") {
        cache.set(lang, json);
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
    await Promise.all([loadLocale("ru"), loadLocale(current)]);
    applyI18n();
    startObserver();
    for (const cb of listeners) {
      try { cb(current, preferred); } catch { /* ignore */ }
    }
    return current;
  }

  async function initI18n() {
    current = getResolvedLang();
    await Promise.all([loadLocale("ru"), current !== "ru" ? loadLocale(current) : Promise.resolve(null)]);
    applyI18n();
    startObserver();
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
