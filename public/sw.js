// Service worker: makes the site installable and lets the student page open without a connection.
// - Network first: online, every page and script comes fresh from the server (exam code is never stale).
// - Offline: the last saved copy of the page shell is used instead.
// - Never touched: /api/* (questions, answers, timer always go to the server), the admin pages and
//   the admin-only spreadsheet library.
const CACHE = "ep-shell-v1";
const SHELL = [
  "/", "/common.css", "/common.js", "/student.css", "/student.js", "/manifest.webmanifest",
  "/brand/logo.png", "/brand/logo-cream.png", "/icons/icon-192.png", "/icons/favicon-48.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin) return;
  const p = url.pathname;
  if (p.startsWith("/api/") || p === "/admin" || p.startsWith("/admin/") || p.startsWith("/vendor/")) return;

  e.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok && res.type === "basic") {
        const copy = res.clone();
        e.waitUntil(caches.open(CACHE).then((c) => c.put(req, copy)));
      }
      return res;
    } catch (err) {
      const hit = await caches.match(req, { ignoreSearch: req.mode === "navigate" });
      if (hit) return hit;
      throw err;
    }
  })());
});
