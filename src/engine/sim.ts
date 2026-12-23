import type { Answer, CityPack, Conditions, Hospital, Need } from './types.ts'
import type { Reach, Roads } from './roads.ts'
import { P } from './params.ts'
import { rank } from './score.ts'

/** Paired experiment: every policy faces the same patient, same roads and same hidden hospital state. All SIMULATED. */
export interface SimInput { trials: number; seed: number; conditions: Conditions; ready: number; silent: number; broken: number; reports: number; handover: number }
export const SIM_DEFAULT: SimInput = { trials: 1000, seed: 7, conditions: { hour: 18, rain: false }, ready: 0.75, silent: 0.2, broken: 0.08, reports: 0.6, handover: P.handoverMin }
export const POLICIES = ['nearest', 'ranked', 'jeeva'] as const
export type Policy = (typeof POLICIES)[number]
export interface PolicyResult { minutes: number[]; firstTime: number; stops: number; median: number; p90: number; mean: number }
export interface SimResult { input: SimInput; policies: Record<Policy, PolicyResult>; meanSaving: number; low: number; high: number; worse: number; same: number; better: number }

export function rng(seed: number) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }
export const quantile = (sorted: number[], q: number) => { if (!sorted.length) return 0; const i = (sorted.length - 1) * q, a = Math.floor(i); return sorted[a] + (sorted[Math.min(a + 1, sorted.length - 1)] - sorted[a]) * (i - a) }
const NEED_MIX: [Need, number][] = [['stroke', 0.25], ['stemi', 0.3], ['trauma', 0.3], ['obstetric', 0.15]]

interface World { from: number; need: Need; hospitals: Hospital[]; able: Record<string, boolean>; reply: Record<string, { answer: 'yes' | 'no' | 'silent'; minutes: number }> }

function world(r: () => number, city: CityPack, roads: Roads, s: SimInput, latent: Record<string, { ready: number; silent: number }>): World {
  let from = 0; do from = Math.floor(r() * roads.n); while (roads.lat[from] < 18.92 || roads.lat[from] > 19.2 || roads.lng[from] > 72.95)
  let x = r(), need: Need = 'trauma'; for (const [k, p] of NEED_MIX) { if ((x -= p) < 0) { need = k; break } }
  const strain = (r() - 0.5) * 0.5 // a bad night is bad everywhere, so answers are not independent
  const able: World['able'] = {}, reply: World['reply'] = {}
  const hospitals = city.hospitals.map(h => {
    const p = s.ready >= 1 ? 1 : Math.max(0.03, Math.min(0.97, latent[h.id].ready + strain)), now = r() < p, age = -Math.log(1 - r()) * 35
    const then = r() < Math.exp(-age / 60) ? now : r() < p
    const lost = r() < s.broken; able[h.id] = now && !lost
    const u = Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r()), quiet = r() < latent[h.id].silent, minutes = P.answerMedian * Math.exp(0.5 * u)
    reply[h.id] = quiet || minutes > P.answerMin ? { answer: 'silent', minutes: P.answerMin } : { answer: now ? 'yes' : 'no', minutes }
    const history: Answer[] = Array.from({ length: 8 }, (_, i) => { const sil = r() < latent[h.id].silent, yes = r() < latent[h.id].ready; return { daysAgo: i * 2 + 1, answer: sil ? 'silent' as const : yes ? 'yes' as const : 'no' as const, minutes: sil ? null : 5, kept: !sil && yes ? r() >= s.broken : null } })
    return { ...h, history, report: r() < s.reports ? { beds: then ? 1 + Math.floor(r() * 3) : 0, doctorOn: true, ageMin: age } : null }
  })
  return { from, need, hospitals, able, reply }
}

function drive(w: World, reach: Reach, s: SimInput, policy: Policy): { minutes: number; stops: number } {
  let node = w.from, t = 0, stops = 0; const tried = new Set<string>(), no = new Set<string>(), yes = new Set<string>(), asked = new Map<string, number>()
  const list = () => rank({ from: node, need: w.need, conditions: s.conditions, hospitals: w.hospitals, reach, exclude: tried, recentNo: no, handover: s.handover })
  for (;;) {
    let order = list(); if (!order.length) return { minutes: t + 60, stops } // nobody left: a fixed, stated penalty
    if (policy !== 'jeeva') {
      const pick = policy === 'nearest' ? order.reduce((a, b) => (b.drive < a.drive ? b : a)) : order[0]
      t += pick.drive; stops++; if (w.able[pick.id]) return { minutes: t, stops }
      tried.add(pick.id); node = reach.nodes[pick.id]; t += s.handover; continue
    }
    // Jeeva: drive to the best guess at once, keep three requests open, turn only when an answer makes another place better.
    const trees = reach.trees(s.conditions), roads = reach.roads
    let target = order.find(o => yes.has(o.id))?.id ?? order[0].id, into = 0
    for (;;) {
      while ([...asked].filter(([id, at]) => t < at + w.reply[id].minutes).length < P.lines && !yes.size) { const n = order.find(o => !asked.has(o.id) && !tried.has(o.id)); if (!n) break; asked.set(n.id, t) }
      if (yes.has(target)) { t += trees[target].min[node] - into; break } // confirmed: the crew stops listening, as in the product
      const arrive = t - into + trees[target].min[node]
      let ev = Infinity, who = ''; for (const [id, at] of asked) { const e = at + w.reply[id].minutes; if (!tried.has(id) && !no.has(id) && !yes.has(id) && w.reply[id].answer !== 'silent' && e < ev) { ev = e; who = id } }
      const quiet = Math.min(Infinity, ...[...asked].filter(([id, at]) => w.reply[id].answer === 'silent' && at + P.answerMin > t + 1e-9).map(([, at]) => at + P.answerMin))
      if (arrive <= ev && arrive <= quiet) { t = arrive; break }
      const stop = Math.max(t, Math.min(ev, quiet)); into += stop - t; t = stop
      while (trees[target].via[node] >= 0) { const arc = trees[target].via[node], m = roads.edgeMin(arc >> 1, s.conditions); if (into < m) break; into -= m; node = roads.headOf(arc) }
      if (ev <= quiet) (w.reply[who].answer === 'yes' ? yes : no).add(who)
      order = list(); let best = '', cost = Infinity
      for (const o of order) { const p = yes.has(o.id) ? o.kept : no.has(o.id) ? 0.03 : o.success, e = o.drive + (1 - p) * o.redirect; if (e < cost && !(o.beyondCap && !yes.has(o.id))) { cost = e; best = o.id } }
      if (best && best !== target) { const arc = trees[target].via[node]; if (arc >= 0 && into > 0) { t += roads.edgeMin(arc >> 1, s.conditions) - into; node = roads.headOf(arc) } into = 0; target = best }
    }
    stops++; if (w.able[target]) return { minutes: t, stops }
    tried.add(target); yes.delete(target); node = reach.nodes[target]; t += s.handover
  }
}

export function simulate(city: CityPack, roads: Roads, reach: Reach, s: SimInput): SimResult {
  // Hospitals are redrawn for every group of patients, so the range reflects different cities, not one lucky draw.
  const r = rng(s.seed), latent: Record<string, { ready: number; silent: number }> = {}, BLOCK = 20
  const redraw = () => { for (const h of city.hospitals) latent[h.id] = { ready: Math.max(0.05, Math.min(0.95, s.ready + (r() - 0.5) * 0.5)), silent: Math.max(0, Math.min(0.95, s.silent * 2 * r())) } }
  const raw = Object.fromEntries(POLICIES.map(p => [p, { minutes: [] as number[], stops: 0, first: 0 }])) as Record<Policy, { minutes: number[]; stops: number; first: number }>
  for (let i = 0; i < s.trials; i++) { if (i % BLOCK === 0) redraw(); const w = world(r, city, roads, s, latent); for (const p of POLICIES) { const d = drive(w, reach, s, p); raw[p].minutes.push(d.minutes); raw[p].stops += d.stops; if (d.stops === 1) raw[p].first++ } }
  const diff = raw.nearest.minutes.map((m, i) => m - raw.jeeva.minutes[i])
  const policies = Object.fromEntries(POLICIES.map(p => { const o = [...raw[p].minutes].sort((a, b) => a - b); return [p, { minutes: raw[p].minutes, firstTime: raw[p].first / s.trials, stops: raw[p].stops / s.trials, median: quantile(o, 0.5), p90: quantile(o, 0.9), mean: o.reduce((a, b) => a + b, 0) / o.length }] })) as Record<Policy, PolicyResult>
  // Bootstrap over whole groups, because patients in one group share the same hospitals.
  const blocks = Array.from({ length: Math.floor(diff.length / BLOCK) }, (_, k) => diff.slice(k * BLOCK, (k + 1) * BLOCK).reduce((a, b) => a + b, 0) / BLOCK)
  const b = rng(s.seed + 1), means = Array.from({ length: 400 }, () => { let q = 0; for (let i = 0; i < blocks.length; i++) q += blocks[Math.floor(b() * blocks.length)]; return q / blocks.length }).sort((x, y) => x - y)
  return { input: s, policies, meanSaving: policies.nearest.mean - policies.jeeva.mean, low: quantile(means, 0.025), high: quantile(means, 0.975), better: diff.filter(d => d > 0.5).length / s.trials, worse: diff.filter(d => d < -0.5).length / s.trials, same: diff.filter(d => Math.abs(d) <= 0.5).length / s.trials }
}
