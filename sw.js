// Service worker: makes the scanner installable and shows notifications on iPhone / Mac.
// Network first for the app shell (so a new Render deploy shows at once); /api and /auth are never cached.
const CACHE = "watchlist-shell-v1.3.0";
const SHELL = ["/", "/src/style.css", "/src/app.js", "/src/watchlist.js", "/src/signals.js", "/src/sectors.js", "/src/store.js",
  "/manifest.webmanifest", "/icons/icon-192.png", "/icons/apple-touch-icon.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/") || url.pathname === "/health") return;
  event.respondWith(fetch(event.request).then((response) => {
    if (response.ok) {
      const copy = response.clone();
      caches.open(CACHE).then((cache) => cache.put(url.pathname === "/index.html" ? "/" : url.pathname, copy)).catch(() => {});
    }
    return response;
  }).catch(() => caches.match(url.pathname).then((hit) => hit || caches.match("/"))));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    for (const client of list) if ("focus" in client) return client.focus();
    return self.clients.openWindow("/");
  }));
});
