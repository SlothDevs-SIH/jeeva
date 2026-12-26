/* What the crew phone keeps for the moment there is no signal: the last case it saw and a phone list.
   Showing numbers is an availability choice (study guide, CAP): a slightly old number beats no number. */
import { CITY } from '../engine/city.ts'
import { hasIdb, openDb, req } from './outbox.ts'

export interface Phone { id: string; name: string; area: string; tel: string | null }
/** Always shown, signal or not. Every hospital here is invented, so the real lifeline is the national number. */
export const EMERGENCY = [{ tel: '108', label: 'Ambulance and medical emergency' }, { tel: '112', label: 'All emergencies' }] as const

const mem = new Map<string, unknown>()
async function get<T>(k: string): Promise<T | undefined> {
  if (hasIdb()) try { return await req((await openDb()).transaction('kv').objectStore('kv').get(k)) as T | undefined } catch { /* fall through */ }
  return mem.get(k) as T | undefined
}
async function set(k: string, v: unknown) {
  mem.set(k, v)
  if (hasIdb()) try { await req((await openDb()).transaction('kv', 'readwrite').objectStore('kv').put(v, k)) } catch { /* memory copy is enough for this visit */ }
}

/** The invented hospitals carry no numbers, so a desk is listed by name until a server supplies one. */
const fallback = (): Phone[] => CITY.hospitals.map(h => ({ id: h.id, name: h.name, area: h.area, tel: null }))

export async function phones(): Promise<Phone[]> { return (await get<Phone[]>('phones')) ?? fallback() }
/** Fetches the list while there is signal. Optional server contract: GET ./api/phones -> [{ id, tel }]. A 404 keeps the fallback. */
export async function refreshPhones(f: typeof fetch = fetch, headers: Record<string, string> = {}): Promise<Phone[]> {
  try {
    const r = await f('./api/phones', { headers, signal: AbortSignal.timeout(4000) })
    if (r.ok) {
      const got = await r.json() as { id: string; tel: string | null }[], by = new Map(Array.isArray(got) ? got.map(g => [g.id, typeof g.tel === 'string' ? g.tel : null]) : [])
      const list = fallback().map(p => ({ ...p, tel: by.get(p.id) ?? null })); await set('phones', list); return list
    }
  } catch { /* no signal: keep what we have */ }
  return phones()
}

/** The last view of a case, so a phone whose tab was closed still opens the plan in a tunnel. Old cases are forgotten. */
const MAX_AGE = 2 * 3600e3
export async function saveCase(code: string, v: unknown) { await set('case', v && !(v as { gone?: boolean }).gone ? { code, at: Date.now(), v } : null) }
export async function lastCase(code?: string): Promise<{ code: string; at: number; v: unknown } | null> {
  const c = await get<{ code: string; at: number; v: unknown } | null>('case')
  return c && Date.now() - c.at < MAX_AGE && (!code || c.code === code) ? c : null
}
