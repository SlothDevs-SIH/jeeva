/* The orchestrator: one request from "ask three hospitals" to "treated at the door", over the durable store, the call
   service, the job queue and fast memory (study guide sections 3, 6, 7 and 17).

   Who holds what:
   - The store (SQLite) holds the truth: requests, asks, beds and every event. A restart rebuilds everything else from it.
   - The call service holds the live phone state of each ask (ringing, key pressed, PIN tries). Every change it makes is
     copied into the store at once, so the store's ask status is what screens and statistics read.
   - Fast memory holds idempotency records, rate counts, deadlines (a sorted set) and the request:{id} live channel.
   - The queue runs the slow phone calls off the request path, with retries, a dead-letter list and a circuit breaker.

   The ranking is the engine's own (score.ts rank over the same Network the screens use), so the REST flow and the demo
   screens order hospitals the same way. Nothing here stores a patient's name, phone or address. */
import { randomInt } from 'node:crypto'
import type { Network } from '../src/engine/network.ts'
import { P } from '../src/engine/params.ts'
import { rank } from '../src/engine/score.ts'
import type { Need } from '../src/engine/types.ts'
import { authorize, hashPin, verifyPin, type Claims } from './auth.ts'
import { Deadlines, idempotent, rateLimit, type FastMem } from './fastmem.ts'
import { BreakerOpen, CircuitBreaker, JobQueue, Outbox, Permanent } from './queue.ts'
import { Conflict, IllegalTransition, NotFound, type AskRow, type AskStatus, type Store } from './store.ts'
import { CallError, CallService, SimulatedProvider, type Behaviour, type CallState, type Change, type Contact } from './telephony.ts'
import { AGE_OF, idempotencyKey, SCHEMAS, validate, ValidationError } from './validate.ts'

export interface OrchestratorOptions {
  store: Store; mem: FastMem; net: Network
  /** How the simulated hospital phones behave. Default: each hospital acts out its city-pack manner. */
  provider?: { otherwise?: Behaviour; hospitals?: Record<string, Behaviour> }
  /** Ringing deadline before an ask counts as silent (call service). Default 40 s. */
  deadlineMs?: number
  /** A "possible" that no doctor accepts within this is released, so the crew is not left waiting on it. Default 10 min. */
  possibleMs?: number
  /** A confirmed bed is held this long; if the outcome never comes, the hold is returned. Default 45 min. */
  holdMin?: number
  queueMs?: number; sweepMs?: number; retryMs?: number
  /** Duty doctor PINs by hospital. Default: a random 6-digit PIN per hospital per start, shown on the control screen. */
  doctorPins?: Record<string, string>
  /** New requests per ambulance per minute. Default 30. */
  createLimit?: number
  breaker?: { threshold?: number; cooldownMs?: number }
}

/** An error the API turns into its HTTP status. */
export class HttpError extends Error { status: number; retryAfter?: number; constructor(status: number, m: string, retryAfter?: number) { super(m); this.status = status; this.retryAfter = retryAfter } }

const deskOf = (h: string) => `sim-desk:${h}`, doctorOf = (h: string) => `sim-doctor:${h}`
/** What the simulated phones do when nothing else is said: the hospital's own manner from the city pack, sped up. */
const mannerBehaviour = (m: { answer: 'yes' | 'no' | 'silent'; minutes: number }): Behaviour =>
  m.answer === 'silent' ? { kind: 'ring' } : { kind: 'answer', digit: m.answer === 'yes' ? '1' : '2', afterMs: 3000 + Math.min(10, m.minutes) * 1000 }
/** The store's ask status that matches a call state. 'link' has none: the store keeps the last real answer. */
const STORE_OF: Partial<Record<CallState, AskStatus>> = { ringing: 'ringing', possible: 'possible', refused: 'refused', silent: 'silent', failed: 'silent', accepted: 'accepted', released: 'released' }
const askNum = (id: string) => { if (!/^\d{1,12}$/.test(id)) throw new NotFound('No such ask'); return Number(id) }

export type Orchestrator = ReturnType<typeof createOrchestrator>

export function createOrchestrator(o: OrchestratorOptions) {
  const { store, mem, net } = o
  const possibleMs = o.possibleMs ?? 10 * 60_000, holdMs = (o.holdMin ?? 45) * 60_000
  const name = (h: string) => net.hospitals.find(x => x.id === h)?.name ?? h

  // ---- duty doctors: one user per hospital, PIN stored only as a hash. Hashing is slow on purpose, so it is done on first use.
  const pins = new Map<string, string>(net.hospitals.map(h => [h.id, o.doctorPins?.[h.id] ?? String(randomInt(0, 1e6)).padStart(6, '0')]))
  const hashes = new Map<string, string>()
  const pinHash = (h: string) => {
    let x = hashes.get(h)
    if (!x) { x = hashPin(pins.get(h) ?? String(randomInt(0, 1e9))); hashes.set(h, x); try { store.setUserPinHash({ id: `doctor-${h}`, role: 'hospital', hospitalId: h, pinHash: x }) } catch (e) { console.error('Could not save the doctor PIN hash:', (e as Error).message) } }
    return x
  }
  const checkDoctorPin = (h: string, pin: string) => typeof pin === 'string' && pins.has(h) && verifyPin(pin, pinHash(h))
  const contacts = (h: string): Contact | undefined => net.hospitals.some(x => x.id === h) ? { name: name(h), desk: deskOf(h), doctor: doctorOf(h), get pinHash() { return pinHash(h) } } : undefined

  // ---- phones: simulated provider -> call service; every change is mirrored into the store and published.
  const behaviour: Record<string, Behaviour> = {}
  for (const h of net.hospitals) behaviour[deskOf(h.id)] = o.provider?.hospitals?.[h.id] ?? o.provider?.otherwise ?? mannerBehaviour(h.manner)
  let calls: CallService
  const provider = new SimulatedProvider({ behaviour, onEvent: e => { if (closed) return; try { calls.handleWebhook(e) } catch (err) { console.error('Simulated phone event failed:', (err as Error).message) } } })
  calls = new CallService({ provider, contacts, deadlineMs: o.deadlineMs, onChange: c => onCall(c) })
  const deadlines = new Deadlines(mem, 'deadlines')

  function setStore(askId: number, to: AskStatus, extra: { doctor?: string; actor?: string } = {}) {
    try {
      const a = store.getAsk(askId); if (a.status === to) return
      // A call that failed before it rang still counts as a silent hospital: it passes through ringing first.
      if (to === 'silent' && a.status === 'queued') store.setAskStatus(askId, 'ringing', { actor: 'call-service' })
      store.setAskStatus(askId, to, { actor: 'call-service', ...extra })
    } catch (e) { if (!(e instanceof IllegalTransition || e instanceof Conflict || e instanceof NotFound)) console.error('Could not record an ask change:', (e as Error).message) }
  }
  let closed = false
  function onCall(c: Change) {
    if (closed) return // a simulated phone timer firing after shutdown
    if (c.type === 'state') {
      const id = Number(c.askId), to = STORE_OF[c.to]
      if (to) setStore(id, to, to === 'accepted' ? { doctor: c.doctor ?? undefined } : {})
      if (c.to === 'possible') void deadlines.add(`possible:${id}`, Date.now() + possibleMs).catch(() => {})
      else void deadlines.cancel(`possible:${id}`).catch(() => {})
      // The screens' ranking learns from every real answer at once; restarts relearn it from the store.
      const answer = c.to === 'accepted' ? 'yes' : c.to === 'refused' ? 'no' : c.to === 'silent' || c.to === 'failed' ? 'silent' : null
      if (answer) { const a = calls.get(c.askId), m = a?.ringingAt && a.answeredAt ? Math.round((a.answeredAt - a.ringingAt) / 6000) / 10 : null; net.learn(c.hospital, { daysAgo: 0, answer, minutes: answer === 'silent' ? null : m, kept: null }) }
    }
    publish(c.requestId)
  }

  // ---- queue: one job per ask, retried with backoff; dead letter or an open breaker means "skip the call, send the SMS".
  const breaker = new CircuitBreaker({ name: 'phone provider', threshold: o.breaker?.threshold ?? 5, cooldownMs: o.breaker?.cooldownMs ?? 30_000 })
  const queue = new JobQueue({ maxAttempts: 4, backoff: { baseMs: o.retryMs ?? 1000 }, onEvent: (ev, job) => { if (ev === 'dead') calls.giveUp((job.payload as { askId: string }).askId, 'The phone line could not be reached after several tries') } })
  queue.handle<{ askId: string }>('call', async ({ askId }) => {
    try { await breaker.call(() => calls.dial(askId)) } catch (e) {
      if (e instanceof BreakerOpen) return calls.giveUp(askId, 'The phone provider is failing, so an SMS was sent instead')
      if (e instanceof CallError && e.status === 404) throw new Permanent(e.message)
      throw e
    }
  })
  // Outbox: asks saved as 'queued' are the durable "call needed" rows. Draining re-feeds the queue from them, so a crash
  // between saving and queueing loses no call, and the stable job id makes a repeat drain harmless.
  const needOf = new Map<string, Need>()
  const outbox = new Outbox<AskRow>(queue, {
    fetchPending: () => store.liveAsks().filter(a => a.status === 'queued'),
    markSent: () => {},
    toJob: a => {
      let need = needOf.get(a.requestId); if (!need) { need = store.getRequest(a.requestId).need as Need; needOf.set(a.requestId, need) }
      calls.add({ askId: String(a.id), requestId: a.requestId, hospital: a.hospitalId, need })
      return { name: 'call', payload: { askId: String(a.id) }, jobId: `call:${a.id}` }
    },
  })
  queue.start(o.queueMs ?? 250)

  // ---- deadlines in fast memory (sorted set), swept every second; rebuilt from the store on start.
  async function sweep() {
    for (const k of await deadlines.due(Date.now())) {
      const [kind, id] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)]
      try {
        if (kind === 'possible' || kind === 'ringing') {
          const a = store.getAsk(Number(id))
          if (a.status !== kind) continue
          if (kind === 'possible') { if (calls.get(id)) calls.release(id); setStore(a.id, 'released') }
          else if (!calls.get(id)) setStore(a.id, 'silent') // a live call has its own ringing timer in the call service
          publish(a.requestId)
        } else if (kind === 'hold') {
          if (store.getRequest(id).status !== 'confirmed') continue
          store.releaseHold(id, 'hold-timer'); publish(id)
        }
      } catch (e) { console.error('A deadline could not be handled:', (e as Error).message) }
    }
  }
  let sweeping = false
  const sweepTimer = setInterval(() => { if (sweeping) return; sweeping = true; sweep().catch(e => console.error('Deadline sweep failed:', e)).finally(() => { sweeping = false }) }, o.sweepMs ?? 1000)
  sweepTimer.unref?.()

  /** After a restart: queued asks go back to the queue (outbox), other open asks and bed holds get their timers back. */
  async function rebuild() {
    const list: { askId: string; atMs: number }[] = []
    for (const a of store.liveAsks()) {
      const at = Date.parse(store.askChangedAt(a.id) ?? a.askedAt)
      if (a.status === 'ringing' && !calls.get(String(a.id))) list.push({ askId: `ringing:${a.id}`, atMs: at + (o.deadlineMs ?? 40_000) })
      else if (a.status === 'possible') list.push({ askId: `possible:${a.id}`, atMs: at + possibleMs })
      else if (a.status === 'confirmed') list.push({ askId: `hold:${a.requestId}`, atMs: Date.parse(store.confirmedAt(a.requestId) ?? a.askedAt) + holdMs })
    }
    await deadlines.rebuild(list)
    await outbox.drain()
    return list.length
  }
  const ready = rebuild().catch(e => { console.error('Timers could not be rebuilt from the store:', e); return 0 })

  // ---- views and live updates
  function holdUntil(requestId: string) { const at = store.confirmedAt(requestId); return at ? new Date(Date.parse(at) + holdMs).toISOString() : null }
  function view(requestId: string) {
    const r = store.getRequest(requestId), asks = store.asksFor(requestId), confirmed = asks.find(a => a.status === 'confirmed')
    return {
      requestId: r.id, status: r.status, need: r.need, ageBand: r.ageBand, createdAt: r.createdAt,
      asks: asks.map(a => { const c = calls.get(String(a.id)); return { askId: a.id, hospital: a.hospitalId, name: name(a.hospitalId), status: a.status, call: c?.state ?? null, reason: c?.reason ?? null, doctor: a.doctor, kept: a.kept, smsSent: c?.smsSent ?? false } }),
      hold: confirmed && r.status === 'confirmed' ? { hospital: confirmed.hospitalId, name: name(confirmed.hospitalId), until: holdUntil(requestId) } : null,
      fallback: calls.fallbackFor(requestId),
    }
  }
  function publish(requestId: string) {
    let msg: string; try { msg = JSON.stringify(view(requestId)) } catch { return }
    void mem.publish(`request:${requestId}`, msg).catch(() => {})
  }
  const subscribe = (requestId: string, fn: (msg: string) => void) => mem.subscribe(`request:${requestId}`, m => fn(m))

  function ownerCheck(claims: Claims, key: 'GET /api/requests/:id/stream' | 'POST /api/requests/:id/confirm' | 'POST /api/requests/:id/outcome', requestId: string) {
    store.getRequest(requestId) // 404 first: an unknown id is not a permission question
    authorize(claims, key, { owner: store.ownerOf(requestId) ?? undefined })
  }

  // ---- the flow
  function pickAndAsk(requestId: string, need: Need, from: number, actor: string) {
    const asked = new Set(store.asksFor(requestId).map(a => a.hospitalId))
    const ranked = rank({ from, need, conditions: net.conditions, hospitals: net.hospitals, reach: net.reach, inbound: store.inbound(), exclude: asked })
    return store.transaction(() => ranked.slice(0, P.lines).map(r => ({ ask: store.addAsk(requestId, r.id, actor), drive: Math.round(r.drive * 10) / 10 })))
  }
  const askOut = (x: { ask: AskRow; drive: number | null }) => ({ askId: x.ask.id, hospital: x.ask.hospitalId, name: name(x.ask.hospitalId), driveMin: x.drive })

  async function createRequest(claims: Claims, body: unknown, idemHeader: string | string[] | undefined) {
    authorize(claims, 'POST /api/requests')
    const key = idempotencyKey(idemHeader)
    const rl = await rateLimit(mem, `${claims.sub}:requests`, o.createLimit ?? 30, 60)
    if (!rl.ok) throw new HttpError(429, 'Too many requests. Wait a minute', rl.retryAfter)
    const b = validate(SCHEMAS.createRequest, body)
    const from = b.place ? (() => { const p = net.city.places.find(x => x.id === b.place); if (!p) throw new ValidationError('place is not a pick-up place we know'); return net.roads.nearest(p.lat, p.lng) })() : net.roads.nearest(b.location!.lat, b.location!.lng)
    const r = await idempotent(mem, `${claims.sub}:${key}`, 86_400, async () => {
      // The store keeps the key too, so a repeat after fast memory was lost still finds the first request.
      const made = store.transaction(() => {
        const req = store.createRequest({ need: b.need, ageBand: b.ageBand, idemKey: `${claims.sub}:${key}`, actor: claims.sub })
        return { req, asks: req.created ? pickAndAsk(req.id, b.need, from, claims.sub) : store.asksFor(req.id).map(ask => ({ ask, drive: null })) }
      })
      needOf.set(made.req.id, b.need)
      await outbox.drain()
      publish(made.req.id)
      return { requestId: made.req.id, status: 'asking', need: b.need, age: AGE_OF[b.ageBand], asks: made.asks.map(askOut) }
    })
    return { status: r.repeat ? 200 : 201, body: r.value }
  }

  function answer(claims: Claims, askId: string, body: unknown) {
    const ask = store.getAsk(askNum(askId))
    authorize(claims, 'POST /api/asks/:id/answer', { hospital: ask.hospitalId })
    const b = validate(SCHEMAS.answer, body)
    if (calls.get(askId)) calls.answer(askId, b.digit, b.reason)
    else { // an ask from before a restart: the phone call is gone, the screen answer still counts
      if (ask.status !== 'ringing') throw new HttpError(409, 'This ask is already answered or closed')
      setStore(ask.id, b.digit === '1' ? 'possible' : 'refused')
      if (b.digit === '1') void deadlines.add(`possible:${ask.id}`, Date.now() + possibleMs)
      publish(ask.requestId)
    }
    return askView(ask.id)
  }

  function accept(claims: Claims, askId: string, body: unknown) {
    const ask = store.getAsk(askNum(askId))
    authorize(claims, 'POST /api/asks/:id/accept', { hospital: ask.hospitalId })
    const b = validate(SCHEMAS.accept, body)
    if (calls.get(askId)) calls.accept(askId, b.doctor, b.pin)
    else {
      if (ask.status !== 'possible') throw new HttpError(409, 'Only a hospital that said maybe can accept')
      if (!checkDoctorPin(ask.hospitalId, b.pin)) throw new HttpError(403, 'That PIN is not right')
      setStore(ask.id, 'accepted', { doctor: b.doctor.trim() }); void deadlines.cancel(`possible:${ask.id}`); publish(ask.requestId)
    }
    return askView(ask.id)
  }
  function askView(id: number) { const a = store.getAsk(id), c = calls.get(String(id)); return { askId: a.id, requestId: a.requestId, hospital: a.hospitalId, status: a.status, call: c?.state ?? null, doctor: a.doctor } }

  function confirm(claims: Claims, requestId: string, body: unknown) {
    ownerCheck(claims, 'POST /api/requests/:id/confirm', requestId)
    const b = validate(SCHEMAS.confirm, body)
    const ask = store.asksFor(requestId).filter(a => a.hospitalId === b.hospital).at(-1)
    if (!ask) throw new NotFound('That hospital was not asked for this request')
    store.confirm(requestId, ask.id, 'icu', claims.sub) // one transaction: bed, confirm, release the others; 409 if no bed or not accepted
    for (const a of store.asksFor(requestId)) if (a.id !== ask.id) { calls.release(String(a.id)); void deadlines.cancel(`possible:${a.id}`) }
    void deadlines.add(`hold:${requestId}`, Date.now() + holdMs)
    publish(requestId)
    return { ok: true, requestId, hospital: ask.hospitalId, name: name(ask.hospitalId), holdUntil: holdUntil(requestId) }
  }

  async function outcome(claims: Claims, requestId: string, body: unknown) {
    ownerCheck(claims, 'POST /api/requests/:id/outcome', requestId)
    const b = validate(SCHEMAS.outcome, body)
    const conf = store.asksFor(requestId).find(a => a.status === 'confirmed' && a.kept === null)
    if (!conf) throw new Conflict('This request has no confirmed hospital waiting for an outcome')
    // A message delayed by a tunnel must not be booked against the wrong door.
    if (b.hospital !== undefined && b.hospital !== conf.hospitalId) throw new Conflict('This was about another hospital and was not recorded')
    store.recordOutcome(requestId, b.treated, claims.sub)
    void deadlines.cancel(`hold:${requestId}`)
    let reasked: ReturnType<typeof askOut>[] = []
    if (!b.treated) {
      // Turned away: ask again from that door, never the same hospital twice for one request.
      const need = store.getRequest(requestId).need as Need
      reasked = pickAndAsk(requestId, need, net.reach.nodes[conf.hospitalId], claims.sub).map(askOut)
      await outbox.drain()
    }
    publish(requestId)
    return { ok: true, requestId, status: store.getRequest(requestId).status, reasked, fallback: reasked.length ? null : b.treated ? null : calls.fallbackFor(requestId) }
  }

  // ---- the SMS fallback link (/a/:token): opened on the desk's phone after a missed call. No login: the one-time token is
  // the key, and it names one ask of one hospital, so it cannot answer for anyone else.
  function linkView(token: string) {
    const a = calls.peekSmsLink(token)
    return { hospital: a.hospital, name: name(a.hospital), need: a.need ?? null, call: a.state }
  }
  function answerLink(token: string, body: unknown) {
    const b = validate(SCHEMAS.answer, body) // bad input must not burn the one use
    const a = calls.redeemSmsLink(token)
    // Store and screens follow through onCall: silent -> possible | refused (store TRANSITIONS).
    const done = calls.answer(a.askId, b.digit, b.reason ?? (b.digit === '2' ? 'Said no by SMS link' : undefined))
    return { askId: Number(a.askId), requestId: a.requestId, hospital: a.hospital, name: name(a.hospital), call: done.state, status: store.getAsk(Number(a.askId)).status }
  }

  function webhook(e:{ callId: string; digit?: string; status: 'queued' | 'ringing' | 'answered' | 'busy' | 'no-answer' | 'failed' | 'completed' }) { return calls.handleWebhook(e) }

  async function close() { closed = true; clearInterval(sweepTimer); await queue.stop(); await ready }

  return {
    calls, provider, queue, breaker, deadlines, outbox, ready, pins, checkDoctorPin, contacts,
    view, subscribe, ownerCheck, createRequest, answer, accept, confirm, outcome, linkView, answerLink, webhook, close, sweep,
  }
}
