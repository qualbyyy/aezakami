const CACHE_NAME = "aezakami-chat-v118";
const ASSETS = [
  "./",
  "./index.html",
  "./theme-init.js?v=118",
  "./style.css?v=118",
  "./i18n.js?v=118",
  "./config.js?v=118",
  "./markdown.js?v=118",
  "./preview.js?v=118",
  "./providers.js?v=118",
  "./app.js?v=118",
  "./favicon.svg?v=118",
  "./manifest.webmanifest?v=118",
  "./locales/ru.json",
  "./locales/en.json",
  "./locales/zh.json",
  "./locales/es.json",
  "./locales/de.json",
  "./assets/fonts/google-sans-cyrillic-ext-wght-normal.woff2",
  "./assets/fonts/google-sans-cyrillic-wght-normal.woff2",
  "./assets/fonts/google-sans-greek-wght-normal.woff2",
  "./assets/fonts/google-sans-latin-ext-wght-normal.woff2",
  "./assets/fonts/google-sans-latin-wght-normal.woff2",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || req.headers.has("range")) return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(req, { ignoreSearch: false }).then((cached) =>
      fetch(req)
        .then((res) => {
          const cc = (res?.headers?.get("cache-control") || "").toLowerCase();
          if (res && res.status === 200 && !cc.includes("no-store")) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy).catch(() => {}));
          }
          return res;
        })
        .catch(async () => cached || (await caches.match(req, { ignoreSearch: true })) || Response.error())
    )
  );
});
