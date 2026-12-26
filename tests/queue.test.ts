import { describe, expect, it } from 'vitest'
import { BreakerOpen, CircuitBreaker, JobQueue, Outbox, Permanent } from '../server/queue.ts'
const clock = (t = 1_000_000) => { const c = { t, now: () => c.t, tick: (ms: number) => { c.t += ms } }; return c }
const setup = (o = {}) => { const c = clock(); return { c, q: new JobQueue({ now: c.now, ...o }) } }

describe('job queue', () => {
  it('runs a job once and counts it', async () => {
    const { q } = setup(), got: unknown[] = []
    q.handle<{ hospital: string }>('call', p => { got.push(p.hospital) })
    expect(q.enqueue('call', { hospital: 'riverbank' }).added).toBe(true)
    expect(await q.tick()).toBe(1); expect(await q.tick()).toBe(0); expect(got).toEqual(['riverbank'])
    expect(q.stats()).toMatchObject({ enqueued: 1, done: 1, failed: 0, retried: 0, dead: 0, waiting: 0, active: 0 })
  })
  it('retries with exponential backoff (1 s, 2 s, 4 s) and succeeds', async () => {
    const { c, q } = setup(), runs: number[] = []
    q.handle('call', () => { runs.push(c.t); if (runs.length < 4) throw new Error('provider busy') })
    q.enqueue('call', {}, { jobId: 'ask:881' }); const t0 = c.t
    for (let ms = 0; ms < 10_000; ms += 100) { await q.tick(); c.tick(100) }
    expect(runs.map(t => t - t0)).toEqual([0, 1000, 3000, 7000])
    expect(q.stats()).toMatchObject({ done: 1, failed: 3, retried: 3, dead: 0 })
    expect(q.backoffMs(1)).toBe(1000); expect(q.backoffMs(5)).toBe(16000)
    expect(new JobQueue({ backoff: { baseMs: 500, factor: 3, maxMs: 2000 } }).backoffMs(3)).toBe(2000)
  })
  it('parks a job in dead letter after max attempts; it can be inspected and retried', async () => {
    const { c, q } = setup({ maxAttempts: 3 }); let fail = true, runs = 0
    q.handle('sms', () => { runs++; if (fail) throw new Error('DLT template rejected') })
    q.enqueue('sms', { to: 'x' }, { jobId: 'sms:1' })
    for (let i = 0; i < 20; i++) { await q.tick(); c.tick(1000) }
    expect(runs).toBe(3); expect(q.stats()).toMatchObject({ failed: 3, retried: 2, dead: 1, deadNow: 1, waiting: 0 })
    const [d] = q.dead(); expect(d).toMatchObject({ id: 'sms:1', attempts: 3, lastError: 'DLT template rejected', payload: { to: 'x' } })
    expect(q.enqueue('sms', {}, { jobId: 'sms:1' }).added).toBe(false) // dead still blocks a duplicate
    fail = false; expect(q.retryDead('sms:1')).toBe(true); expect(q.retryDead('sms:1')).toBe(false)
    await q.tick(); expect(runs).toBe(4); expect(q.stats()).toMatchObject({ done: 1, deadNow: 0 })
  })
  it('a Permanent error skips the retries; a job with no handler yet is retried', async () => {
    const { q } = setup()
    q.handle('call', () => { throw new Permanent('number not in service') })
    q.enqueue('call', {}); q.enqueue('nobody', {})
    await q.tick(); expect(q.dead().map(j => j.lastError)).toEqual(['number not in service']); expect(q.pending()[0]).toMatchObject({ name: 'nobody', attempts: 1, lastError: 'No handler for nobody' })
  })
  it('dedupes by jobId while waiting, running and after done, until dedupeMs passes', async () => {
    const { c, q } = setup({ dedupeMs: 60_000 }); let runs = 0
    q.handle('call', async () => { runs++; expect(q.enqueue('call', {}, { jobId: 'ask:7' }).added).toBe(false) })
    expect(q.enqueue('call', {}, { jobId: 'ask:7' }).added).toBe(true); expect(q.enqueue('call', {}, { jobId: 'ask:7' })).toEqual({ id: 'ask:7', added: false })
    await q.tick(); expect(q.enqueue('call', {}, { jobId: 'ask:7' }).added).toBe(false); await q.tick(); expect(runs).toBe(1)
    c.tick(60_000); expect(q.enqueue('call', {}, { jobId: 'ask:7' }).added).toBe(true)
    expect(q.stats().deduped).toBe(3)
  })
  it('a delayed job waits for its time; due jobs run soonest first', async () => {
    const { c, q } = setup(), order: string[] = []
    q.handle<string>('timeout', p => { order.push(p) })
    q.enqueue('timeout', 'b', { delayMs: 40_000 }); q.enqueue('timeout', 'a', { delayMs: 20_000 })
    c.tick(39_999); await q.tick(); expect(order).toEqual(['a']); expect(q.pending().map(j => j.payload)).toEqual(['b'])
    c.tick(1); await q.tick(); expect(order).toEqual(['a', 'b'])
  })
  it('runs up to `concurrency` handlers at once and passes never overlap', async () => {
    const { q } = setup({ concurrency: 2 }); let now = 0, peak = 0
    q.handle('call', async () => { now++; peak = Math.max(peak, now); await new Promise(r => setTimeout(r, 5)); now-- })
    for (let i = 0; i < 5; i++) q.enqueue('call', i)
    const [a, b] = await Promise.all([q.tick(), q.tick()]); expect(a).toBe(5); expect(b).toBe(5); expect(peak).toBe(2)
  })
  it('start/stop drive it on a real timer and stop waits for the running pass', async () => {
    const q = new JobQueue(); let done = 0
    q.handle('call', async () => { await new Promise(r => setTimeout(r, 30)); done++ })
    q.enqueue('call', {}); q.start(5); q.start(5)
    await new Promise(r => setTimeout(r, 15)); await q.stop(); expect(done).toBe(1)
  })
})

describe('circuit breaker', () => {
  it('opens after repeated failures, fails fast to the SMS fallback, half-opens after cooldown, then closes', async () => {
    const c = clock(), b = new CircuitBreaker({ name: 'telephony', threshold: 3, cooldownMs: 30_000, now: c.now })
    let up = false, calls = 0, sms = 0
    const call = () => { calls++; if (!up) throw new Error('503'); return 'called' }, fallback = () => { sms++; return 'sms' }
    for (let i = 0; i < 3; i++) expect(await b.call(call, fallback)).toBe('sms')
    expect(b.state).toBe('open'); expect(calls).toBe(3)
    expect(await b.call(call, fallback)).toBe('sms'); expect(calls).toBe(3) // fail fast: the provider is not touched
    await expect(b.call(call)).rejects.toBeInstanceOf(BreakerOpen)
    c.tick(30_000); expect(b.state).toBe('half-open')
    expect(await b.call(call, fallback)).toBe('sms'); expect(calls).toBe(4); expect(b.state).toBe('open') // trial failed: rests again
    c.tick(30_000); up = true
    expect(await b.call(call, fallback)).toBe('called'); expect(b.state).toBe('closed')
    expect(b.stats()).toMatchObject({ state: 'closed', consecutiveFailures: 0, opens: 2, shortCircuits: 2, fallbacks: 5 }); expect(sms).toBe(5)
  })
  it('lets only one trial call through while half-open, and a success resets the failure count', async () => {
    const c = clock(), b = new CircuitBreaker({ threshold: 2, cooldownMs: 1000, now: c.now })
    const bad = () => { throw new Error('x') }
    await b.call(bad).catch(() => {}); await b.call(() => 1); await b.call(bad).catch(() => {}); expect(b.state).toBe('closed')
    await b.call(bad).catch(() => {}); expect(b.state).toBe('open'); c.tick(1000)
    let release!: () => void; const slow = new Promise<number>(r => { release = () => r(1) })
    const trial = b.call(() => slow)
    await expect(b.call(() => 2)).rejects.toBeInstanceOf(BreakerOpen)
    release(); expect(await trial).toBe(1); expect(b.state).toBe('closed')
  })
  it('wraps a queue handler: provider down means SMS goes out and the job still completes', async () => {
    const c = clock(), q = new JobQueue({ now: c.now }), b = new CircuitBreaker({ threshold: 2, now: c.now }), sent: string[] = []
    q.handle<string>('ask', h => b.call(() => { throw new Error('provider down') }, () => { sent.push('sms:' + h) }))
    for (const h of ['a', 'b', 'c']) q.enqueue('ask', h)
    await q.tick(); expect(sent).toEqual(['sms:a', 'sms:b', 'sms:c']); expect(q.stats().done).toBe(3); expect(b.stats()).toMatchObject({ state: 'open', calls: 2, shortCircuits: 1 })
  })
})

describe('outbox', () => {
  type Row = { id: string; hospital: string; sent: boolean }
  const rows = (): Row[] => [{ id: 'ask:1', hospital: 'riverbank', sent: false }, { id: 'ask:2', hospital: 'tidewater', sent: false }]
  const outbox = (q: JobQueue, db: Row[], markSent = (r: Row) => { db.find(x => x.id === r.id)!.sent = true }) =>
    new Outbox<Row>(q, { fetchPending: n => db.filter(r => !r.sent).slice(0, n), markSent, toJob: r => ({ name: 'call', payload: r.hospital, jobId: 'call:' + r.id }) })

  it('moves pending rows into the queue and marks each sent exactly once', async () => {
    const q = new JobQueue(), db = rows(), called: string[] = [], marks: string[] = []
    q.handle<string>('call', h => { called.push(h) })
    const o = outbox(q, db, r => { marks.push(r.id); db.find(x => x.id === r.id)!.sent = true })
    const [a, b] = await Promise.all([o.drain(), o.drain()]) // overlapping drains share one pass
    expect(a).toEqual({ queued: 2, repeats: 0, marked: 2 }); expect(b).toBe(a)
    expect(await o.drain()).toEqual({ queued: 0, repeats: 0, marked: 0 })
    await q.tick(); expect(called).toEqual(['riverbank', 'tidewater']); expect(marks).toEqual(['ask:1', 'ask:2'])
  })
  it('a crash between enqueue and markSent re-drains the row, and the jobId stops a second call', async () => {
    const q = new JobQueue(), db = rows(), called: string[] = []; let crash = true
    q.handle<string>('call', h => { called.push(h) })
    const o = outbox(q, db, r => { if (crash) throw new Error('crash'); db.find(x => x.id === r.id)!.sent = true })
    await expect(o.drain()).rejects.toThrow('crash'); await q.tick(); expect(called).toEqual(['riverbank'])
    crash = false; expect(await o.drain()).toEqual({ queued: 1, repeats: 1, marked: 2 })
    await q.tick(); expect(called).toEqual(['riverbank', 'tidewater']); expect(db.every(r => r.sent)).toBe(true)
  })
})
