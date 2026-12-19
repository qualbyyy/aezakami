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
  "style.css",
  "config.js",
  "markdown.js",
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

// Copy desktop agent overlay assets
fs.copyFileSync(path.join(srcDir, "desktop-agent.css"), path.join(distDir, "desktop-agent.css"));
fs.copyFileSync(path.join(srcDir, "desktop-agent.js"), path.join(distDir, "desktop-agent.js"));

// Inject desktop-agent.css and desktop-agent.js cleanly into dist/index.html
const indexPath = path.join(distDir, "index.html");
let html = fs.readFileSync(indexPath, "utf8");

// Remove service worker manifest/SW registration issues inside Tauri WebView
html = html.replace(
  "</head>",
  '  <link rel="stylesheet" href="desktop-agent.css">\n</head>'
);

// Load desktop-agent.js right after providers.js and BEFORE app.js so it can hook sendChat cleanly
html = html.replace(
  /<script src="providers\.js(?:\?v=\d+)?"><\/script>/,
  '<script src="providers.js"></script>\n  <script src="desktop-agent.js"></script>'
);
// Strip cache-busting query strings for bundled local assets
html = html.replace(/(href="style\.css)\?v=\d+"/g, '$1"');
html = html.replace(/(src="app\.js)\?v=\d+"/g, '$1"');

fs.writeFileSync(indexPath, html, "utf8");

// Skip serviceWorker registration inside desktop WebView
const appPath = path.join(distDir, "app.js");
let appJs = fs.readFileSync(appPath, "utf8");
appJs = appJs.replace(
  'if ("serviceWorker" in navigator && window.location.protocol !== "file:") {',
  'if (!window.__TAURI__ && "serviceWorker" in navigator && window.location.protocol !== "file:") {'
);
fs.writeFileSync(appPath, appJs, "utf8");

console.log("Synced AezakamiAI UI ->", distDir);
