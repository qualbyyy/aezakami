const CACHE_NAME = "aezakami-chat-v66";
const ASSETS = [
  "./",
  "./index.html",
  "./theme-init.js?v=66",
  "./style.css?v=66",
  "./config.js?v=66",
  "./markdown.js?v=66",
  "./preview.js?v=66",
  "./providers.js?v=66",
  "./app.js?v=66",
  "./favicon.svg?v=66",
  "./manifest.webmanifest?v=66",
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
