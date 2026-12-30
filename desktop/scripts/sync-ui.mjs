import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const distDir = path.join(desktopRoot, "dist");
const srcDir = path.join(desktopRoot, "src");
const parentDir = path.resolve(desktopRoot, "..");
const webChatDir = fs.existsSync(path.join(parentDir, "index.html"))
  ? parentDir
  : path.resolve(desktopRoot, "..", "..", "aezakami");

if (!fs.existsSync(webChatDir)) {
  console.error("Не найден исходный веб-чат:", webChatDir);
  process.exit(1);
}

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

const filesToCopy = [
  "index.html",
  "theme-init.js",
  "style.css",
  "i18n.js",
  "config.js",
  "markdown.js",
  "preview.js",
  "providers.js",
  "app.js",
  "favicon.svg",
  "manifest.webmanifest",
];

for (const name of filesToCopy) {
  const from = path.join(webChatDir, name);
  if (fs.existsSync(from)) {
    fs.copyFileSync(from, path.join(distDir, name));
  }
}

const optionalNestedAssets = ["assets/logo/apple-touch-icon.png"];
for (const rel of optionalNestedAssets) {
  const from = path.join(webChatDir, rel);
  if (fs.existsSync(from)) {
    const to = path.join(distDir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
}

const localesSrcDir = path.join(webChatDir, "locales");
if (fs.existsSync(localesSrcDir)) {
  const localesDestDir = path.join(distDir, "locales");
  fs.mkdirSync(localesDestDir, { recursive: true });
  for (const file of fs.readdirSync(localesSrcDir)) {
    if (file.endsWith(".json")) {
      fs.copyFileSync(path.join(localesSrcDir, file), path.join(localesDestDir, file));
    }
  }
}

const fontsSrcDir = path.join(webChatDir, "assets", "fonts");
if (fs.existsSync(fontsSrcDir)) {
  const fontsDestDir = path.join(distDir, "assets", "fonts");
  fs.mkdirSync(fontsDestDir, { recursive: true });
  for (const file of fs.readdirSync(fontsSrcDir)) {
    if (file.endsWith(".woff2")) {
      fs.copyFileSync(path.join(fontsSrcDir, file), path.join(fontsDestDir, file));
    }
  }
}

// Copy desktop agent overlay assets
fs.copyFileSync(path.join(srcDir, "desktop-agent.css"), path.join(distDir, "desktop-agent.css"));
fs.copyFileSync(path.join(srcDir, "desktop-agent.js"), path.join(distDir, "desktop-agent.js"));

const warnings = [];
const failures = [];

// Inject desktop-agent.css and desktop-agent.js cleanly into dist/index.html
const indexPath = path.join(distDir, "index.html");
let html = fs.readFileSync(indexPath, "utf8");

// Desktop never runs inside Telegram: strip the Mini App script if present.
html = html.replace(
  /\s*<script\s+src=["']https:\/\/telegram\.org\/js\/telegram-web-app\.js["']\s*><\/script>\s*/gi,
  "\n"
);

// Tauri's tauri.conf.json CSP must govern the WebView: drop the web CSP meta.
if (!/<meta\s+http-equiv=["']Content-Security-Policy["']/i.test(html)) {
  warnings.push("Content-Security-Policy meta tag not found in index.html");
}
html = html.replace(
  /\s*<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*>\s*/gi,
  "\n"
);

// Inject desktop-agent.css before </head>
if (!/<\/head>/i.test(html)) {
  failures.push("index.html has no </head> — desktop-agent.css was not injected");
} else {
  html = html.replace(
    /<\/head>/i,
    '  <link rel="stylesheet" href="desktop-agent.css">\n</head>'
  );
}

// Load desktop-agent.js right after providers.js and BEFORE app.js so it can hook sendChat cleanly
const providersScriptRe =
  /<script\s+src=["']providers\.js(?:\?v=\d+)?["']\s*><\/script>/i;
if (!providersScriptRe.test(html)) {
  failures.push("providers.js script tag not found — desktop-agent.js was not injected");
} else {
  html = html.replace(
    providersScriptRe,
    '<script src="providers.js"></script>\n  <script src="desktop-agent.js"></script>'
  );
}

// Strip cache-busting query strings for bundled local assets
html = html.replace(/(href=["']style\.css)\?v=\d+"/g, '$1"');
html = html.replace(/(href=["']favicon\.svg)\?v=\d+"/g, '$1"');
html = html.replace(/(href=["']manifest\.webmanifest)\?v=\d+"/g, '$1"');
html = html.replace(/(href=["']assets\/logo\/apple-touch-icon\.png)\?v=\d+"/g, '$1"');
html = html.replace(/(src=["']theme-init\.js)\?v=\d+"/g, '$1"');
html = html.replace(/(src=["']i18n\.js)\?v=\d+"/g, '$1"');
html = html.replace(/(src=["']config\.js)\?v=\d+"/g, '$1"');
html = html.replace(/(src=["']app\.js)\?v=\d+"/g, '$1"');
html = html.replace(/(src=["']providers\.js)\?v=\d+"/g, '$1"');
html = html.replace(/(src=["']preview\.js)\?v=\d+"/g, '$1"');
html = html.replace(/(src=["']markdown\.js)\?v=\d+"/g, '$1"');
html = html.replace(/(src=["']config\.js)\?v=\d+"/g, '$1"');

// Verify critical injections actually landed in the final HTML
if (!/<link\s+rel=["']stylesheet["']\s+href=["']desktop-agent\.css["']/i.test(html)) {
  failures.push("desktop-agent.css failed to inject into index.html");
}
if (!/<script\s+src=["']desktop-agent\.js["']\s*><\/script>/i.test(html)) {
  failures.push("desktop-agent.js failed to inject into index.html");
}
if (/telegram\.org\/js\/telegram-web-app\.js/i.test(html)) {
  failures.push("telegram-web-app.js script tag is still present in index.html");
}
if (/<meta\s+http-equiv=["']Content-Security-Policy["']/i.test(html)) {
  failures.push("Content-Security-Policy meta tag is still present in index.html");
}

if (failures.length > 0) {
  for (const failure of failures) console.error("sync-ui error:", failure);
  process.exit(1);
}
for (const warning of warnings) console.warn("sync-ui warning:", warning);

fs.writeFileSync(indexPath, html, "utf8");

// Skip serviceWorker registration inside desktop WebView
const appPath = path.join(distDir, "app.js");
let appJs = fs.readFileSync(appPath, "utf8");
const swGuardNeedle =
  'if ("serviceWorker" in navigator && window.location.protocol !== "file:") {';
if (appJs.includes(swGuardNeedle)) {
  appJs = appJs.replace(
    swGuardNeedle,
    'if (!window.__TAURI__ && "serviceWorker" in navigator && window.location.protocol !== "file:") {'
  );
} else if (!appJs.includes("window.__TAURI__")) {
  console.error("sync-ui error: serviceWorker guard in app.js was not patched (pattern changed)");
  process.exit(1);
}
fs.writeFileSync(appPath, appJs, "utf8");

console.log("Synced AezakamiAI UI ->", distDir);
