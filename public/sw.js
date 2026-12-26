// Keeps the app and the Mumbai road file on the device, so a reload in a tunnel still opens the last plan.
// Bump VERSION when the shell list or the strategy below changes; old caches are deleted on activate.
// One cache per version: a release never mixes its files with the last one's, and the old cache goes whole.
const VERSION = 'v3', NAME = `jeeva-${VERSION}`, SHELL = NAME, ASSETS = NAME, DATA = NAME
const SHELL_FILES = ['./', './icon.svg', './app.webmanifest'], ROADS = './mumbai-roads.json'
// A few small GETs worth showing offline. Live streams, logins and every POST always go to the network, untouched.
const API_CACHE = ['/api/phones']
const put = (name, req, res) => { if (res.ok && res.type === 'basic') { const copy = res.clone(); caches.open(name).then(c => c.put(req, copy)).catch(() => {}) } return res }

self.addEventListener('install', e => { e.waitUntil(caches.open(NAME).then(c => c.addAll([...SHELL_FILES, ROADS])).then(() => self.skipWaiting())) })
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(k => Promise.all(k.filter(n => n.startsWith('jeeva-') && n !== NAME).map(n => caches.delete(n)))).then(() => self.clients.claim())) })
// The page sends the hashed files it actually loaded, so lazy screens (the map) are kept before the first tunnel.
self.addEventListener('message', e => { if (Array.isArray(e.data?.keep)) e.waitUntil(caches.open(ASSETS).then(c => Promise.all(e.data.keep.filter(u => new URL(u).origin === location.origin).map(u => c.match(u).then(hit => hit || c.add(u))))).catch(() => {})) })

self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url); if (r.method !== 'GET' || u.origin !== location.origin) return
  if (u.pathname.includes('/api/')) {
    // Network first, with the last good copy as the fallback. Anything not listed (the streams above all) is not touched.
    if (API_CACHE.some(p => u.pathname.endsWith(p))) e.respondWith(fetch(r).then(res => put(DATA, r, res)).catch(() => caches.match(r).then(hit => hit || Response.error())))
    return
  }
  // Hashed files never change under the same name: cache first.
  if (u.pathname.includes('/assets/')) return e.respondWith(caches.match(r).then(hit => hit || fetch(r).then(res => put(ASSETS, r, res))))
  // The road file is big and changes only with a release: answer from the cache at once, refresh it behind.
  if (/-roads\.json$/.test(u.pathname)) return e.respondWith(caches.match(r).then(hit => { const net = fetch(r).then(res => put(DATA, r, res)); if (hit) { e.waitUntil(net.catch(() => {})); return hit } return net }))
  // Pages and the rest of the shell: network first so a release shows at once, the cached shell with no signal.
  const key = r.mode === 'navigate' ? './' : r
  e.respondWith(fetch(r).then(res => put(SHELL, key, res)).catch(() => caches.match(key).then(hit => hit || Response.error())))
})
