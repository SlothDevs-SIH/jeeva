import type { Conditions, Flood, RawRoads } from './types.ts'
import { P } from './params.ts'

export interface Tree { min: Float64Array; via: Int32Array }
export interface Leg { edge: number; pts: [number, number][]; min: number; flooded: boolean; tunnel: boolean; name: string; to: number }
export interface Route { legs: Leg[]; minutes: number; km: number; flooded: string[]; tunnels: number }

const RAD = Math.PI / 180
export const metres = (a: [number, number], b: [number, number]) =>
  Math.hypot((b[1] - a[1]) * RAD * Math.cos(((a[0] + b[0]) / 2) * RAD), (b[0] - a[0]) * RAD) * 6371000

function segDist(p: [number, number], a: [number, number], b: [number, number]) {
  const k = Math.cos(p[0] * RAD) * 111320, m = 110570
  const ax = (a[1] - p[1]) * k, ay = (a[0] - p[0]) * m, dx = (b[1] - a[1]) * k, dy = (b[0] - a[0]) * m
  const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)))
  return Math.hypot(ax + t * dx, ay + t * dy)
}

/** Real Mumbai roads (OpenStreetMap), small enough to route on a phone with no signal. */
export class Roads {
  readonly n: number
  readonly lat: Float64Array; readonly lng: Float64Array
  readonly a: Int32Array; readonly b: Int32Array; readonly cls: Uint8Array; readonly len: Float64Array
  readonly link: Uint8Array; readonly one: Uint8Array; readonly tunnel: Uint8Array
  readonly flood: (string | null)[]
  readonly raw: RawRoads
  private outHead: Int32Array; private outArc: Int32Array; private inHead: Int32Array; private inArc: Int32Array

  constructor(raw: RawRoads, floods: Flood[]) {
    this.raw = raw
    const n = (this.n = raw.nodes.length / 2), m = raw.edges.length
    this.lat = Float64Array.from({ length: n }, (_, i) => raw.nodes[i * 2] / raw.q)
    this.lng = Float64Array.from({ length: n }, (_, i) => raw.nodes[i * 2 + 1] / raw.q)
    this.a = new Int32Array(m); this.b = new Int32Array(m); this.cls = new Uint8Array(m); this.len = new Float64Array(m)
    this.link = new Uint8Array(m); this.one = new Uint8Array(m); this.tunnel = new Uint8Array(m); this.flood = Array(m).fill(null)
    raw.edges.forEach((e, i) => {
      this.a[i] = e[0]; this.b[i] = e[1]; this.cls[i] = e[2] & 7; this.link[i] = (e[2] >> 3) & 1; this.one[i] = (e[2] >> 4) & 1; this.tunnel[i] = (e[2] >> 5) & 1; this.len[i] = e[3]
      const pts = this.shape(i)
      for (const f of floods) for (let j = 1; j < pts.length; j++) if (segDist([f.lat, f.lng], pts[j - 1], pts[j]) < f.radiusM) { this.flood[i] = f.name; break }
    })
    // arc = edge * 2 + (1 when driven b to a)
    const build = (end: (arc: number) => number) => {
      const head = new Int32Array(n + 1), arcs: number[] = []
      for (let i = 0; i < m; i++) { arcs.push(i * 2); if (!this.one[i]) arcs.push(i * 2 + 1) }
      for (const x of arcs) head[end(x) + 1]++
      for (let i = 0; i < n; i++) head[i + 1] += head[i]
      const at = head.slice(), out = new Int32Array(arcs.length)
      for (const x of arcs) out[at[end(x)]++] = x
      return [head, out]
    }
    ;[this.outHead, this.outArc] = build(x => this.tail(x))
    ;[this.inHead, this.inArc] = build(x => this.headOf(x))
  }
  tail(arc: number) { return arc & 1 ? this.b[arc >> 1] : this.a[arc >> 1] }
  headOf(arc: number) { return arc & 1 ? this.a[arc >> 1] : this.b[arc >> 1] }
  shape(i: number): [number, number][] {
    const e = this.raw.edges[i], q = this.raw.q
    let la = this.raw.nodes[e[0] * 2], ln = this.raw.nodes[e[0] * 2 + 1]
    const out: [number, number][] = [[la / q, ln / q]]
    for (let j = 5; j < e.length; j += 2) { la += e[j]; ln += e[j + 1]; out.push([la / q, ln / q]) }
    out.push([this.raw.nodes[e[1] * 2] / q, this.raw.nodes[e[1] * 2 + 1] / q])
    return out
  }
  nearest(lat: number, lng: number) {
    let best = 0, bd = Infinity; const k = Math.cos(lat * RAD)
    for (let i = 0; i < this.n; i++) { const dy = this.lat[i] - lat, dx = (this.lng[i] - lng) * k, d = dx * dx + dy * dy; if (d < bd) { bd = d; best = i } }
    return best
  }
  edgeMin(i: number, c: Conditions) {
    const kmh = P.freeKmh[this.cls[i]] * (this.link[i] ? P.linkFactor : 1) * P.hour[((Math.floor(c.hour) % 24) + 24) % 24] * (c.rain ? P.rainFactor : 1)
    return (this.len[i] / 1000 / kmh) * 60 * (c.rain && this.flood[i] ? P.floodSlowdown : 1)
  }
  /** Dijkstra. dir 'to' gives minutes from every junction TO root; 'from' gives minutes from root to every junction. */
  tree(root: number, c: Conditions, dir: 'to' | 'from'): Tree {
    const min = new Float64Array(this.n).fill(Infinity), via = new Int32Array(this.n).fill(-1)
    const head = dir === 'to' ? this.inHead : this.outHead, arcs = dir === 'to' ? this.inArc : this.outArc
    const hk: number[] = [0], hv: number[] = [root]; min[root] = 0
    while (hk.length) {
      const k = hk[0], v = hv[0], lk = hk.pop()!, lv = hv.pop()!
      if (hk.length) { let i = 0; for (;;) { let j = i * 2 + 1; if (j >= hk.length) break; if (j + 1 < hk.length && hk[j + 1] < hk[j]) j++; if (hk[j] >= lk) break; hk[i] = hk[j]; hv[i] = hv[j]; i = j } hk[i] = lk; hv[i] = lv }
      if (k > min[v]) continue
      for (let x = head[v]; x < head[v + 1]; x++) {
        const arc = arcs[x], w = dir === 'to' ? this.tail(arc) : this.headOf(arc), d = k + this.edgeMin(arc >> 1, c)
        if (d < min[w]) { min[w] = d; via[w] = arc; let i = hk.length; hk.push(d); hv.push(w); while (i) { const p = (i - 1) >> 1; if (hk[p] <= d) break; hk[i] = hk[p]; hv[i] = hv[p]; i = p } hk[i] = d; hv[i] = w }
      }
    }
    return { min, via }
  }
  /** Follow a 'to' tree from a junction to its root. */
  route(from: number, to: Tree, c: Conditions): Route {
    const legs: Leg[] = []; let v = from, km = 0, tunnels = 0; const flooded = new Set<string>()
    while (to.via[v] >= 0) {
      const arc = to.via[v], i = arc >> 1, pts = this.shape(i); if (arc & 1) pts.reverse()
      const wet = c.rain && !!this.flood[i]; if (wet) flooded.add(this.flood[i]!); if (this.tunnel[i]) tunnels++
      km += this.len[i] / 1000; v = this.headOf(arc)
      legs.push({ edge: i, pts, min: this.edgeMin(i, c), flooded: wet, tunnel: !!this.tunnel[i], name: this.raw.names[this.raw.edges[i][4]], to: v })
    }
    return { legs, minutes: to.min[from], km, flooded: [...flooded], tunnels }
  }
}

/** Where the ambulance is after driving `min` minutes of a route. */
export function along(route: { legs: Pick<Leg, 'pts' | 'min' | 'tunnel'>[] }, min: number): { pos: [number, number]; leg: number; heading: number; inTunnel: boolean } {
  let t = Math.max(0, min)
  for (let i = 0; i < route.legs.length; i++) {
    const l = route.legs[i]
    if (t <= l.min || i === route.legs.length - 1) {
      const f = l.min ? Math.min(1, t / l.min) : 1, seg = l.pts.slice(1).map((p, j) => metres(l.pts[j], p)); let d = f * seg.reduce((a, b) => a + b, 0)
      for (let j = 0; j < seg.length; j++) {
        if (d <= seg[j] || j === seg.length - 1) {
          const a = l.pts[j], b = l.pts[j + 1], r = seg[j] ? Math.min(1, d / seg[j]) : 1
          return { pos: [a[0] + (b[0] - a[0]) * r, a[1] + (b[1] - a[1]) * r], leg: i, heading: Math.atan2((b[1] - a[1]) * Math.cos(a[0] * RAD), b[0] - a[0]) / RAD, inTunnel: l.tunnel }
        }
        d -= seg[j]
      }
    }
    t -= l.min
  }
  return { pos: [0, 0], leg: -1, heading: 0, inTunnel: false }
}

/** Minutes from any junction to any hospital, worked out once per hour/rain setting and reused. */
export class Reach {
  readonly roads: Roads; readonly nodes: Record<string, number> = {}
  private cache = new Map<string, Record<string, Tree>>()
  constructor(roads: Roads, spots: { id: string; lat: number; lng: number }[]) { this.roads = roads; for (const s of spots) this.nodes[s.id] = roads.nearest(s.lat, s.lng) }
  trees(c: Conditions) {
    const k = Math.floor(c.hour) + (c.rain ? 'r' : ''); let t = this.cache.get(k)
    if (!t) { t = {}; for (const id in this.nodes) t[id] = this.roads.tree(this.nodes[id], c, 'to'); this.cache.set(k, t); if (this.cache.size > 6) this.cache.delete(this.cache.keys().next().value!) }
    return t
  }
  minutes(from: number, id: string, c: Conditions) { return this.trees(c)[id].min[from] }
  between(a: string, b: string, c: Conditions) { return this.trees(c)[b].min[this.nodes[a]] }
}
