import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");

function loadI18n() {
  const code = fs.readFileSync(path.join(ROOT, "i18n.js"), "utf8");
  const ctx = {
    window: {},
    document: { documentElement: { lang: "ru" }, querySelectorAll: () => [] },
    navigator: { language: "ru-RU", languages: ["ru-RU", "en-US"] },
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: async (url) => {
      const file = path.join(ROOT, String(url).replace(/^\.\//, ""));
      return { ok: true, json: async () => JSON.parse(fs.readFileSync(file, "utf8")) };
    },
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return ctx.window.AezI18n;
}

test("i18n detects RU, EN, ZH, ES, DE, UK, KK, JA, KO, AR accurately", () => {
  const i18n = loadI18n();
  assert.equal(i18n.detectLanguage("Привет, как у тебя дела сегодня?"), "ru");
  assert.equal(i18n.detectLanguage("Привіт, як справи сьогодні?"), "uk");
  assert.equal(i18n.detectLanguage("Сәлем, қалың қалай?"), "kk");
  assert.equal(i18n.detectLanguage("Hello, how are you doing today?"), "en");
  assert.equal(i18n.detectLanguage("你好，今天过得怎么样？"), "zh");
  assert.equal(i18n.detectLanguage("こんにちは、元気ですか？"), "ja");
  assert.equal(i18n.detectLanguage("안녕하세요, 오늘 기분이 어때요?"), "ko");
  assert.equal(i18n.detectLanguage("مرحبا كيف حالك اليوم"), "ar");
  assert.equal(i18n.detectLanguage("Hola, ¿cómo estás hoy? Gracias por tu ayuda"), "es");
  assert.equal(i18n.detectLanguage("Hallo, wie geht es dir heute? Danke für deine Hilfe"), "de");
  assert.equal(i18n.getBcp47("zh"), "zh-CN");
  assert.equal(i18n.getBcp47("de"), "de-DE");
});

test("all 5 locale JSON files share the exact same key set", () => {
  const langs = ["ru", "en", "zh", "es", "de"];
  const readJson = (lang) => JSON.parse(fs.readFileSync(path.join(ROOT, `locales/${lang}.json`), "utf8"));
  const baseKeys = Object.keys(readJson("ru")).filter((k) => k !== "__phrases").sort();
  assert.ok(baseKeys.length >= 100);
  const enPhrases = Object.keys(readJson("en").__phrases || {}).sort();
  assert.ok(enPhrases.length >= 200);
  for (const lang of langs) {
    const data = readJson(lang);
    const keys = Object.keys(data).filter((k) => k !== "__phrases").sort();
    assert.deepEqual(keys, baseKeys, `Key mismatch in locales/${lang}.json`);
    for (const k of keys) {
      assert.equal(typeof data[k], "string", `${lang}.${k} must be string`);
      assert.ok(data[k].trim().length > 0, `${lang}.${k} must be non-empty`);
    }
    if (lang !== "ru") {
      assert.deepEqual(Object.keys(data.__phrases || {}).sort(), enPhrases, `Phrase mismatch in locales/${lang}.json`);
    }
  }
});

test("i18n switches languages and falls back cleanly", async () => {
  const i18n = loadI18n();
  await i18n.init();
  assert.equal(i18n.t("tier.guest"), "Гость");
  await i18n.setLanguage("en");
  assert.equal(i18n.t("tier.guest"), "Guest");
  await i18n.setLanguage("zh");
  assert.equal(i18n.t("live.interrupt"), "打断");
  await i18n.setLanguage("es");
  assert.equal(i18n.t("dl.queued"), "En cola");
  await i18n.setLanguage("de");
  assert.equal(i18n.t("settings.tab_appearance"), "Darstellung");
  await i18n.setLanguage("ru");
  assert.equal(i18n.t("tier.guest"), "Гость");
});

test("index.html has zero untagged Cyrillic UI elements and all keys exist in locales", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "");

  const ru = JSON.parse(fs.readFileSync(path.join(ROOT, "locales/ru.json"), "utf8"));
  const keyRe = /data-i18n(?:-[a-z-]+)?="([^"]+)"/g;
  let m;
  let keyCount = 0;
  while ((m = keyRe.exec(html))) {
    keyCount += 1;
    assert.ok(Object.prototype.hasOwnProperty.call(ru, m[1]), `Missing key in locales/ru.json: ${m[1]}`);
  }
  assert.ok(keyCount >= 200, `Expected >=200 data-i18n* bindings in index.html, got ${keyCount}`);

  const tagRe = /<([a-zA-Z0-9-]+)([^>]*)>/g;
  while ((m = tagRe.exec(html))) {
    const attrs = m[2];
    for (const [attr, i18nAttr] of [
      ["placeholder", "data-i18n-placeholder"],
      ["title", "data-i18n-title"],
      ["aria-label", "data-i18n-aria-label"],
      ["alt", "data-i18n-alt"],
      ["content", "data-i18n-content"],
    ]) {
      const am = attrs.match(new RegExp(`${attr}="([^"]*[А-Яа-яЁё][^"]*)"`));
      if (am) {
        assert.ok(attrs.includes(`${i18nAttr}=`), `Untagged Cyrillic ${attr}="${am[1]}" on <${m[1]}>`);
      }
    }
  }

  const dynamicJsIds = new Set([
    "sidebarTariffLabel",
    "statusBadgeText",
    "modelPillText",
    "tariffPlanBadge",
    "tariffPlanMeta",
    "quotaRpmText",
    "liveVoiceOverlayState",
    "liveVoicePrimaryLabel",
  ]);
  const elemTextRe = /<([a-zA-Z0-9-]+)([^>]*)>([^<]*[А-Яа-яЁё][^<]*)<\/\1>/g;
  while ((m = elemTextRe.exec(html))) {
    const idMatch = m[2].match(/\bid="([^"]+)"/);
    if (idMatch && dynamicJsIds.has(idMatch[1])) continue;
    assert.ok(m[2].includes("data-i18n="), `Untagged Cyrillic text "${m[3].trim()}" in <${m[1]}>`);
  }
});

test("i18n phrase translator translates dynamic agent chrome and templates cleanly", async () => {
  const i18n = loadI18n();
  await i18n.init();
  await i18n.setLanguage("en");
  assert.equal(i18n.translatePhrase("Режим агента"), "Agent mode");
  assert.equal(i18n.translatePhrase("MCP · подключено 3"), "MCP · 3 connected");
  assert.equal(i18n.translatePhrase("Выполнено шагов: 2 из 5"), "Completed 2 of 5 steps");
  await i18n.setLanguage("de");
  assert.equal(i18n.translatePhrase("Отменить все правки"), "Alle Änderungen rückgängig");
  await i18n.setLanguage("ru");
  assert.equal(i18n.translatePhrase("Режим агента"), null);
});
