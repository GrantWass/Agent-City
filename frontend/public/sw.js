// Minimal service worker: no offline caching yet, just enough to satisfy
// browser install criteria for "Add to Home Screen" on the phone.
self.addEventListener("fetch", () => {});
