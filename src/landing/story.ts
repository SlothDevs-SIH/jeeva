import { CITY } from '../engine/city.ts'
import { Network } from '../engine/network.ts'
import { P } from '../engine/params.ts'
import type { Reach, Roads, Route, Tree } from '../engine/roads.ts'
import { rng } from '../engine/sim.ts'

export interface Stop { id: string; name: string; route: Route; leaves: number; arrives: number; treats: boolean }
export interface Story { place: string; at: [number, number]; wave: Tree; old: Stop[]; oldTotal: number; jeeva: { route: Route; id: string; name: string; doctorAt: number; total: number; asks: { id: string; name: string; state: string; at: number }[] } }
const CONDITIONS = { hour: 18, rain: false }

/** Both halves of the scroll story come out of the same engine as the app. No number on the page is typed by hand. */
export function buildStory(roads: Roads, reach: Reach): Story {
  const place = CITY.places.find(p => p.id === 'sion')!, from = roads.nearest(place.lat, place.lng)
  const old: Stop[] = []; let node = from, t = 0
  for (const tried = new Set<string>(); ;) {
    const h = CITY.hospitals.filter(h => h.can.includes('stroke') && !tried.has(h.id)).sort((a, b) => reach.minutes(node, a.id, CONDITIONS) - reach.minutes(node, b.id, CONDITIONS))[0]; if (!h) break
    const route = roads.route(node, reach.trees(CONDITIONS)[h.id], CONDITIONS), treats = h.manner.answer === 'yes' && h.manner.keeps
    old.push({ id: h.id, name: h.name, route, leaves: t, arrives: t + route.minutes, treats }); t += route.minutes; if (treats) break
    tried.add(h.id); node = reach.nodes[h.id]; t += P.handoverMin
  }
  const net = new Network(CITY, roads, { reach, random: rng(3) }); net.conditions = CONDITIONS
  const { code } = net.run('create', { kind: 'ambulance', need: 'stroke', age: 'Adult', place: place.id }) as { code: string }
  const first = net.case(code).route!; let doctorAt = 0
  for (let i = 0; i < 4000 && !net.case(code).arrived; i++) { net.tick(0.05); const v = net.crewView(code); if (v.advice?.take) { doctorAt = net.clock; net.run('confirm', { code, hospital: v.advice.id }) } }
  const c = net.case(code)
  return { place: place.label, at: [roads.lat[from], roads.lng[from]], wave: roads.tree(from, CONDITIONS, 'from'), old, oldTotal: t,
    jeeva: { route: c.route!.legs.length === first.legs.length ? c.route! : first, id: c.confirmed!, name: net.hospital(c.confirmed!).name, doctorAt, total: net.clock, asks: c.asks.map(a => ({ id: a.id, name: net.hospital(a.id).name, state: a.id === c.confirmed ? 'yes' : a.state, at: a.answeredAt ?? doctorAt })) } }
}
export const points = (r: Route) => r.legs.flatMap((l, i) => (i ? l.pts.slice(1) : l.pts))
