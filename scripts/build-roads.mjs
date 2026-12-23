// Turns a raw OpenStreetMap extract (Overpass JSON, "out tags geom") into a small routable graph.
// Usage: node scripts/build-roads.mjs data-raw/osm-mumbai-2026-12-23.json public/mumbai-roads.json
import fs from 'node:fs'
const [, , src, out] = process.argv
const { elements, osm3s } = JSON.parse(fs.readFileSync(src, 'utf8'))
const CLASS = { motorway: 0, trunk: 1, primary: 2, secondary: 3, tertiary: 4 }
const Q = 1e5, key = p => Math.round(p.lat * Q) + ',' + Math.round(p.lon * Q)
const ways = elements.filter(e => e.tags?.highway && e.geometry?.length > 1)
const use = new Map()
for (const w of ways) w.geometry.forEach((p, i) => { const k = key(p); use.set(k, (use.get(k) ?? 0) + (i === 0 || i === w.geometry.length - 1 ? 2 : 1)) })
const hav = (a, b) => { const r = Math.PI / 180, x = (b.lon - a.lon) * r * Math.cos((a.lat + b.lat) / 2 * r), y = (b.lat - a.lat) * r; return Math.hypot(x, y) * 6371000 }
// 1. split ways at junctions
const nodes = new Map(), pos = [], edges = []
const node = p => { const k = key(p); if (!nodes.has(k)) { nodes.set(k, pos.length); pos.push(p) } return nodes.get(k) }
for (const w of ways) {
  const t = w.tags, cls = CLASS[t.highway.replace('_link', '')]
  let g = w.geometry, one = t.oneway === 'yes' || t.oneway === '1' || t.junction === 'roundabout' || t.junction === 'circular' || (t.highway === 'motorway' && t.oneway !== 'no')
  if (t.oneway === '-1') { g = [...g].reverse(); one = true }
  let seg = [g[0]]
  for (let i = 1; i < g.length; i++) {
    seg.push(g[i])
    if (use.get(key(g[i])) > 1 || i === g.length - 1) {
      const a = node(seg[0]), b = node(g[i]); let len = 0
      for (let j = 1; j < seg.length; j++) len += hav(seg[j - 1], seg[j])
      if (a !== b) edges.push({ a, b, cls, link: t.highway.endsWith('_link') ? 1 : 0, one: one ? 1 : 0, len, pts: seg, tunnel: t.tunnel && t.tunnel !== 'no' ? 1 : 0, name: t.name ?? '' })
      seg = [g[i]]
    }
  }
}
// 2. keep the largest strongly connected part, so every place can be reached and left
const N = pos.length, fwd = Array.from({ length: N }, () => []), rev = Array.from({ length: N }, () => [])
for (const e of edges) { fwd[e.a].push(e.b); rev[e.b].push(e.a); if (!e.one) { fwd[e.b].push(e.a); rev[e.a].push(e.b) } }
const reach = (adj, s) => { const seen = new Uint8Array(N); seen[s] = 1; const q = [s]; while (q.length) for (const v of adj[q.pop()]) if (!seen[v]) { seen[v] = 1; q.push(v) } return seen }
let best = null, bestN = 0
for (const s of fwd.map((a, i) => [a.length, i]).sort((x, y) => y[0] - x[0]).slice(0, 25).map(x => x[1])) {
  const f = reach(fwd, s), b = reach(rev, s); let n = 0; const both = f.map((x, i) => { const v = x & b[i]; n += v; return v }); if (n > bestN) { best = both; bestN = n }
}
let E = edges.filter(e => best[e.a] && best[e.b])
// 3. merge chains of degree-2 nodes with the same class
const inc = new Map(); const add = (n, e) => (inc.get(n) ?? inc.set(n, new Set()).get(n)).add(e)
E.forEach(e => { add(e.a, e); add(e.b, e) })
for (const [n, s] of inc) {
  if (s.size !== 2) continue
  let [x, y] = s; if (x.cls !== y.cls || x.link !== y.link || x.one !== y.one || x.tunnel !== y.tunnel) continue
  if (x.one) { if (x.a === n) [x, y] = [y, x]; if (x.b !== n || y.a !== n) continue }
  const px = x.b === n ? x.pts : [...x.pts].reverse(), py = y.a === n ? y.pts : [...y.pts].reverse()
  const a = x.b === n ? x.a : x.b, b = y.a === n ? y.b : y.a
  if (a === b || a === n || b === n) continue
  const m = { ...x, a, b, len: x.len + y.len, pts: [...px, ...py.slice(1)], name: x.len >= y.len ? x.name || y.name : y.name || x.name }
  inc.get(a).delete(x); inc.get(b).delete(y); inc.get(a).add(m); inc.get(b).add(m); s.clear()
}
E = [...new Set([...inc.values()].flatMap(s => [...s]))]
// 4. simplify the drawn shape (about 8 m tolerance); lengths keep the original value
const simp = (p, tol) => { if (p.length < 3) return p; const a = p[0], b = p.at(-1), kx = Math.cos(a.lat * Math.PI / 180); let mi = 0, md = 0
  const dx = (b.lon - a.lon) * kx, dy = b.lat - a.lat, L = dx * dx + dy * dy || 1e-18
  for (let i = 1; i < p.length - 1; i++) { const px = (p[i].lon - a.lon) * kx, py = p[i].lat - a.lat, t = Math.max(0, Math.min(1, (px * dx + py * dy) / L)), d = Math.hypot(px - t * dx, py - t * dy); if (d > md) { md = d; mi = i } }
  return md < tol ? [a, b] : [...simp(p.slice(0, mi + 1), tol).slice(0, -1), ...simp(p.slice(mi), tol)] }
const id = new Map(), P = [], names = [''], nameId = new Map([['', 0]])
const nid = n => { if (!id.has(n)) { id.set(n, id.size); P.push(Math.round(pos[n].lat * Q), Math.round(pos[n].lon * Q)) } return id.get(n) }
const outE = E.map(e => { if (!nameId.has(e.name)) { nameId.set(e.name, names.length); names.push(e.name) }
  const mid = simp(e.pts, 7e-5).slice(1, -1).flatMap(p => [Math.round(p.lat * Q), Math.round(p.lon * Q)])
  let pl = Math.round(pos[e.a].lat * Q), pn = Math.round(pos[e.a].lon * Q); const d = []
  for (let i = 0; i < mid.length; i += 2) { d.push(mid[i] - pl, mid[i + 1] - pn); pl = mid[i]; pn = mid[i + 1] }
  return [nid(e.a), nid(e.b), e.cls | e.link << 3 | e.one << 4 | e.tunnel << 5, Math.round(e.len), nameId.get(e.name), ...d] })
const coast = elements.filter(e => e.tags?.natural === 'coastline').map(w => simp(w.geometry, 1.5e-4).flatMap(p => [Math.round(p.lat * Q), Math.round(p.lon * Q)]))
fs.writeFileSync(out, JSON.stringify({ source: 'OpenStreetMap contributors, ODbL', extracted: osm3s.timestamp_osm_base, q: Q, nodes: P, edges: outE, names, coast }))
console.log({ ways: ways.length, rawNodes: N, scc: bestN, nodes: P.length / 2, edges: outE.length, km: Math.round(E.reduce((s, e) => s + e.len, 0) / 1000), coast: coast.length, tunnels: E.filter(e => e.tunnel).length, KB: Math.round(fs.statSync(out).size / 1024) })
