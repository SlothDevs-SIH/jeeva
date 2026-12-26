/* Job queue, circuit breaker and outbox: the slow, unreliable work (phone calls, SMS, timeouts)
   moved off the request path so a screen never waits on a provider.
   In-process, in the spirit of BullMQ: named handlers, delayed jobs, retries with exponential
   backoff, a dead-letter list, dedupe by job id. Delivery is at-least-once (a job can run twice
   if a worker dies mid-job), so every handler must be idempotent.
   Jobs live in memory and are lost on restart; that is why "call needed" is saved durably first
   and the Outbox re-feeds the queue from it. The clock is injectable and tick() runs one pass,
   so tests drive time by hand; start() runs passes on a real timer. */

export interface Job<P = unknown> {
  id: string; name: string; payload: P
  attempts: number; maxAttempts: number
  runAt: number; createdAt: number; lastError?: string
}
export type Handler<P = any> = (payload: P, job: Job<P>) => unknown
export interface QueueOptions {
  now?: () => number
  /** Retry n waits baseMs * factor^(n-1), capped at maxMs: 1 s, 2 s, 4 s ... by default. */
  backoff?: { baseMs?: number; factor?: number; maxMs?: number }
  maxAttempts?: number
  /** Handlers run at once per pass. */
  concurrency?: number
  /** How long a finished job id still blocks a repeat enqueue. */
  dedupeMs?: number
  onEvent?: (event: 'done' | 'retry' | 'dead', job: Job) => void
}
export interface EnqueueOptions { jobId?: string; delayMs?: number; maxAttempts?: number }

/** Thrown by a handler when retrying cannot help (a wrong number, a bad payload): goes straight to dead letter. */
export class Permanent extends Error { constructor(m: string) { super(m); this.name = 'Permanent' } }

export class JobQueue {
  private handlers = new Map<string, Handler>()
  private waiting = new Map<string, Job>()
  private active = new Set<string>()
  private deadJobs = new Map<string, Job>()
  private finished = new Map<string, number>() // job id -> when done, for dedupe
  private counts = { enqueued: 0, deduped: 0, done: 0, failed: 0, retried: 0, dead: 0 }
  private seq = 0
  private timer: ReturnType<typeof setInterval> | null = null
  private running: Promise<number> | null = null
  private o: Required<Omit<QueueOptions, 'onEvent' | 'backoff'>> & { backoff: Required<NonNullable<QueueOptions['backoff']>>; onEvent?: QueueOptions['onEvent'] }

  constructor(o: QueueOptions = {}) {
    this.o = {
      now: o.now ?? Date.now, maxAttempts: o.maxAttempts ?? 5, concurrency: o.concurrency ?? 4, dedupeMs: o.dedupeMs ?? 864e5,
      backoff: { baseMs: o.backoff?.baseMs ?? 1000, factor: o.backoff?.factor ?? 2, maxMs: o.backoff?.maxMs ?? 5 * 60_000 }, onEvent: o.onEvent,
    }
  }

  handle<P>(name: string, fn: Handler<P>) { this.handlers.set(name, fn as Handler); return this }

  /** Adds a job. A jobId already waiting, running, dead, or done within dedupeMs is not added again:
      that is what makes "queue the call for ask 881" safe to repeat. */
  enqueue<P>(name: string, payload: P, e: EnqueueOptions = {}): { id: string; added: boolean } {
    const now = this.o.now(), id = e.jobId ?? `${name}:${now}:${++this.seq}`
    this.prune(now)
    if (this.waiting.has(id) || this.active.has(id) || this.deadJobs.has(id) || this.finished.has(id)) { this.counts.deduped++; return { id, added: false } }
    this.waiting.set(id, { id, name, payload, attempts: 0, maxAttempts: e.maxAttempts ?? this.o.maxAttempts, runAt: now + Math.max(0, e.delayMs ?? 0), createdAt: now })
    this.counts.enqueued++
    return { id, added: true }
  }
  private prune(now: number) { for (const [id, at] of this.finished) if (now - at >= this.o.dedupeMs) this.finished.delete(id); else break } // Map keeps insertion (= finish) order

  backoffMs(attempt: number) { const b = this.o.backoff; return Math.min(b.maxMs, b.baseMs * b.factor ** (attempt - 1)) }

  /** One pass: runs every job due now (up to `concurrency` at a time) and resolves with how many ran.
      Passes never overlap: a second call while one runs gets the same promise. */
  tick(): Promise<number> {
    if (this.running) return this.running
    this.running = this.pass().finally(() => { this.running = null })
    return this.running
  }
  private async pass() {
    const now = this.o.now()
    const due = [...this.waiting.values()].filter(j => j.runAt <= now).sort((a, b) => a.runAt - b.runAt)
    let i = 0
    const worker = async () => { while (i < due.length) await this.run(due[i++]) }
    await Promise.all(Array.from({ length: Math.min(this.o.concurrency, due.length) }, worker))
    return due.length
  }
  private async run(job: Job) {
    this.waiting.delete(job.id); this.active.add(job.id); job.attempts++
    try {
      const h = this.handlers.get(job.name)
      if (!h) throw new Error('No handler for ' + job.name)
      await h(job.payload, job)
      this.active.delete(job.id); this.finished.set(job.id, this.o.now()); this.counts.done++
      this.o.onEvent?.('done', job)
    } catch (e) {
      this.active.delete(job.id); this.counts.failed++
      job.lastError = e instanceof Error ? e.message : String(e)
      if (e instanceof Permanent || job.attempts >= job.maxAttempts) { this.deadJobs.set(job.id, job); this.counts.dead++; this.o.onEvent?.('dead', job) }
      else { job.runAt = this.o.now() + this.backoffMs(job.attempts); this.waiting.set(job.id, job); this.counts.retried++; this.o.onEvent?.('retry', job) }
    }
  }

  start(intervalMs = 250) {
    if (this.timer) return
    // A failing pass is logged, never thrown into the timer, so the loop keeps going.
    this.timer = setInterval(() => { this.tick().catch(e => console.error('Queue pass failed:', e)) }, intervalMs)
    this.timer.unref?.()
  }
  /** Stops the timer and waits for the pass in progress, so shutdown does not cut a call in half. */
  async stop() { if (this.timer) clearInterval(this.timer); this.timer = null; await this.running }

  /** Dead-letter list, for a person to inspect. */
  dead(): Job[] { return [...this.deadJobs.values()].map(j => ({ ...j })) }
  /** Puts a dead job back with fresh attempts. False if there is no such dead job. */
  retryDead(id: string) {
    const j = this.deadJobs.get(id); if (!j) return false
    this.deadJobs.delete(id); this.waiting.set(id, { ...j, attempts: 0, runAt: this.o.now() }); return true
  }
  removeDead(id: string) { return this.deadJobs.delete(id) }
  /** Waiting jobs, soonest first (for tests and the control screen). */
  pending(): Job[] { return [...this.waiting.values()].sort((a, b) => a.runAt - b.runAt).map(j => ({ ...j })) }

  /** Counters for /metrics. enqueued..dead only ever rise; waiting/active/deadNow are current sizes. */
  stats() { return { ...this.counts, waiting: this.waiting.size, active: this.active.size, deadNow: this.deadJobs.size } }
}

/* ---------- Circuit breaker ---------- */

export type BreakerState = 'closed' | 'open' | 'half-open'
export class BreakerOpen extends Error { constructor(name: string) { super(name + ' is resting after repeated failures'); this.name = 'BreakerOpen' } }

/** Wraps a provider. After `threshold` failures in a row it opens: calls fail fast (or go to the fallback,
    e.g. SMS) for `cooldownMs`. Then one trial call is let through (half-open): success closes it, failure reopens it.
    Failing fast matters because a ringing timeout is 40 seconds the patient does not have. */
export class CircuitBreaker {
  readonly name: string
  private threshold: number; private cooldownMs: number; private now: () => number
  private failures = 0; private openedAt = 0; private isOpen = false; private trial = false
  private counts = { calls: 0, failures: 0, opens: 0, shortCircuits: 0, fallbacks: 0 }
  constructor(o: { name?: string; threshold?: number; cooldownMs?: number; now?: () => number } = {}) {
    this.name = o.name ?? 'provider'; this.threshold = o.threshold ?? 5; this.cooldownMs = o.cooldownMs ?? 30_000; this.now = o.now ?? Date.now
  }
  get state(): BreakerState { return !this.isOpen ? 'closed' : this.now() - this.openedAt >= this.cooldownMs ? 'half-open' : 'open' }

  /** Runs fn through the breaker. With a fallback, any failure (open, or fn threw) is answered by the fallback;
      without one, it throws (BreakerOpen when short-circuited). */
  async call<T>(fn: () => Promise<T> | T, fallback?: (err: unknown) => Promise<T> | T): Promise<T> {
    const s = this.state
    if (s === 'open' || (s === 'half-open' && this.trial)) {
      this.counts.shortCircuits++
      const err = new BreakerOpen(this.name)
      if (fallback) { this.counts.fallbacks++; return fallback(err) }
      throw err
    }
    if (s === 'half-open') this.trial = true
    this.counts.calls++
    try {
      const v = await fn()
      this.failures = 0; this.isOpen = false; this.trial = false
      return v
    } catch (e) {
      this.counts.failures++; this.failures++
      if (s === 'half-open' || this.failures >= this.threshold) { this.counts.opens++; this.isOpen = true; this.openedAt = this.now(); this.trial = false }
      if (fallback) { this.counts.fallbacks++; return fallback(e) }
      throw e
    }
  }
  reset() { this.failures = 0; this.isOpen = false; this.trial = false }
  stats() { return { state: this.state, consecutiveFailures: this.failures, ...this.counts } }
}

/* ---------- Outbox ---------- */

export interface OutboxOptions<R> {
  /** Rows saved durably with the request ("call needed") and not yet marked sent. */
  fetchPending: (limit: number) => Promise<R[]> | R[]
  /** Marks one row sent, so the next drain skips it. */
  markSent: (row: R) => Promise<unknown> | unknown
  /** The job for a row. jobId must be stable per row (e.g. the row id): it is what stops a double call. */
  toJob: (row: R) => { name: string; payload: unknown; jobId: string; delayMs?: number }
  limit?: number
}

/** Outbox pattern: the request and its "call needed" row are saved in one durable write; drain() moves pending
    rows into the queue. If we crash after enqueue but before markSent, the row is drained again, and the
    stable jobId makes that repeat a no-op. Storage-agnostic: the log, PostgreSQL or a test array. */
export class Outbox<R> {
  private q: JobQueue; private o: OutboxOptions<R>; private running: ReturnType<Outbox<R>['pass']> | null = null
  constructor(queue: JobQueue, o: OutboxOptions<R>) { this.q = queue; this.o = o }
  /** Overlapping calls share one pass, so a row is never marked twice by this process. */
  drain() {
    if (this.running) return this.running
    this.running = this.pass().finally(() => { this.running = null })
    return this.running
  }
  private async pass() {
    let queued = 0, repeats = 0, marked = 0
    for (const row of await this.o.fetchPending(this.o.limit ?? 100)) {
      const j = this.o.toJob(row)
      if (this.q.enqueue(j.name, j.payload, { jobId: j.jobId, delayMs: j.delayMs }).added) queued++; else repeats++
      await this.o.markSent(row); marked++
    }
    return { queued, repeats, marked }
  }
}
