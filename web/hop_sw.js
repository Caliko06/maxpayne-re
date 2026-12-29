// Answers one address, /hop.html, and nothing else (its scope). The host puts Cross-Origin-Opener-Policy on every page; this answer has none, so the
// browser leaves the game's isolated group there and the next page gets a new process (MPHop, web/index.html).
addEventListener('install', e => { e.waitUntil(caches.open('mp-hop').then(c => c.add('/hop.html')).then(() => skipWaiting())); });
addEventListener('fetch', e => {
  if (new URL(e.request.url).pathname !== '/hop.html') return;
  e.respondWith(caches.match('/hop.html').then(async r => r ? new Response(await r.text(), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }) : fetch(e.request)));
});
