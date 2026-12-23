import { CITY } from '../engine/city.ts'
import { Reach, Roads } from '../engine/roads.ts'
import type { RawRoads } from '../engine/types.ts'
let once: Promise<{ roads: Roads; reach: Reach }> | null = null
/** One copy of the road network per page. The service worker keeps the file, so this also works with no signal. */
export const loadRoads = () => (once ??= fetch(import.meta.env.BASE_URL + CITY.roadFile).then(r => { if (!r.ok) throw new Error('Road file did not load'); return r.json() as Promise<RawRoads> }).then(raw => { const roads = new Roads(raw, CITY.floods); return { roads, reach: new Reach(roads, CITY.hospitals) } }).catch(e => { once = null; throw e }))
export const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches
