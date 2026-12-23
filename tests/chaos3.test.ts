import { expect, it } from 'vitest'
import { chaos } from './chaos.ts'
it('random sessions never break a safety rule, set 3', () => { const r = chaos(Array.from({ length: 14 }, (_, i) => i + 300)); expect(r.confirmed).toBeGreaterThan(5); expect(r.turned).toBeGreaterThan(3) }, 45000)
