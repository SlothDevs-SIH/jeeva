// Keeps the app and the Mumbai road file on the device, so a reload in a tunnel still opens the last plan.
const NAME = 'jeeva-v2'
self.addEventListener('install', e => { e.waitUntil(caches.open(NAME).then(c => c.addAll(['./', './mumbai-roads.json', './icon.svg', './app.webmanifest'])).then(() => self.skipWaiting())) })
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(k => Promise.all(k.filter(n => n !== NAME).map(n => caches.delete(n)))).then(() => self.clients.claim())) })
self.addEventListener('message', e => { if (e.data?.keep) e.waitUntil(caches.open(NAME).then(c => Promise.all(e.data.keep.map(u => c.match(u).then(hit => hit || c.add(u)))).catch(() => {}))) })
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url); if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.includes('/api/')) return
  if (u.pathname.includes('/assets/')) e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request).then(r => { if (r.ok) { const copy = r.clone(); caches.open(NAME).then(c => c.put(e.request, copy)) } return r })))
  else e.respondWith(fetch(e.request).then(r => { if (r.ok) { const copy = r.clone(); caches.open(NAME).then(c => c.put(e.request.mode === 'navigate' ? './' : e.request, copy)) } return r }).catch(() => caches.match(e.request.mode === 'navigate' ? './' : e.request).then(hit => hit || Response.error())))
})
