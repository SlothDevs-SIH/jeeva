import { describe, expect, it } from 'vitest'
import { along, metres, Roads } from '../src/engine/roads.ts'
import { MUMBAI } from '../src/engine/mumbai.ts'
import { EVENING, NIGHT, STORM, raw, reach, roads } from './helpers.ts'
const at = (id: string) => { const p = MUMBAI.places.find(x => x.id === id)!; return roads.nearest(p.lat, p.lng) }

describe('routing on real roads', () => {
  it('matches a plain, slow shortest-path check on a small graph', () => {
    // 0 -> 1 -> 3 is 2 km, 0 -> 2 -> 3 is 1.5 km but 2 -> 3 is one way the wrong way
    const g = { source: '', extracted: '', q: 1e5, nodes: [1900000, 7280000, 1901000, 7280000, 1900000, 7281000, 1901000, 7281000], names: [''], coast: [], edges: [[0, 1, 2, 1000, 0], [1, 3, 2, 1000, 0], [0, 2, 2, 750, 0], [3, 2, 2 | 16, 750, 0]] }
    const r = new Roads(g, []), t = r.tree(3, NIGHT, 'to'), out = r.route(0, t, NIGHT)
    expect(out.km).toBeCloseTo(2); expect(r.route(2, t, NIGHT).km).toBeCloseTo(2.75)
    expect(r.tree(3, NIGHT, 'from').min[2]).toBeLessThan(t.min[2])
  })
  it('every hospital can be reached from every junction, in any weather', () => {
    for (const c of [NIGHT, STORM]) for (const t of Object.values(reach.trees(c))) for (let i = 0; i < roads.n; i++) if (!Number.isFinite(t.min[i])) throw new Error('unreachable ' + i)
  })
  it('a route is one unbroken line whose legs add up to the promised time', () => {
    for (const p of MUMBAI.places) for (const h of MUMBAI.hospitals) {
      const r = roads.route(at(p.id), reach.trees(EVENING)[h.id], EVENING)
      expect(r.legs.reduce((s, l) => s + l.min, 0)).toBeCloseTo(r.minutes, 6)
      for (let i = 1; i < r.legs.length; i++) expect(metres(r.legs[i - 1].pts.at(-1)!, r.legs[i].pts[0])).toBeLessThan(1)
    }
  })
  it('is never shorter than the straight line and never drives a one-way road backwards', () => {
    for (const h of MUMBAI.hospitals) {
      const from = at('kurla'), r = roads.route(from, reach.trees(EVENING)[h.id], EVENING), to = reach.nodes[h.id]
      expect(r.km * 1000).toBeGreaterThan(metres([roads.lat[from], roads.lng[from]], [roads.lat[to], roads.lng[to]]) * 0.99)
      let v = from; for (const l of r.legs) { if (roads.one[l.edge]) expect(roads.a[l.edge]).toBe(v); v = l.to }
    }
  })
  it('is slower at the evening peak than at night, and slower again in rain', () => {
    for (const h of MUMBAI.hospitals) { const m = [NIGHT, EVENING, STORM].map(c => reach.minutes(at('dadar'), h.id, c)); expect(m[0]).toBeLessThan(m[1]); expect(m[1]).toBeLessThan(m[2]) }
  })
  it('cross-city speeds stay near the published Mumbai figures', () => {
    const r = (c: typeof NIGHT) => { const x = roads.route(at('dadar'), reach.trees(c)['lighthouse'], c); return x.km / (x.minutes / 60) }
    expect(r(NIGHT)).toBeGreaterThan(38); expect(r(NIGHT)).toBeLessThan(52); expect(r(EVENING)).toBeGreaterThan(18); expect(r(EVENING)).toBeLessThan(27)
  })
  it('avoids waterlogged roads when it rains', () => {
    let dry = 0, wet = 0
    for (const p of MUMBAI.places) for (const h of MUMBAI.hospitals) { dry += roads.route(at(p.id), reach.trees(EVENING)[h.id], EVENING).legs.filter(l => roads.flood[l.edge]).length; wet += roads.route(at(p.id), reach.trees(STORM)[h.id], STORM).legs.filter(l => l.flooded).length }
    expect(dry).toBeGreaterThan(50); expect(wet).toBeLessThan(dry / 4)
  })
  it('places the ambulance at the start, on the way and at the end', () => {
    const r = roads.route(at('dadar'), reach.trees(EVENING)['tidewater'], EVENING)
    expect(metres(along(r, 0).pos, r.legs[0].pts[0])).toBeLessThan(1); expect(metres(along(r, 999).pos, r.legs.at(-1)!.pts.at(-1)!)).toBeLessThan(1)
    let last = along(r, 0).pos; for (let t = 0; t <= r.minutes; t += 0.05) { const p = along(r, t).pos; expect(metres(last, p)).toBeLessThan(120); last = p }
  })
  it('names every road in the file safely', () => { expect(raw.names.every((n: string) => typeof n === 'string')).toBe(true); expect(raw.source).toMatch(/OpenStreetMap/) })
})
