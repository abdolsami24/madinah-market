/* Madinah Market service worker.
   - Static assets (icons, manifest, images): cache-first.
   - Storefront page navigations: network-first, falling back to the
     cached home page so the menu shell still opens offline. Only the
     real home page is ever cached under "/".
   - Staff / driver surfaces (/kitchen, /admin, /kiosk, /display,
     /d/<token>) are NEVER intercepted: live boards and panels always
     come from the network, and their HTML is never put in the shared
     cache (v2 cached any navigated page under "/", which could serve
     the wrong page offline).
   - API calls are never cached (orders must always be live). */

const CACHE = "madinah-v3"; // v3 (2026-11-30): app surfaces network-only; per-surface PWA manifests (kitchen/admin)
const CORE = ["/", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon-512.png"];
const NETWORK_ONLY_PREFIXES = ["/kitchen", "/admin", "/kiosk", "/display", "/d/"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(CORE)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET") return;
  if (url.pathname.startsWith("/api/")) return; // always live
  if (NETWORK_ONLY_PREFIXES.some((p) => url.pathname.startsWith(p))) return; // always live

  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (url.pathname === "/") {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put("/", copy));
          }
          return res;
        })
        .catch(() => caches.match("/"))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then(
      (cached) =>
        cached ||
        fetch(event.request).then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
          return res;
        })
    )
  );
});
