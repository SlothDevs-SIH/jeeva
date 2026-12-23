import { describe, expect, it } from 'vitest'
import { chance, rank, stableRange, track } from '../src/engine/score.ts'
import { MUMBAI } from '../src/engine/mumbai.ts'
import { P } from '../src/engine/params.ts'
import type { Answer, Hospital } from '../src/engine/types.ts'
import { EVENING, reach, roads } from './helpers.ts'
const yes = (d: number, kept: boolean | null = true): Answer => ({ daysAgo: d, answer: 'yes', minutes: 2, kept }), no = (d: number): Answer => ({ daysAgo: d, answer: 'no', minutes: 2, kept: null }), quiet = (d: number): Answer => ({ daysAgo: d, answer: 'silent', minutes: null, kept: null })
const from = roads.nearest(19.0178, 72.8478)
const input = (o = {}) => ({ from, need: 'stroke' as const, conditions: EVENING, hospitals: MUMBAI.hospitals, reach, ...o })
const swap = (id: string, f: (h: Hospital) => Partial<Hospital>) => MUMBAI.hospitals.map(h => (h.id === id ? { ...h, ...f(h) } : h))

describe('track record', () => {
  it('silence is never better than an honest no, or than no history', () => { expect(track([quiet(1)]).yes).toBeLessThanOrEqual(track([no(1)]).yes); expect(track([quiet(1)]).yes).toBeLessThan(track([]).yes) })
  it('a broken promise lowers the kept score', () => expect(track([yes(1, false)]).kept).toBeLessThan(track([yes(1)]).kept))
  it('for every hospital, breaking a yes always ends lower than an honest no', () => { for (const h of MUMBAI.hospitals) { const v = (a: Answer) => { const t = track([a, ...h.history]); return t.yes * t.kept }; expect(v(yes(0, false))).toBeLessThan(v(no(0))) } })
  it('a yes that nobody tested is not counted as kept', () => { expect(track([yes(1, null)]).arrivals).toBe(0); expect(track([yes(1, null)]).kept).toBe(track([]).kept) })
})
describe('reports fade, and never jump (the old 45-minute fault)', () => {
  const at = (beds: number, ageMin: number, history: Answer[] = [yes(1), no(2)]) => chance({ history, report: { beds, doctorOn: true, ageMin } }).p
  it('good news only gets weaker with age', () => { let last = 1; for (let a = 0; a <= 600; a++) { const p = at(3, a); expect(p).toBeLessThanOrEqual(last + 1e-12); if (a) expect(last - p).toBeLessThan(0.05); last = p } })
  it('an old "full" never rises above what the record alone says', () => { const base = track([yes(1), no(2)]).yes; for (let a = 0; a <= 900; a += 5) expect(at(0, a)).toBeLessThanOrEqual(base + 1e-12) })
  it('bad news is trusted for longer than good news', () => { const w = (beds: number) => chance({ history: [], report: { beds, doctorOn: true, ageMin: 30 } }).weight; expect(w(0)).toBeGreaterThan(w(3)) })
  it('no specialist on duty is nearly as bad as no bed', () => expect(chance({ history: [], report: { beds: 5, doctorOn: false, ageMin: 0 } }).p).toBeLessThan(0.15))
})
describe('ranking', () => {
  it('leaves out hospitals that cannot treat the need', () => expect(rank(input()).some(r => ['brickline', 'hangar', 'flyover'].includes(r.id))).toBe(false))
  it('the total is exactly the parts shown on screen', () => { for (const r of rank(input())) { expect(r.expected).toBeCloseTo(r.drive + (1 - r.yes * r.kept) * r.redirect, 9); expect(r.redirect).toBeGreaterThan(P.handoverMin) } })
  it('a hospital that goes full drops', () => { const i = (l: ReturnType<typeof rank>) => l.findIndex(r => r.id === 'tidewater'); expect(i(rank(input({ hospitals: swap('tidewater', () => ({ report: { beds: 0, doctorOn: true, ageMin: 0 } })) })))).toBeGreaterThan(i(rank(input()))) })
  it('ambulances already on the way use up beds', () => { const y = (n: number) => rank(input({ inbound: { tidewater: n } })).find(r => r.id === 'tidewater')!.yes; expect(y(1)).toBeLessThan(y(0)); expect(y(2)).toBeLessThan(0.2) })
  it('a recent no goes last; a place past the extra-drive limit goes after nearer ones', () => {
    const l = rank(input({ recentNo: new Set(['tidewater']) })); expect(l.at(-1)!.id).toBe('tidewater')
    const plain = rank(input()), first = plain.findIndex(r => r.beyondCap); expect(first).toBeGreaterThan(0); expect(plain.slice(first).every(r => r.beyondCap)).toBe(true)
  })
  it('the stated stable range is right when checked by brute force', () => {
    const base = rank(input()), [lo, hi] = stableRange(base); expect(lo).toBeLessThanOrEqual(P.handoverMin); expect(hi).toBeGreaterThanOrEqual(P.handoverMin)
    for (let h = 0; h <= 90; h += 1) if (Math.abs(h - lo) > 0.01 && Math.abs(h - hi) > 0.01) expect(rank(input({ handover: h }))[0].id === base[0].id).toBe(h > lo && h < hi)
  })
})
