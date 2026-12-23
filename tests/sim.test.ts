import { describe, expect, it } from 'vitest'
import { quantile, simulate, SIM_DEFAULT } from '../src/engine/sim.ts'
import { MUMBAI } from '../src/engine/mumbai.ts'
import { reach, roads } from './helpers.ts'
const run = (o = {}) => simulate(MUMBAI, roads, reach, { ...SIM_DEFAULT, trials: 200, ...o })
describe('simulation', () => {
  it('gives the same answer for the same seed', () => expect(run()).toEqual(run()))
  it('has no advantage to show when every hospital is always ready', () => { const r = run({ ready: 1, broken: 0, silent: 0 }); expect(r.policies.nearest.firstTime).toBe(1); expect(r.meanSaving).toBeLessThanOrEqual(0.01) })
  it('stopping count and first-time share agree', () => { for (const p of Object.values(run().policies)) { expect(p.stops).toBeGreaterThanOrEqual(1); expect(p.firstTime).toBeLessThanOrEqual(1); expect(p.median).toBeLessThanOrEqual(p.p90) } })
  it('better, same and worse add up to everyone', () => { const r = run(); expect(r.better + r.same + r.worse).toBeCloseTo(1) })
  it('the range contains the average', () => { const r = run(); expect(r.low).toBeLessThanOrEqual(r.meanSaving); expect(r.high).toBeGreaterThanOrEqual(r.meanSaving) })
  it('quantiles interpolate', () => expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5))
})
