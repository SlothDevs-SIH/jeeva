import type { Answer, CityPack, Conditions, Hospital, Need } from './types.ts'
import type { Reach } from './roads.ts'
import { P } from './params.ts'
import { rank } from './score.ts'
import { rng, quantile } from './sim.ts'

/**
 * Digital twin, rung one of the ladder: a discrete-event SIMULATION on invented hospitals and real roads.
 * Time jumps from event to event (patient appears, asks placed, answer arrives, ambulance arrives, bed fills and frees,
 * turned away and asked again). Beds are a real stock per hospital, filled by walk-ins and ambulances and freed after a stay.
 * Every number it produces is SIMULATED and must be validated against what really happened before anyone trusts it.
 */

export type TwinPolicy = 'nearest' | 'jeeva'
export interface TwinInput {
  seed: number
  /** Simulated window. Conditions are held fixed for the window so road trees are worked out once (see limits). */
  hours: number; patientsPerHour: number; conditions: Conditions
  policy: TwinPolicy; lines: number
  /** ICU closure: these hospitals are gone from the city for the run. */
  closed: string[]
  /** Beds per hospital that take emergency ambulances. Missing ids use defaultCapacity. 0 means open but always full. */
  capacity?: Record<string, number>
  /** Share of beds walk-ins keep busy on their own, and mean minutes a bed stays taken. Assumptions. */
  occupancy: number; stayMin: number
  /** Base silence and broken-promise rates; hospitals whose manner is silent or not keeping get worse ones. */
  silent: number; broken: number
  reportEvery: number; handover: number
  trace?: boolean
}
export const TWIN_DEFAULT: TwinInput = { seed: 1, hours: 24, patientsPerHour: 3, conditions: { hour: 18, rain: false }, policy: 'jeeva', lines: P.lines, closed: [], occupancy: 0.6, stayMin: 360, silent: 0.15, broken: 0.05, reportEvery: 60, handover: P.handoverMin }
/** Invented: a couple of beds plus whatever the pack's last report said was free. */
export const defaultCapacity = (h: Hospital) => 2 + (h.report?.beds ?? 1)
const NEED_MIX: [Need, number][] = [['stroke', 0.25], ['stemi', 0.3], ['trauma', 0.3], ['obstetric', 0.15]] // same mix as sim.ts
const NO_ONE_LEFT = 60 // stated penalty when no capable hospital is left, as in sim.ts

export type EventKind = 'appear' | 'ask' | 'answer' | 'timeout' | 'arrive' | 'reask' | 'walkin' | 'free' | 'report'
interface Ev { t: number; seq: number; kind: EventKind; p: number; h: string; round: number; leg: number; x: number }
export interface TraceEvent { t: number; kind: EventKind; patient: number; hospital: string }
export interface PatientOut { t0: number; need: Need; minutes: number; drive: number; stops: number; asks: number; hospital: string | null }
export interface TwinResult {
  input: TwinInput; patients: PatientOut[]
  median: number; p90: number; mean: number; firstTime: number; turnedAway: number; asksPerPatient: number; walkinsLost: number
  admitted: Record<string, number>; trace: TraceEvent[]
}

/** Min-heap on (time, insertion order). The order breaks ties, so equal times always resolve the same way. */
export class EventQueue<T extends { t: number; seq: number }> {
  private a: T[] = []
  get size() { return this.a.length }
  private less(x: T, y: T) { return x.t < y.t || (x.t === y.t && x.seq < y.seq) }
  push(e: T) { const a = this.a; let i = a.length; a.push(e); while (i) { const p = (i - 1) >> 1; if (!this.less(e, a[p])) break; a[i] = a[p]; i = p } a[i] = e }
  pop(): T | undefined {
    const a = this.a, top = a[0], last = a.pop(); if (!a.length || !last) return top
    let i = 0; for (;;) { let j = i * 2 + 1; if (j >= a.length) break; if (j + 1 < a.length && this.less(a[j + 1], a[j])) j++; if (!this.less(a[j], last)) break; a[i] = a[j]; i = j }
    a[i] = last; return top
  }
}

/**
 * Common random numbers: each patient, each patient-hospital pair and each hospital's walk-ins get their own stream from the seed.
 * Two scenarios with the same seed then face the same patients and the same hospital moods, so their difference is the policy, not luck.
 */
const stream = (...k: number[]) => { let h = 0x9e3779b9; for (const x of k) { h = Math.imul(h ^ (x >>> 0), 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16 } return rng(h) }
const expo = (r: () => number, mean: number) => -Math.log(1 - r()) * mean

interface Mood { minutes: number; silent: boolean; doctor: boolean; broken: boolean }
interface Pt {
  i: number; t0: number; need: Need; from: number; legStart: number; target: string | null; leg: number; round: number
  tried: Set<string>; no: Set<string>; asked: Map<string, 'open' | 'yes' | 'no' | 'silent' | 'released'>; confirmed: string | null; yesEntry: number
  asks: number; stops: number; drive: number; done: boolean; end: number; hospital: string | null; mood: Map<string, Mood>
}

export function runTwin(city: CityPack, reach: Reach, input: Partial<TwinInput> = {}): TwinResult {
  const s: TwinInput = { ...TWIN_DEFAULT, ...input }, c = s.conditions, roads = reach.roads, trees = reach.trees(c)
  const hs = city.hospitals.filter(h => !s.closed.includes(h.id)), idx = new Map(city.hospitals.map((h, i) => [h.id, i]))
  const cap: Record<string, number> = {}, occ: Record<string, number> = {}, held: Record<string, number> = {}, inbound: Record<string, number> = {}, admitted: Record<string, number> = {}
  const rep: Record<string, { beds: number; at: number } | null> = {}, live: { t: number; h: string; answer: Answer['answer']; kept: boolean | null }[] = []
  const q = new EventQueue<Ev>(), trace: TraceEvent[] = [], end = s.hours * 60; let seq = 0, walkinsLost = 0
  const push = (t: number, kind: EventKind, p = -1, h = '', round = 0, leg = 0, x = 0) => q.push({ t, seq: seq++, kind, p, h, round, leg, x })
  const free = (h: string) => cap[h] - occ[h] - held[h]

  // Hospitals: capacity, beds already taken at the start (each with a memoryless remaining stay), walk-ins, reports.
  for (const h of hs) {
    const r = stream(s.seed, 1, idx.get(h.id)!); cap[h.id] = s.capacity?.[h.id] ?? defaultCapacity(h); occ[h.id] = held[h.id] = inbound[h.id] = admitted[h.id] = 0
    for (let b = 0; b < cap[h.id]; b++) if (r() < s.occupancy) { occ[h.id]++; push(expo(r, s.stayMin), 'free', -1, h.id) }
    const rate = (s.occupancy * cap[h.id]) / s.stayMin // walk-ins alone hold about `occupancy` of the beds
    if (rate > 0) for (let t = expo(r, 1 / rate); t < end; t += expo(r, 1 / rate)) push(t, 'walkin', -1, h.id, 0, 0, expo(r, s.stayMin)) // stay drawn now, so it is the same in every scenario
    // hospitals with no report in the pack never report here either; the rest report on a fixed beat from a random phase
    rep[h.id] = h.report ? { beds: Math.max(0, cap[h.id] - occ[h.id]), at: -r() * s.reportEvery } : null
    if (h.report) for (let t = rep[h.id]!.at + s.reportEvery; t < end; t += s.reportEvery) push(t, 'report', -1, h.id)
  }

  // Patients: arrival times, place and need from their own stream. Places are junctions inside the hospitals' box that can reach one.
  const lat = hs.map(h => h.lat), lng = hs.map(h => h.lng), box = [Math.min(...lat), Math.max(...lat), Math.min(...lng), Math.max(...lng)]
  const pts: Pt[] = []
  for (let t = expo(stream(s.seed, 2), 60 / s.patientsPerHour), i = 0; t < end; t += expo(stream(s.seed, 3, i), 60 / s.patientsPerHour), i++) {
    const r = stream(s.seed, 4, i); let from = 0
    do from = Math.floor(r() * roads.n); while (roads.lat[from] < box[0] || roads.lat[from] > box[1] || roads.lng[from] < box[2] || roads.lng[from] > box[3] || !hs.some(h => trees[h.id].min[from] < Infinity))
    let x = r(), need: Need = 'trauma'; for (const [k, p] of NEED_MIX) if ((x -= p) < 0) { need = k; break }
    pts.push({ i, t0: t, need, from, legStart: t, target: null, leg: 0, round: 0, tried: new Set(), no: new Set(), asked: new Map(), confirmed: null, yesEntry: -1, asks: 0, stops: 0, drive: 0, done: false, end: 0, hospital: null, mood: new Map() })
    push(t, 'appear', i)
  }
  const mood = (p: Pt, h: Hospital): Mood => {
    let m = p.mood.get(h.id); if (m) return m
    const r = stream(s.seed, 5, p.i, idx.get(h.id)!), u = Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r())
    m = { minutes: P.answerMedian * Math.exp(0.5 * u), silent: r() < (h.manner.answer === 'silent' ? 0.5 : s.silent), doctor: r() < (h.manner.answer === 'no' ? 0.7 : 0.95), broken: r() < (h.manner.keeps ? s.broken : 0.3) }
    p.mood.set(h.id, m); return m
  }
  const byId = new Map(hs.map(h => [h.id, h]))

  // What the network knows right now: the pack's past plus today's answers, and each hospital's last report.
  const known = (t: number): Hospital[] => hs.map(h => ({ ...h,
    history: [...h.history.map(a => ({ ...a, daysAgo: a.daysAgo + t / 1440 })), ...live.filter(l => l.h === h.id).map(l => ({ daysAgo: (t - l.t) / 1440, answer: l.answer, minutes: null, kept: l.kept }))],
    report: rep[h.id] ? { beds: rep[h.id]!.beds, doctorOn: true, ageMin: t - rep[h.id]!.at } : null }))
  const order = (p: Pt, t: number, node: number) => rank({ from: node, need: p.need, conditions: c, hospitals: known(t), reach, inbound, recentNo: p.no, exclude: p.tried, handover: s.handover })

  /** Where the ambulance is at t: it finishes the road it is on, so a turn happens at the next junction (as in sim.ts). */
  const where = (p: Pt, t: number) => {
    if (!p.target) return { node: p.from, t }
    const tree = trees[p.target]; let node = p.from, clock = p.legStart
    while (tree.via[node] >= 0 && clock < t) { const arc = tree.via[node]; clock += roads.edgeMin(arc >> 1, c); node = roads.headOf(arc) }
    return { node, t: Math.max(t, clock) }
  }
  const head = (p: Pt, t: number, h: string) => {
    if (p.target === h) return
    const w = where(p, t); p.drive += w.t - p.legStart; p.from = w.node; p.legStart = w.t; p.target = h; p.leg++
    push(w.t + trees[h].min[w.node], 'arrive', p.i, h, p.round, p.leg)
  }
  const finish = (p: Pt, t: number, h: string | null) => { p.done = true; p.end = t; p.hospital = h; for (const [id, st] of p.asked) if (st === 'open') p.asked.set(id, 'released') }
  const fill = (p: Pt, t: number, list = order(p, t, where(p, t).node)) => {
    if (s.policy !== 'jeeva' || p.confirmed) return
    let open = [...p.asked.values()].filter(v => v === 'open').length
    for (const o of list) { if (open >= s.lines) break; if (p.asked.has(o.id) || o.beyondCap) continue; p.asked.set(o.id, 'open'); p.asks++; open++; push(t, 'ask', p.i, o.id, p.round) }
  }
  const begin = (p: Pt, t: number) => {
    const list = order(p, t, p.from)
    if (!list.length) return finish(p, t + NO_ONE_LEFT, null)
    p.legStart = t; p.target = null
    head(p, t, s.policy === 'nearest' ? list.reduce((a, b) => (b.drive < a.drive ? b : a)).id : list[0].id)
    fill(p, t, list)
  }

  for (let e = q.pop(); e; e = q.pop()) {
    const p = pts[e.p], t = e.t
    if (p && (p.done || e.round !== p.round)) continue // a released ask or an old round: nothing happens
    if (e.kind === 'arrive' && e.leg !== p.leg) continue // the ambulance turned off this route
    if (s.trace) trace.push({ t, kind: e.kind, patient: e.p, hospital: e.h })
    switch (e.kind) {
      case 'free': occ[e.h]--; break
      case 'walkin': if (free(e.h) > 0) { occ[e.h]++; push(t + e.x, 'free', -1, e.h) } else walkinsLost++; break
      case 'report': rep[e.h] = { beds: Math.max(0, cap[e.h] - occ[e.h]), at: t }; break
      case 'appear': case 'reask': begin(p, t); break
      case 'ask': { const m = mood(p, byId.get(e.h)!); if (m.silent || m.minutes > P.answerMin) push(t + P.answerMin, 'timeout', p.i, e.h, p.round); else push(t + m.minutes, 'answer', p.i, e.h, p.round); break }
      case 'timeout': if (p.asked.get(e.h) === 'open') { p.asked.set(e.h, 'silent'); live.push({ t, h: e.h, answer: 'silent', kept: null }); fill(p, t) } break
      case 'answer': {
        if (p.asked.get(e.h) !== 'open') break
        const yes = free(e.h) > 0 && mood(p, byId.get(e.h)!).doctor // the hospital answers from its real state at this moment
        live.push({ t, h: e.h, answer: yes ? 'yes' : 'no', kept: null }); p.asked.set(e.h, yes ? 'yes' : 'no')
        if (yes && !p.confirmed) {
          // The crew confirms the first yes (as in the product): the bed is held, the other asks are released, the ambulance turns.
          p.confirmed = e.h; p.yesEntry = live.length - 1; held[e.h]++; inbound[e.h]++
          for (const [id, st] of p.asked) if (st === 'open') p.asked.set(id, 'released')
          head(p, t, e.h)
        } else if (!yes) {
          p.no.add(e.h); const list = order(p, t, where(p, t).node)
          if (p.target === e.h && !p.confirmed && list.length) head(p, t, list[0].id)
          fill(p, t, list)
        }
        break
      }
      case 'arrive': {
        p.drive += t - p.legStart; p.legStart = t; p.from = reach.nodes[e.h]; p.stops++
        const promised = p.confirmed === e.h, m = mood(p, byId.get(e.h)!)
        if (promised) { held[e.h]--; inbound[e.h]-- }
        const taken = promised ? !m.broken : free(e.h) > 0 && m.doctor // a broken promise means the held bed went elsewhere
        if (promised) live[p.yesEntry].kept = taken
        if (taken) { occ[e.h]++; admitted[e.h]++; push(t + expo(stream(s.seed, 7, p.i), s.stayMin), 'free', -1, e.h); finish(p, t, e.h); break }
        // Turned away at the door: lose the handover minutes, then ask again from this door with a fresh round.
        p.tried.add(e.h); p.confirmed = null; p.target = null; p.asked = new Map(); p.round++; push(t + s.handover, 'reask', p.i, '', p.round)
        break
      }
    }
  }

  const out: PatientOut[] = pts.map(p => ({ t0: p.t0, need: p.need, minutes: p.end - p.t0, drive: p.drive, stops: p.stops, asks: p.asks, hospital: p.hospital }))
  const mins = out.map(o => o.minutes).sort((a, b) => a - b), n = out.length || 1
  return { input: s, patients: out, median: quantile(mins, 0.5), p90: quantile(mins, 0.9), mean: mins.reduce((a, b) => a + b, 0) / n,
    firstTime: out.filter(o => o.stops === 1 && o.hospital).length / n, turnedAway: out.reduce((a, o) => a + Math.max(0, o.stops - (o.hospital ? 1 : 0)), 0) / n,
    asksPerPatient: out.reduce((a, o) => a + o.asks, 0) / n, walkinsLost, admitted, trace }
}

// ---------- Monte Carlo ----------
export interface Spread { mean: number; median: number; p90: number; lo: number; hi: number; sd: number }
/** A spread, never one number: lo and hi are the 2.5% and 97.5% points across runs. */
export function spread(v: number[]): Spread {
  const o = [...v].sort((a, b) => a - b), n = o.length || 1, mean = o.reduce((a, b) => a + b, 0) / n
  return { mean, median: quantile(o, 0.5), p90: quantile(o, 0.9), lo: quantile(o, 0.025), hi: quantile(o, 0.975), sd: Math.sqrt(o.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1)) }
}
export interface MonteCarlo { runs: number; mean: Spread; median: Spread; p90: Spread; turnedAway: Spread; asksPerPatient: Spread; firstTime: Spread; patientMedian: number; patientP90: number; perRunMean: number[] }
/** Many random days, seeds seed, seed+1, ... Run k of two scenarios share a seed, so their difference is paired. */
export function monteCarlo(city: CityPack, reach: Reach, input: Partial<TwinInput> = {}, runs = 20): MonteCarlo {
  const base = { ...TWIN_DEFAULT, ...input, trace: false }, rs = Array.from({ length: runs }, (_, k) => runTwin(city, reach, { ...base, seed: base.seed + k }))
  const all = rs.flatMap(r => r.patients.map(p => p.minutes)).sort((a, b) => a - b), f = (k: keyof TwinResult) => spread(rs.map(r => r[k] as number))
  return { runs, mean: f('mean'), median: f('median'), p90: f('p90'), turnedAway: f('turnedAway'), asksPerPatient: f('asksPerPatient'), firstTime: f('firstTime'), patientMedian: quantile(all, 0.5), patientP90: quantile(all, 0.9), perRunMean: rs.map(r => r.mean) }
}

// ---------- scenarios ----------
/** The guide's questions. Each is a change from the base input; 'nearest' is the no-Jeeva baseline. */
export const SCENARIOS: Record<string, { label: string; change: Partial<TwinInput> }> = {
  nearest: { label: 'Nearest hospital, no asks', change: { policy: 'nearest' } },
  jeeva: { label: 'Jeeva, three lines', change: { policy: 'jeeva', lines: 3 } },
  lines4: { label: 'Jeeva, four lines', change: { policy: 'jeeva', lines: 4 } },
  floodNearest: { label: 'Monsoon flood, nearest hospital', change: { policy: 'nearest', conditions: { hour: 18, rain: true } } },
  flood: { label: 'Monsoon flood, Jeeva', change: { policy: 'jeeva', conditions: { hour: 18, rain: true } } },
  icuClosed: { label: 'Tidewater ICU closed, Jeeva', change: { policy: 'jeeva', closed: ['tidewater'] } },
}
export interface ScenarioRow { name: string; label: string; mc: MonteCarlo; vsFirst: Spread }
/** One row per scenario; vsFirst is the paired per-run saving in mean minutes against the first scenario listed (positive = faster). */
export function compareScenarios(city: CityPack, reach: Reach, base: Partial<TwinInput> = {}, names: string[] = Object.keys(SCENARIOS), runs = 20): ScenarioRow[] {
  const rows = names.map(name => { const sc = SCENARIOS[name]; if (!sc) throw new Error(`unknown scenario ${name}`); return { name, label: sc.label, mc: monteCarlo(city, reach, { ...base, ...sc.change }, runs) } })
  return rows.map(r => ({ ...r, vsFirst: spread(rows[0].mc.perRunMean.map((m, k) => m - r.mc.perRunMean[k])) }))
}
