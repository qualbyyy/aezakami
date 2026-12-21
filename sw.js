const CACHE_NAME = "aezakami-chat-v65";
const ASSETS = [
  "./",
  "./index.html",
  "./theme-init.js?v=65",
  "./style.css?v=65",
  "./config.js?v=65",
  "./markdown.js?v=65",
  "./preview.js?v=65",
  "./providers.js?v=65",
  "./app.js?v=65",
  "./favicon.svg?v=65",
  "./manifest.webmanifest?v=65",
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
