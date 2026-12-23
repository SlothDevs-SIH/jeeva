import { CITY } from '../engine/city.ts'
import { Reach, Roads } from '../engine/roads.ts'
import { simulate, type SimInput } from '../engine/sim.ts'
let ready: Promise<{ roads: Roads; reach: Reach }> | null = null
onmessage = async (e: MessageEvent<{ id: number; url: string; input: SimInput }>) => {
  const { id, url, input } = e.data
  try { ready ??= fetch(url).then(r => r.json()).then(raw => { const roads = new Roads(raw, CITY.floods); return { roads, reach: new Reach(roads, CITY.hospitals) } }); const { roads, reach } = await ready; postMessage({ id, result: simulate(CITY, roads, reach, input) }) } catch { ready = null; postMessage({ id, error: true }) }
}
