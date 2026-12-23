import { expect, it } from 'vitest'
import { buildStory } from '../src/landing/story.ts'
import { reach, roads } from './helpers.ts'
it('the scroll story says what the engine says', () => {
  const s = buildStory(roads, reach); expect(s.old.map(o => o.treats)).toEqual([false, true]); expect(s.old[0].id).toBe('saltpan'); expect(s.oldTotal).toBeGreaterThan(s.jeeva.total)
  expect(s.jeeva.asks.map(a => a.state).sort()).toEqual(['no', 'released', 'yes']); expect(s.jeeva.route.minutes).toBeCloseTo(s.jeeva.total, 0); expect(s.jeeva.doctorAt).toBeLessThan(s.jeeva.total)
})
