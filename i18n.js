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

  const cache = new Map();
  let preferred = "auto";
  let current = "ru";
  let listeners = [];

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

    // Remove URLs, code snippets, and digits so Latin syntax doesn't skew detection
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
        it: countSet(new Set(["il", "lo", "la", "gli", "di", "che", "è", "un", "una", "per", "con", "non", "ciao", "grazie", "sono", "come", "anche", "più", "questo"])) ,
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

  function applyI18n(root) {
    const scope = root || (typeof document !== "undefined" ? document : null);
    if (!scope || typeof scope.querySelectorAll !== "function") return;
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.lang = current;
    }
    const dict = cache.get(current);
    const ruDict = cache.get("ru");
    if (!dict && !ruDict) return;

    const resolve = (key) => (dict && dict[key] !== undefined ? dict[key] : ruDict?.[key]);

    scope.querySelectorAll("[data-i18n]").forEach((el) => {
      const val = resolve(el.getAttribute("data-i18n"));
      if (val !== undefined) el.textContent = val;
    });
    scope.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
      const val = resolve(el.getAttribute("data-i18n-placeholder"));
      if (val !== undefined) el.setAttribute("placeholder", val);
    });
    scope.querySelectorAll("[data-i18n-title]").forEach((el) => {
      const val = resolve(el.getAttribute("data-i18n-title"));
      if (val !== undefined) el.setAttribute("title", val);
    });
    scope.querySelectorAll("[data-i18n-aria-label]").forEach((el) => {
      const val = resolve(el.getAttribute("data-i18n-aria-label"));
      if (val !== undefined) el.setAttribute("aria-label", val);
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
    await loadLocale(current);
    applyI18n();
    for (const cb of listeners) {
      try { cb(current, preferred); } catch { /* ignore */ }
    }
    return current;
  }

  async function initI18n() {
    current = getResolvedLang();
    await Promise.all([loadLocale("ru"), current !== "ru" ? loadLocale(current) : Promise.resolve(null)]);
    applyI18n();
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
    applyI18n,
    setLanguage,
    init: initI18n,
    onChange(fn) {
      if (typeof fn === "function") listeners.push(fn);
    },
  };
})();
