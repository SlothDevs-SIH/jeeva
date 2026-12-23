import { Refused } from '../src/engine/network.ts'
import { P } from '../src/engine/params.ts'
import { rng } from '../src/engine/sim.ts'
import { metres } from '../src/engine/roads.ts'
import { make, start } from './helpers.ts'
const must = (ok: boolean, why: string, seed: number, step: number) => { if (!ok) throw new Error(`${why} (seed ${seed}, step ${step})`) }
/** Random commands in random order. Whatever happens, these rules must stay true. */
export function chaos(seeds: number[], steps = 150) {
  let accepted = 0, turned = 0, confirmed = 0
  const HOURS = [3, 18]
  for (const s of seeds) {
    const { net } = make(s), x = rng(s * 31), r = (n: number) => Math.floor(x() * n), needs = ['stroke', 'stemi', 'trauma', 'obstetric', 'general']
    for (let i = 0; i < steps; i++) {
      const c = net.cases[r(Math.max(1, net.cases.length))], k = r(12)
      try {
        if (k === 0 || !c) start(net, { need: needs[r(5)], place: net.city.places[r(6)].id })
        else if (k <= 2) { const a = c.asks.find(a => a.state === 'accepted'); if (a) { accepted++; net.run('confirm', { code: c.code, hospital: a.id }); confirmed++ } }
        else if (k <= 4) { const t = r(2) === 0; net.run('outcome', { code: c.code, treated: t }); if (!t) turned++ }
        else if (k === 5) net.run('head', { code: c.code, hospital: net.hospitals[r(16)].id })
        else if (k === 6 && r(4) === 0) net.run('conditions', { hour: HOURS[r(2)], rain: r(2) === 0 })
        else if (k === 7) net.run('report', { hospital: net.hospitals[r(16)].id, beds: r(4), doctorOn: r(3) > 0 })
        else if (k === 8 && r(6) === 0) net.run('cancel', { code: c.code })
        else if (k === 10) { const a = c.asks[r(c.asks.length)]; net.run('answer', { hospital: a.id, code: c.code, say: (['possible', 'accept', 'no', 'withdraw'] as const)[r(4)], doctor: 'Rao', reason: 'No bed free' }) }
        else if (k === 9) net.setPresent(net.hospitals.filter(() => r(4) === 0).map(h => h.id))
      } catch (e) { if (!(e instanceof Refused)) throw e }
      const before = net.cases.map(c => [c, net.crewView(c.code).pos] as const); net.tick(0.01); for (const [c, p] of before) if (net.cases.includes(c) && !c.outcome && !c.arrived) must(metres(p, net.crewView(c.code).pos) < 60, 'the ambulance jumped', s, i)
      net.tick(1 + r(3))
      for (const c of net.cases) {
        const v = net.crewView(c.code)
        must(v.pos[0] > 18.8 && v.pos[0] < 19.4 && v.pos[1] > 72.7 && v.pos[1] < 73.2, 'ambulance left the map', s, i)
        must(new Set(c.asks.map(a => a.id)).size === c.asks.length, 'a hospital was asked twice', s, i)
        must(c.asks.filter(a => ['asked', 'possible'].includes(a.state)).length <= P.lines + 2, 'too many open requests', s, i)
        if (c.arrived && !c.outcome) { const a = c.asks.find(a => a.id === c.heading); must(!!a && a.state !== 'released', 'arrived at a hospital that does not know', s, i) }
        if (c.confirmed) must(!!c.asks.find(a => a.id === c.confirmed)?.doctor, 'confirmed without a named doctor', s, i)
        if (!c.outcome) { must(!c.heading || !c.tried.includes(c.heading), 'sent back to a hospital that refused', s, i); must(!(c.kind === 'ambulance' && !c.arrived) || !!c.heading, 'ambulance with nowhere to go', s, i); must(!c.confirmed || c.heading === c.confirmed, 'driving away from the confirmed hospital', s, i) }
        for (const h of v.ranking) must(Number.isFinite(h.expected) && h.yes >= 0 && h.yes <= 1, 'bad score', s, i)
      }
    }
  }
  return { accepted, confirmed, turned }
}
