import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Deadlines, MemoryFastMem, StillRunning, cacheAside, etaKey, idempotent, lock, rateLimit, unlock } from '../server/fastmem.ts'
const clock = (t = 1_000_000) => { const c = { t, now: () => c.t, tick: (ms: number) => { c.t += ms } }; return c }
const setup = () => { const c = clock(); return { c, mem: new MemoryFastMem({ now: c.now }) } }

describe('fast memory commands', () => {
  it('a key with EX disappears exactly at its deadline, and TTL counts down', async () => {
    const { c, mem } = setup()
    await mem.set('k', 'v', { ex: 10 }); expect(await mem.ttl('k')).toBe(10)
    c.tick(9999); expect(await mem.get('k')).toBe('v'); c.tick(1); expect(await mem.get('k')).toBeNull(); expect(await mem.ttl('k')).toBe(-2)
    await mem.set('p', 'v'); expect(await mem.ttl('p')).toBe(-1)
    await mem.set('k', 'v', { ex: 5 }); await mem.set('k', 'w'); expect(await mem.ttl('k')).toBe(-1) // plain SET clears the TTL
  })
  it('NX sets only when the key is missing, including after it expired', async () => {
    const { c, mem } = setup()
    expect(await mem.set('a', '1', { nx: true, ex: 1 })).toBe(true); expect(await mem.set('a', '2', { nx: true })).toBe(false); expect(await mem.get('a')).toBe('1')
    c.tick(1000); expect(await mem.set('a', '3', { nx: true })).toBe(true); expect(await mem.get('a')).toBe('3')
  })
  it('INCR, EXPIRE, DEL and wrong types behave as in Redis', async () => {
    const { c, mem } = setup()
    expect(await mem.incr('n')).toBe(1); expect(await mem.incr('n')).toBe(2); expect(await mem.expire('n', 2)).toBe(true); await mem.incr('n'); expect(await mem.ttl('n')).toBe(2)
    c.tick(2000); expect(await mem.incr('n')).toBe(1); expect(await mem.expire('none', 1)).toBe(false)
    await mem.set('s', 'abc'); await expect(mem.incr('s')).rejects.toThrow(/integer/)
    await mem.zadd('z', 1, 'a'); await expect(mem.get('z')).rejects.toThrow(/WRONGTYPE/)
    expect(await mem.del('s', 'z', 'missing')).toBe(2)
  })
  it('sorted sets range by score, update in place and vanish when empty', async () => {
    const { mem } = setup()
    expect(await mem.zadd('d', 30, 'c')).toBe(1); await mem.zadd('d', 10, 'b'); await mem.zadd('d', 10, 'a'); expect(await mem.zadd('d', 20, 'c')).toBe(0)
    expect(await mem.zrangebyscore('d', 0, 20)).toEqual(['a', 'b', 'c']); expect(await mem.zrangebyscore('d', 11, 15)).toEqual([])
    expect(await mem.zrem('d', 'a', 'b', 'x')).toBe(2); await mem.zrem('d', 'c'); expect(await mem.ttl('d')).toBe(-2)
  })
  it('pub/sub delivers to every subscriber, stores nothing, and unsubscribe stops delivery', async () => {
    const { mem } = setup(), got: string[] = []
    expect(await mem.publish('request:R4', 'early')).toBe(0) // nobody listening: lost, like Redis
    const off = mem.subscribe('request:R4', m => got.push('a:' + m)); mem.subscribe('request:R4', m => got.push('b:' + m)); mem.subscribe('other', m => got.push('x:' + m))
    mem.subscribe('request:R4', () => { throw new Error('broken screen') })
    const err = console.error; console.error = () => {}
    try { expect(await mem.publish('request:R4', 'accepted')).toBe(3); off(); off(); expect(await mem.publish('request:R4', 'confirmed')).toBe(2) } finally { console.error = err }
    expect(got).toEqual(['a:accepted', 'b:accepted', 'b:confirmed'])
  })
  it('a snapshot restores live keys and TTLs and drops keys that expired meanwhile', async () => {
    const { c, mem } = setup(), file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jeeva-')), 'mem.json')
    await mem.set('keep', 'v', { ex: 100 }); await mem.set('short', 'v', { ex: 5 }); await mem.set('forever', 'f'); await mem.zadd('deadlines', 5, 'ask:1')
    mem.snapshot(file); c.tick(10_000)
    const again = new MemoryFastMem({ now: c.now }); expect(again.restore(file)).toBe(true)
    expect(await again.get('keep')).toBe('v'); expect(await again.ttl('keep')).toBe(90); expect(await again.get('short')).toBeNull(); expect(await again.get('forever')).toBe('f')
    expect(await again.zrangebyscore('deadlines', 0, 10)).toEqual(['ask:1'])
    expect(again.restore(file + '.missing')).toBe(false); fs.writeFileSync(file, '{oops'); expect(again.restore(file)).toBe(false); expect(await again.get('forever')).toBe('f')
  })
})

describe('helpers', () => {
  it('etaKey shares one ~500 m cell between nearby ambulances, and splits far ones and other hours', () => {
    const k = etaKey(19.01780, 72.84780, 'riverbank', 19)
    expect(k).toMatch(/^eta:\d+_\d+:riverbank:19$/)
    expect(etaKey(19.01781, 72.84781, 'riverbank', 19)).toBe(k)
    expect(etaKey(19.02780, 72.84780, 'riverbank', 19)).not.toBe(k) // ~1.1 km north
    expect(etaKey(19.01780, 72.85780, 'riverbank', 19)).not.toBe(k) // ~1 km east
    expect(etaKey(19.01780, 72.84780, 'riverbank', 20)).not.toBe(k)
    // Every point maps to a cell no larger than ~500 m: two points 600 m apart never share one.
    for (let i = 0; i < 200; i++) { const lat = 18.9 + i * 0.001, lng = 72.8 + i * 0.0007; expect(etaKey(lat, lng, 'h', 0)).not.toBe(etaKey(lat + 600 / 111_320, lng, 'h', 0)) }
  })
  it('cacheAside loads once, serves hits until EX, then reloads; loader errors are not cached', async () => {
    const { c, mem } = setup(); let calls = 0
    const load = () => { calls++; return { minutes: 33 } }, key = etaKey(19.0178, 72.8478, 'riverbank', 19)
    expect(await cacheAside(mem, key, 900, load)).toEqual({ minutes: 33 }); await cacheAside(mem, key, 900, load); await cacheAside(mem, key, 900, load); expect(calls).toBe(1)
    c.tick(900_000); await cacheAside(mem, key, 900, load); expect(calls).toBe(2)
    await expect(cacheAside(mem, 'eta:bad', 900, () => { throw new Error('OSRM down') })).rejects.toThrow('OSRM down'); expect(await mem.get('eta:bad')).toBeNull()
  })
  it('cacheAside still answers when the cache itself is broken', async () => {
    const { mem } = setup(); mem.get = async () => { throw new Error('down') }; mem.set = async () => { throw new Error('down') }
    expect(await cacheAside(mem, 'k', 10, () => 7)).toBe(7)
  })
  it('rate limit: 30 pass, the 31st gets 429 with Retry-After, and the next window is open again', async () => {
    const { c, mem } = setup()
    for (let i = 1; i <= 30; i++) expect(await rateLimit(mem, 'user42')).toEqual({ ok: true, count: i, retryAfter: 0 })
    c.tick(20_000); expect(await rateLimit(mem, 'user42')).toEqual({ ok: false, count: 31, retryAfter: 40 })
    expect((await rateLimit(mem, 'user7')).ok).toBe(true) // other users are not affected
    c.tick(40_000); expect(await rateLimit(mem, 'user42')).toEqual({ ok: true, count: 1, retryAfter: 0 })
  })
  it('rate limit heals a counter left without a TTL by a crash between INCR and EXPIRE', async () => {
    const { c, mem } = setup(); await mem.set('rate:u', '99')
    expect((await rateLimit(mem, 'u', 30, 60)).ok).toBe(false); c.tick(60_000); expect((await rateLimit(mem, 'u')).ok).toBe(true)
  })
  it('idempotent: a repeat gets the stored result and creates nothing; a failure leaves no mark', async () => {
    const { c, mem } = setup(); let made = 0
    const create = () => ({ requestId: 'R-' + ++made })
    expect(await idempotent(mem, '7f3c-91ab', 60, create)).toEqual({ value: { requestId: 'R-1' }, repeat: false })
    expect(await idempotent(mem, '7f3c-91ab', 60, create)).toEqual({ value: { requestId: 'R-1' }, repeat: true }); expect(made).toBe(1)
    const [a, b] = await Promise.all([idempotent(mem, 'tap', 60, create), idempotent(mem, 'tap', 60, create)]) // double tap
    expect(a.value).toEqual(b.value); expect([a.repeat, b.repeat].sort()).toEqual([false, true]); expect(made).toBe(2)
    await expect(idempotent(mem, 'f', 60, () => { throw new Error('db down') })).rejects.toThrow('db down')
    expect((await idempotent(mem, 'f', 60, create)).repeat).toBe(false)
    c.tick(60_000); expect((await idempotent(mem, '7f3c-91ab', 60, create)).repeat).toBe(false)
  })
  it('idempotent: a repeat seen while another server is still working gets StillRunning', async () => {
    const { mem } = setup(); await mem.set('idem:x', JSON.stringify({ done: false }), { ex: 60 })
    await expect(idempotent(mem, 'x', 60, () => 1)).rejects.toBeInstanceOf(StillRunning)
  })
  it('lock: one owner at a time, only the owner unlocks, and an expired lock can be taken', async () => {
    const { c, mem } = setup()
    expect(await lock(mem, 'request:R4', 'worker7', 5)).toBe(true); expect(await lock(mem, 'request:R4', 'worker8', 5)).toBe(false)
    expect(await unlock(mem, 'request:R4', 'worker8')).toBe(false); expect(await mem.get('lock:request:R4')).toBe('worker7')
    c.tick(5000); expect(await lock(mem, 'request:R4', 'worker8', 5)).toBe(true)
    expect(await unlock(mem, 'request:R4', 'worker7')).toBe(false) // the slow old owner cannot free worker8's lock
    expect(await unlock(mem, 'request:R4', 'worker8')).toBe(true); expect(await lock(mem, 'request:R4', 'worker7', 5)).toBe(true)
  })
  it('deadlines: due() pops each expired ask once, in order; cancel removes; rebuild restores after a restart', async () => {
    const { mem } = setup(), d = new Deadlines(mem), t0 = 1_798_300_000_000
    await d.add('ask:881', t0 + 40_000); await d.add('ask:882', t0 + 20_000); await d.add('ask:883', t0 + 60_000); await d.cancel('ask:883')
    expect(await d.due(t0)).toEqual([]); expect(await d.due(t0 + 40_000)).toEqual(['ask:882', 'ask:881']); expect(await d.due(t0 + 99_000)).toEqual([])
    const other = new Deadlines(mem); await d.add('ask:9', t0)
    const [x, y] = await Promise.all([d.due(t0), other.due(t0)]); expect([...x, ...y]).toEqual(['ask:9']) // two servers polling: one gets it
    const fresh = new Deadlines(new MemoryFastMem()) // Redis lost: rebuild from the durable asks
    await fresh.rebuild([{ askId: 'ask:1', atMs: t0 + 5 }, { askId: 'ask:2', atMs: t0 + 1 }])
    expect(await fresh.pending()).toEqual(['ask:2', 'ask:1']); expect(await fresh.due(t0 + 2)).toEqual(['ask:2'])
    await fresh.rebuild([]); expect(await fresh.pending()).toEqual([])
  })
})
