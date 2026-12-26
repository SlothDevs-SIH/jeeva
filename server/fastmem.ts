/* Fast temporary memory: the Redis part of the design, in-process.
   PostgreSQL (today: the log) holds the truth. This holds what must be fast and may be lost:
   cached drive times, rate counts, repeat checks, short locks, ask deadlines and live messages.
   Losing all of it is recoverable, so nothing here may be the only copy of anything.

   FastMem is the subset of Redis commands Jeeva uses, with Redis meanings. Every command is async
   so a real client (node-redis, ioredis) can implement the same interface later and the helpers
   below keep working unchanged. Values are strings, as in Redis; helpers JSON-encode. */
import fs from 'node:fs'

export interface SetOptions { ex?: number; px?: number; nx?: boolean }

export interface FastMem {
  get(key: string): Promise<string | null>
  /** SET key value [EX s | PX ms] [NX]. False when NX found the key already there. */
  set(key: string, value: string, o?: SetOptions): Promise<boolean>
  del(...keys: string[]): Promise<number>
  /** Compare-and-delete: deletes only if the value matches. On real Redis this is the usual Lua script. */
  delIf(key: string, value: string): Promise<boolean>
  incr(key: string): Promise<number>
  expire(key: string, seconds: number): Promise<boolean>
  /** Seconds left; -1 no expiry; -2 no such key (Redis TTL). */
  ttl(key: string): Promise<number>
  zadd(key: string, score: number, member: string): Promise<number>
  /** Members with min <= score <= max, lowest score first (ties by member, as Redis does). */
  zrangebyscore(key: string, min: number, max: number): Promise<string[]>
  zrem(key: string, ...members: string[]): Promise<number>
  /** Fire and forget: returns how many subscribers got it. Nothing is stored, so a screen re-reads state on reconnect. */
  publish(channel: string, message: string): Promise<number>
  /** Returns the unsubscribe function. */
  subscribe(channel: string, fn: (message: string, channel: string) => void): () => void
  /** Optional disk copy, like Redis RDB. Not needed for correctness: everything here can be rebuilt. */
  snapshot?(file: string): void
  restore?(file: string): boolean
}

type Entry = { t: 'str'; v: string } | { t: 'zset'; v: Map<string, number> }
const wrong = () => new Error('WRONGTYPE Operation against a key holding the wrong kind of value')

export class MemoryFastMem implements FastMem {
  private data = new Map<string, Entry>()
  private exp = new Map<string, number>() // key -> absolute ms
  private subs = new Map<string, Set<(m: string, c: string) => void>>()
  private writes = 0
  readonly now: () => number
  constructor(o: { now?: () => number } = {}) { this.now = o.now ?? Date.now }

  // Expiry is lazy (checked on read) plus an occasional sweep, the same two ways Redis does it,
  // so a fake clock in tests sees keys vanish exactly at their deadline.
  private live(key: string): Entry | undefined {
    const at = this.exp.get(key)
    if (at !== undefined && at <= this.now()) { this.data.delete(key); this.exp.delete(key); return undefined }
    return this.data.get(key)
  }
  private wrote() { if (++this.writes % 1000 === 0) this.sweep() }
  sweep() { for (const k of [...this.exp.keys()]) this.live(k) }
  get size() { this.sweep(); return this.data.size }

  async get(key: string) { const e = this.live(key); if (!e) return null; if (e.t !== 'str') throw wrong(); return e.v }
  async set(key: string, value: string, o: SetOptions = {}) {
    if (o.nx && this.live(key)) return false
    this.data.set(key, { t: 'str', v: String(value) }); this.exp.delete(key)
    const ms = o.px ?? (o.ex !== undefined ? o.ex * 1000 : undefined)
    if (ms !== undefined) this.exp.set(key, this.now() + ms)
    this.wrote(); return true
  }
  async del(...keys: string[]) { let n = 0; for (const k of keys) if (this.live(k)) { this.data.delete(k); this.exp.delete(k); n++ } return n }
  async delIf(key: string, value: string) { const e = this.live(key); if (e?.t !== 'str' || e.v !== value) return false; this.data.delete(key); this.exp.delete(key); return true }
  async incr(key: string) {
    const e = this.live(key)
    if (e && e.t !== 'str') throw wrong()
    const n = e ? Number(e.v) : 0
    if (!Number.isSafeInteger(n) || (e && !/^-?\d+$/.test(e.v))) throw new Error('ERR value is not an integer or out of range')
    this.data.set(key, { t: 'str', v: String(n + 1) }) // INCR keeps the existing TTL, as in Redis
    this.wrote(); return n + 1
  }
  async expire(key: string, seconds: number) { if (!this.live(key)) return false; this.exp.set(key, this.now() + seconds * 1000); return true }
  async ttl(key: string) { if (!this.live(key)) return -2; const at = this.exp.get(key); return at === undefined ? -1 : Math.round((at - this.now()) / 1000) }

  private zset(key: string, make: boolean) {
    const e = this.live(key)
    if (e && e.t !== 'zset') throw wrong()
    if (e) return e.v
    if (!make) return null
    const v = new Map<string, number>(); this.data.set(key, { t: 'zset', v }); return v
  }
  async zadd(key: string, score: number, member: string) { const z = this.zset(key, true)!, fresh = !z.has(member); z.set(member, score); this.wrote(); return fresh ? 1 : 0 }
  async zrangebyscore(key: string, min: number, max: number) {
    const z = this.zset(key, false); if (!z) return []
    return [...z].filter(([, s]) => s >= min && s <= max).sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([m]) => m)
  }
  async zrem(key: string, ...members: string[]) {
    const z = this.zset(key, false); if (!z) return 0
    let n = 0; for (const m of members) if (z.delete(m)) n++
    if (!z.size) { this.data.delete(key); this.exp.delete(key) } // Redis drops empty sets
    return n
  }

  async publish(channel: string, message: string) {
    const fns = [...(this.subs.get(channel) ?? [])]
    // One broken screen must not stop the others hearing the update.
    for (const f of fns) try { f(message, channel) } catch (e) { console.error('A subscriber failed on', channel + ':', (e as Error).message) }
    return fns.length
  }
  subscribe(channel: string, fn: (message: string, channel: string) => void) {
    let s = this.subs.get(channel); if (!s) this.subs.set(channel, (s = new Set()))
    const f = (m: string, c: string) => fn(m, c); s.add(f) // wrapped so the same fn twice is two subscriptions
    return () => { s.delete(f); if (!s.size && this.subs.get(channel) === s) this.subs.delete(channel) }
  }

  /** Writes a temp file then renames, so a crash mid-write leaves the old snapshot whole. */
  snapshot(file: string) {
    this.sweep()
    const entries = [...this.data].map(([k, e]) => [k, e.t, e.t === 'str' ? e.v : [...e.v], this.exp.get(k) ?? null])
    fs.writeFileSync(file + '.tmp', JSON.stringify({ v: 1, entries })); fs.renameSync(file + '.tmp', file)
  }
  /** False if there was no usable snapshot; the caller then rebuilds from the durable data. Expired keys are dropped. */
  restore(file: string) {
    let j: { v?: number; entries?: [string, string, unknown, number | null][] }
    try { j = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return false }
    if (j?.v !== 1 || !Array.isArray(j.entries)) return false
    this.data.clear(); this.exp.clear()
    for (const [k, t, v, at] of j.entries) {
      if (at !== null && at <= this.now()) continue
      if (t === 'str' && typeof v === 'string') this.data.set(k, { t, v })
      else if (t === 'zset' && Array.isArray(v)) this.data.set(k, { t, v: new Map(v as [string, number][]) })
      else continue
      if (at !== null) this.exp.set(k, at)
    }
    return true
  }
}

/* ---------- Helpers: the guide's key examples ---------- */

const CELL_M = 500, M_PER_DEG = 111_320
/** eta:{cell}:{hospital}:{hour}. Positions are rounded to a ~500 m cell so nearby ambulances share one answer.
    Longitude cells are widened by 1/cos(latitude) of the cell's row, so a cell is ~500 m wide at any latitude. */
export function etaKey(lat: number, lng: number, hospital: string, hour: number) {
  const dLat = CELL_M / M_PER_DEG, row = Math.floor(lat / dLat)
  const dLng = dLat / Math.max(0.01, Math.cos(((row + 0.5) * dLat * Math.PI) / 180))
  return `eta:${row}_${Math.floor(lng / dLng)}:${hospital}:${hour}`
}

/** Cache-aside: GET; on a miss run the loader (e.g. OSRM) and SET with EX. A loader error is not cached.
    A broken cache must never stop a case, so if FastMem itself fails we just ask the loader. */
export async function cacheAside<T>(mem: FastMem, key: string, ttlSec: number, loader: () => Promise<T> | T): Promise<T> {
  let hit: string | null = null
  try { hit = await mem.get(key) } catch { /* cache down: fall through to the loader */ }
  if (hit !== null) try { return JSON.parse(hit) as T } catch { /* corrupt copy: reload */ }
  const v = await loader()
  if (v !== undefined) try { await mem.set(key, JSON.stringify(v), { ex: ttlSec }) } catch { /* still answer */ }
  return v
}

/** INCR rate:{user}; EXPIRE on the first hit of a window. Over the limit -> reply 429 with Retry-After. */
export async function rateLimit(mem: FastMem, user: string, limit = 30, windowSec = 60) {
  const key = `rate:${user}`, count = await mem.incr(key)
  let ttl = await mem.ttl(key)
  // count 1 starts the window. ttl -1 also covers a crash between INCR and EXPIRE, which would otherwise block forever.
  if (count === 1 || ttl === -1) { await mem.expire(key, windowSec); ttl = windowSec }
  const ok = count <= limit
  return { ok, count, retryAfter: ok ? 0 : Math.max(1, ttl) }
}

/** A repeat that arrives while the first is still running, from another server. Reply 409 and let the client retry. */
export class StillRunning extends Error { constructor(key: string) { super('Still working on ' + key); this.name = 'StillRunning' } }
const running = new WeakMap<FastMem, Map<string, Promise<unknown>>>()
/** Runs fn once per key within ttlSec; repeats get the stored result (a double tap creates one request).
    A failed fn leaves no mark, so the client can try again. Results must be JSON. */
export async function idempotent<T>(mem: FastMem, key: string, ttlSec: number, fn: () => Promise<T> | T): Promise<{ value: T; repeat: boolean }> {
  const k = `idem:${key}`
  let local = running.get(mem); if (!local) running.set(mem, (local = new Map()))
  const same = local.get(k) as Promise<{ value: T; repeat: boolean }> | undefined
  if (same) return { value: (await same).value, repeat: true } // a repeat in this process waits for the first
  const p = (async (): Promise<{ value: T; repeat: boolean }> => {
    if (!(await mem.set(k, JSON.stringify({ done: false }), { nx: true, ex: ttlSec }))) {
      const s = await mem.get(k)
      if (s === null) { local.delete(k); return idempotent(mem, key, ttlSec, fn) } // expired between SET and GET: try again
      const j = JSON.parse(s)
      if (!j.done) throw new StillRunning(key)
      return { value: j.value as T, repeat: true }
    }
    try { const value = await fn(); await mem.set(k, JSON.stringify({ done: true, value: value ?? null }), { ex: ttlSec }); return { value, repeat: false } }
    catch (e) { await mem.del(k); throw e }
  })()
  // Registered before the first await, so a double tap in this process always finds it.
  local.set(k, p)
  try { return await p } finally { if (local.get(k) === p) local.delete(k) }
}

/** SET lock:{name} owner NX EX ttl. A convenience only: the lock can expire under a slow worker,
    so the guarantee against double booking stays in the durable store. */
export const lock = (mem: FastMem, name: string, owner: string, ttlSec: number) => mem.set(`lock:${name}`, owner, { nx: true, ex: ttlSec })
/** Only the owner may unlock, so a worker whose lock expired cannot free the next holder's lock. */
export const unlock = (mem: FastMem, name: string, owner: string) => mem.delIf(`lock:${name}`, owner)

/** Ask deadlines in a sorted set (score = due time in ms). Unlike a setTimeout, they survive a restart of the app;
    if the memory itself is lost, rebuild() them from the asks in the durable store. */
export class Deadlines {
  private mem: FastMem; private key: string
  constructor(mem: FastMem, key = 'deadlines') { this.mem = mem; this.key = key }
  add(askId: string, atMs: number) { return this.mem.zadd(this.key, atMs, askId) }
  cancel(askId: string) { return this.mem.zrem(this.key, askId) }
  /** Pops every ask due by now. Each is returned to exactly one caller: ZREM's count decides who won when two servers poll. */
  async due(nowMs: number) {
    const out: string[] = []
    for (const id of await this.mem.zrangebyscore(this.key, -Infinity, nowMs)) if (await this.mem.zrem(this.key, id)) out.push(id)
    return out
  }
  async rebuild(list: { askId: string; atMs: number }[]) { await this.mem.del(this.key); for (const d of list) await this.add(d.askId, d.atMs) }
  pending() { return this.mem.zrangebyscore(this.key, -Infinity, Infinity) }
}
