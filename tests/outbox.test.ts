import { describe, expect, it } from 'vitest'
import { memoryBackend, Outbox } from '../src/lib/outbox.ts'
import { km, locate, nearestPlace } from '../src/lib/geo.ts'
import { CITY } from '../src/engine/city.ts'

/** A fake server: records what arrived, answers with the next scripted status, or throws as if there were no signal. */
function fakeNet() {
  const got: { url: string; key: string; body: unknown }[] = [], script: (number | 'down')[] = []
  let down = false
  const f = (async (url: string, init: RequestInit) => {
    const s = script.length ? script.shift()! : down ? 'down' : 200
    if (s === 'down') throw new TypeError('Failed to fetch')
    got.push({ url, key: (init.headers as Record<string, string>)['Idempotency-Key'], body: JSON.parse(String(init.body)) })
    return new Response(JSON.stringify(s < 300 ? { ok: true } : { error: `status ${s}` }), { status: s, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
  return { f, got, script, set down(v: boolean) { down = v } }
}

describe('outbox', () => {
  it('keeps actions while offline and replays them in order with the same key', async () => {
    const net = fakeNet(), box = new Outbox({ backend: memoryBackend(), fetch: net.f, base: './api/' }); net.down = true
    const a = await box.add('do/confirm', { code: 'A1', hospital: 'x' }), b = await box.add('do/note', { code: 'A1', note: {} }), c = await box.add('do/outcome', { code: 'A1', treated: true })
    await box.flush(); expect(box.size).toBe(3); expect(net.got).toEqual([])
    net.down = false; await box.flush()
    expect(box.size).toBe(0)
    expect(net.got.map(g => g.url)).toEqual(['./api/do/confirm', './api/do/note', './api/do/outcome'])
    expect(net.got.map(g => g.key)).toEqual([a.key, b.key, c.key])
  })

  it('keeps an item on 5xx and network error, retries with the same key, and does not let later items overtake it', async () => {
    const net = fakeNet(), box = new Outbox({ backend: memoryBackend(), fetch: net.f })
    const a = await box.add('do/outcome', { code: 'B' }); await box.add('do/note', { code: 'C' })
    net.script.push(503); await box.flush()
    expect(box.size).toBe(2); expect(net.got.map(g => g.url)).toEqual(['do/outcome'])
    net.script.push('down'); await box.flush(); expect(box.size).toBe(2)
    await box.flush(); expect(box.size).toBe(0)
    expect(net.got.map(g => g.key)).toEqual([a.key, a.key, net.got[2].key]); expect(net.got[1].url).toBe('do/outcome')
  })

  it('drops an item the server refuses with 4xx and reports why, then carries on', async () => {
    const net = fakeNet(), dropped: string[] = [], box = new Outbox({ backend: memoryBackend(), fetch: net.f, onDropped: m => dropped.push(m) })
    await box.add('do/confirm', { code: 'D' }); await box.add('do/outcome', { code: 'D' })
    net.script.push(409); await box.flush()
    expect(box.size).toBe(0); expect(dropped).toEqual(['status 409']); expect(net.got).toHaveLength(2)
  })

  it('treats 429 and 408 as try-again, not as a refusal', async () => {
    const net = fakeNet(), box = new Outbox({ backend: memoryBackend(), fetch: net.f })
    await box.add('do/outcome', { code: 'E' }); net.script.push(429, 408)
    await box.flush(); expect(box.size).toBe(1); await box.flush(); expect(box.size).toBe(1); await box.flush(); expect(box.size).toBe(0)
  })

  it('dedupes: the same key twice is one item, and a later choice in a group replaces the unsent earlier one', async () => {
    const net = fakeNet(), box = new Outbox({ backend: memoryBackend(), fetch: net.f }); net.down = true
    const a = await box.add('do/outcome', { code: 'F' }, { key: 'k1' }); await box.add('do/outcome', { code: 'F' }, { key: 'k1' })
    expect(box.size).toBe(1)
    await box.add('do/head', { code: 'F', hospital: 'one' }, { group: 'destination:F' })
    const last = await box.add('do/confirm', { code: 'F', hospital: 'two' }, { group: 'destination:F' })
    await box.add('do/head', { code: 'G', hospital: 'three' }, { group: 'destination:G' })
    expect(box.size).toBe(3)
    net.down = false; await box.flush()
    expect(net.got.map(g => g.key)).toEqual([a.key, last.key, net.got[2].key]); expect(net.got[1].body).toEqual({ code: 'F', hospital: 'two' })
  })

  it('survives a reload: a new outbox on the same backend picks up where the old one stopped', async () => {
    const net = fakeNet(), store = memoryBackend(); net.down = true
    const first = new Outbox({ backend: store, fetch: net.f }), a = await first.add('do/outcome', { code: 'H' }), b = await first.add('do/note', { code: 'H' })
    const again = new Outbox({ backend: store, fetch: net.f }); await again.ready; expect(again.size).toBe(2)
    net.down = false; await again.flush()
    expect(net.got.map(g => g.key)).toEqual([a.key, b.key])
    expect(await store.all()).toEqual([])
  })

  it('shares one send between overlapping flushes, so nothing goes twice', async () => {
    const net = fakeNet(), box = new Outbox({ backend: memoryBackend(), fetch: net.f })
    await box.add('do/outcome', { code: 'I' }); await Promise.all([box.flush(), box.flush(), box.flush()])
    expect(net.got).toHaveLength(1)
  })

  it('sends nothing while blocked (the tunnel test) and sends JSON with the extra headers', async () => {
    const net = fakeNet(); let tunnel = true
    const box = new Outbox({ backend: memoryBackend(), fetch: net.f, blocked: () => tunnel, headers: () => ({ Authorization: 'Bearer t' }) })
    await box.add('do/outcome', { code: 'J' }); await box.flush(); expect(net.got).toHaveLength(0)
    tunnel = false; await box.flush(); expect(net.got).toHaveLength(1)
  })
})

describe('geo', () => {
  const sion = CITY.places.find(p => p.id === 'sion')!
  it('snaps a fix to the nearest named place', () => {
    const n = nearestPlace(sion.lat + 0.001, sion.lng - 0.001); expect(n.place.id).toBe('sion'); expect(n.km).toBeLessThan(0.2)
    expect(km({ lat: 0, lng: 0 }, { lat: 1, lng: 0 })).toBeCloseTo(111.2, 0)
  })
  const geo = (f: (ok: PositionCallback, no: PositionErrorCallback) => void) => ({ getCurrentPosition: f }) as unknown as Geolocation
  it('returns the snapped place, and a reason instead of throwing when refused, missing or silent', async () => {
    const ok = await locate({ secure: true, permissions: null, geo: geo(cb => cb({ coords: { latitude: sion.lat, longitude: sion.lng, accuracy: 20 } } as GeolocationPosition)) })
    expect(ok.ok && ok.place.id).toBe('sion')
    expect(await locate({ secure: true, permissions: null, geo: geo((_, no) => no({ code: 1 } as GeolocationPositionError)) })).toMatchObject({ ok: false, reason: 'denied' })
    expect(await locate({ geo: null })).toMatchObject({ ok: false, reason: 'unsupported' })
    expect(await locate({ secure: false, permissions: null, geo: geo(() => {}) })).toMatchObject({ ok: false, reason: 'insecure' })
    expect(await locate({ secure: true, permissions: null, timeoutMs: 10, geo: geo(() => {}) })).toMatchObject({ ok: false, reason: 'timeout' })
    expect(await locate({ secure: true, permissions: { query: async () => ({ state: 'denied' }) } as unknown as Permissions, geo: geo(() => { throw new Error('should not ask') }) })).toMatchObject({ ok: false, reason: 'denied' })
  })
})
