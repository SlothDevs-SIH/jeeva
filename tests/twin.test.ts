import { describe, expect, it } from 'vitest'
import { compareScenarios, EventQueue, monteCarlo, runTwin, spread } from '../src/engine/twin.ts'
import { MUMBAI } from '../src/engine/mumbai.ts'
import { rng } from '../src/engine/sim.ts'
import { reach } from './helpers.ts'

const run = (o = {}) => runTwin(MUMBAI, reach, { hours: 8, ...o })

describe('event queue', () => {
  it('pops by time, and equal times in the order they were pushed', () => {
    const q = new EventQueue<{ t: number; seq: number }>(), r = rng(1)
    for (let i = 0; i < 500; i++) q.push({ t: Math.floor(r() * 50), seq: i })
    const out: { t: number; seq: number }[] = []; for (let e = q.pop(); e; e = q.pop()) out.push(e)
    expect(out).toHaveLength(500)
    for (let i = 1; i < out.length; i++) expect(out[i].t > out[i - 1].t || (out[i].t === out[i - 1].t && out[i].seq > out[i - 1].seq)).toBe(true)
  })
})

describe('digital twin', () => {
  const a = run({ trace: true })
  it('events happen in time order', () => { for (let i = 1; i < a.trace.length; i++) expect(a.trace[i].t).toBeGreaterThanOrEqual(a.trace[i - 1].t) })
  it('a patient appears, then asks go out, then answers come, then the ambulance arrives', () => {
    const p = a.trace.filter(e => e.patient === 0).map(e => e.kind)
    expect(p[0]).toBe('appear'); expect(p).toContain('ask'); expect(p.at(-1)).toBe('arrive'); expect(p.indexOf('ask')).toBeLessThan(p.lastIndexOf('arrive'))
  })
  it('the same seed gives the same day, another seed another day', () => { expect(run({ trace: true })).toEqual(a); expect(run({ seed: 2 }).mean).not.toBe(a.mean) })
  it('every patient ends somewhere, and admissions add up', () => {
    expect(a.patients.length).toBeGreaterThan(10); expect(a.patients.every(p => Number.isFinite(p.minutes) && p.minutes > 0)).toBe(true)
    expect(Object.values(a.admitted).reduce((s, n) => s + n, 0)).toBe(a.patients.filter(p => p.hospital).length)
  })
  it('nearest never asks; Jeeva asks and is turned away less', () => {
    const n = run({ policy: 'nearest' }); expect(n.asksPerPatient).toBe(0); expect(a.asksPerPatient).toBeGreaterThan(0); expect(a.turnedAway).toBeLessThanOrEqual(n.turnedAway)
  })
  it('a fourth line disturbs more hospitals', () => expect(run({ lines: 4 }).asksPerPatient).toBeGreaterThanOrEqual(a.asksPerPatient))
  it('a closed ICU is never asked, never driven to, never admits', () => {
    for (const policy of ['jeeva', 'nearest'] as const) {
      const c = run({ policy, closed: ['tidewater', 'northmole'], trace: true })
      expect(c.trace.some(e => e.hospital === 'tidewater' || e.hospital === 'northmole')).toBe(false)
      expect(c.patients.some(p => p.hospital === 'tidewater' || p.hospital === 'northmole')).toBe(false)
    }
  })
  it('a hospital with no beds never takes a patient', () => expect(run({ capacity: { lighthouse: 0 } }).admitted.lighthouse).toBe(0))
  it('a monsoon flood makes the driving longer for the same patients', () => {
    for (const policy of ['nearest', 'jeeva'] as const) { const dry = run({ policy }), wet = run({ policy, conditions: { hour: 18, rain: true } }); const d = (r: typeof dry) => r.patients.reduce((s, p) => s + p.drive, 0); expect(d(wet)).toBeGreaterThan(d(dry)) }
  })
})

describe('Monte Carlo and scenarios', () => {
  it('returns a spread, not one number', () => {
    const m = monteCarlo(MUMBAI, reach, { hours: 6 }, 8)
    expect(m.perRunMean).toHaveLength(8); expect(m.mean.sd).toBeGreaterThan(0)
    expect(m.mean.lo).toBeLessThanOrEqual(m.mean.median); expect(m.mean.median).toBeLessThanOrEqual(m.mean.hi); expect(m.patientMedian).toBeLessThanOrEqual(m.patientP90)
  })
  it('spread quantiles on a hand example', () => { const s = spread([1, 2, 3, 4, 5]); expect(s).toMatchObject({ mean: 3, median: 3 }); expect(s.sd).toBeCloseTo(Math.sqrt(2.5)) })
  it('compares scenarios on the same days', () => {
    const rows = compareScenarios(MUMBAI, reach, { hours: 6 }, ['nearest', 'jeeva', 'flood', 'icuClosed'], 6)
    expect(rows.map(r => r.name)).toEqual(['nearest', 'jeeva', 'flood', 'icuClosed']); expect(rows[0].vsFirst.mean).toBe(0)
    expect(rows.find(r => r.name === 'flood')!.mc.mean.mean).toBeGreaterThan(rows.find(r => r.name === 'jeeva')!.mc.mean.mean)
    expect(() => compareScenarios(MUMBAI, reach, {}, ['nope'], 1)).toThrow()
  })
})
