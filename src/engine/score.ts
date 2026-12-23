import type { Answer, Conditions, Hospital, Need, Report } from './types.ts'
import type { Reach } from './roads.ts'
import { P } from './params.ts'

export interface Track { asked: number; yes: number; kept: number; arrivals: number; keptCount: number; avgMin: number | null }
/** What a hospital's past answers say. Silence counts as "not yes", so staying quiet never helps. */
export function track(history: Answer[]): Track {
  let w = 0, yes = 0, arrivals = 0, keptCount = 0, mins = 0, answered = 0
  for (const h of history) {
    const k = 0.5 ** (Math.max(0, h.daysAgo) / P.recordHalfLifeDays)
    w += k; if (h.answer === 'yes' && h.kept !== false) yes += k // a yes that was broken at the door is worth no more than a no
    if (h.answer !== 'silent' && h.minutes !== null) { answered++; mins += h.minutes }
    if (h.kept !== null) { arrivals++; if (h.kept) keptCount++ }
  }
  return { asked: history.length, yes: (P.priorYes * P.priorN + yes) / (P.priorN + w), kept: (P.priorKept * P.priorN + keptCount) / (P.priorN + arrivals), arrivals, keptCount, avgMin: answered ? mins / answered : null }
}

export function reportChance(r: Report, inbound: number) {
  const free = r.beds - inbound
  return free <= 0 ? 0.05 : !r.doctorOn ? 0.1 : Math.min(0.95, 0.62 + 0.11 * free)
}
/** Chance of a yes: the last report, fading with age toward what the track record says. Never jumps. */
export function chance(h: Pick<Hospital, 'history' | 'report'>, inbound = 0) {
  const base = track(h.history).yes
  if (!h.report) return { p: base, weight: 0 }
  const said = reportChance(h.report, inbound)
  const weight = 0.5 ** (Math.max(0, h.report.ageMin) / (said >= base ? P.goodHalfLife : P.badHalfLife))
  return { p: base + (said - base) * weight, weight }
}

export type Confidence = 'High' | 'Medium' | 'Low' | 'Unknown'
export interface Ranked {
  id: string; name: string; area: string
  drive: number; yes: number; kept: number; success: number; redirect: number; risk: number; expected: number
  nextId: string | null; confidence: Confidence; inbound: number; beyondCap: boolean; recentNo: boolean; nearest: boolean
  track: Track; report: Report | null
}
export interface RankInput { from: number; need: Need; conditions: Conditions; hospitals: Hospital[]; reach: Reach; inbound?: Record<string, number>; recentNo?: Set<string>; accepted?: Set<string>; exclude?: Set<string>; handover?: number }

/**
 * expected = drive + (1 - chance it says yes and keeps it) x (handover + drive to the next capable hospital).
 * The cost of being wrong is the real drive to the next place, not a guessed penalty.
 */
export function rank(q: RankInput): Ranked[] {
  const handover = q.handover ?? P.handoverMin
  const capable = q.hospitals.filter(h => h.can.includes(q.need) && !q.exclude?.has(h.id))
  const drive = new Map(capable.map(h => [h.id, q.reach.minutes(q.from, h.id, q.conditions)]))
  const nearest = Math.min(...drive.values())
  return capable.map(h => {
    const inbound = q.inbound?.[h.id] ?? 0, t = track(h.history), said = !!q.accepted?.has(h.id), guess = chance(h, inbound), p = said ? 0.98 : guess.p, weight = said ? 1 : guess.weight, d = drive.get(h.id)!
    let next = Infinity, nextId: string | null = null
    for (const o of capable) if (o !== h) { const m = q.reach.between(h.id, o.id, q.conditions); if (m < next) { next = m; nextId = o.id } }
    const redirect = handover + (nextId ? next : 30), success = p * t.kept, risk = (1 - success) * redirect
    const confidence: Confidence = !said && !h.report && !t.asked ? 'Unknown' : weight > 0.6 ? 'High' : weight > 0.25 || t.asked >= 4 ? 'Medium' : 'Low'
    return { id: h.id, name: h.name, area: h.area, drive: d, yes: p, kept: t.kept, success, redirect, risk, expected: d + risk, nextId, confidence, inbound,
      beyondCap: d > nearest + P.bypassCapMin[q.need], recentNo: !!q.recentNo?.has(h.id), nearest: d === nearest, track: t, report: h.report }
  }).sort((a, b) => Number(a.recentNo) - Number(b.recentNo) || Number(a.beyondCap) - Number(b.beyondCap) || a.expected - b.expected)
}

/** Range of handover minutes for which the first hospital stays first. Shows a judge how much hangs on the assumption. */
export function stableRange(list: Ranked[], handover = P.handoverMin): [number, number] {
  let lo = 0, hi = Infinity; const [w, ...rest] = list; if (!w) return [0, Infinity]
  const fixed = (r: Ranked) => r.expected - (1 - r.success) * handover
  for (const r of rest) {
    if (r.recentNo !== w.recentNo || r.beyondCap !== w.beyondCap) continue
    const slope = (1 - w.success) - (1 - r.success), gap = fixed(r) - fixed(w)
    if (slope > 1e-9) hi = Math.min(hi, gap / slope); else if (slope < -1e-9) lo = Math.max(lo, gap / slope)
  }
  return [Math.max(0, lo), hi]
}
