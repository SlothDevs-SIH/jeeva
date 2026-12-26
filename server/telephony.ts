/* The call service: how a hospital that has no screen open is asked. It rings the emergency desk with a
   recorded menu (IVR), listens for a key press (DTMF) through the provider's webhook, transfers a "1" to the
   duty doctor, and falls back to an SMS link and finally to phone numbers a person dials, plus 108.

   One state machine per ask (study guide sections 6 and 11). Any move not in MOVES is refused:
     queued  -placed->  ringing  (deadline starts)
     ringing -1-> possible (transfer to duty doctor)  -2-> refused  -timeout/no-answer/busy-> silent (SMS sent)
     ringing -failed-> failed (SMS sent)              silent|failed -SMS link opened-> link
     link    -1-> possible  -2-> refused              possible -PIN ok + name-> accepted
     any open state -request settled elsewhere-> released

   No real calls are placed in the demo: SimulatedProvider plays the hospital. The queue (server/queue.ts) calls
   `dial(askId)` as its job handler; dial throws when the provider fails so the queue can retry or trip its
   circuit breaker, and is a no-op when run twice, because the queue delivers at least once. */
import { createHash, randomBytes } from 'node:crypto'
import { verifyPin } from './auth.ts'

/* ---------- clock: injectable so tests and the demo can run 40 seconds in no time ---------- */
export interface Clock { now(): number; setTimer(fn: () => void, ms: number): unknown; clearTimer(handle: unknown): void }
export const realClock: Clock = { now: () => Date.now(), setTimer: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t }, clearTimer: h => clearTimeout(h as ReturnType<typeof setTimeout>) }
/** A clock that only moves when told. `advance(ms)` runs every timer that falls due, in time order, including ones set along the way. */
export class ManualClock implements Clock {
  t: number; private timers = new Map<number, { at: number; fn: () => void }>(); private next = 1
  constructor(start = 0) { this.t = start }
  now() { return this.t }
  setTimer(fn: () => void, ms: number) { const id = this.next++; this.timers.set(id, { at: this.t + Math.max(0, ms), fn }); return id }
  clearTimer(h: unknown) { this.timers.delete(h as number) }
  advance(ms: number) {
    const end = this.t + ms
    for (;;) {
      let id = 0, best = Infinity
      for (const [k, v] of this.timers) if (v.at <= end && v.at < best) { best = v.at; id = k }
      if (!id) break
      const due = this.timers.get(id)!; this.timers.delete(id); this.t = due.at; due.fn()
    }
    this.t = end
  }
}

/* ---------- provider ---------- */
export type CallStatus = 'queued' | 'ringing' | 'answered' | 'busy' | 'no-answer' | 'failed' | 'completed'
/** What the provider posts to /webhooks/telephony (after the gateway has checked its signature and shape). */
export interface WebhookEvent { callId: string; digit?: string; status: CallStatus }
export type Flow = 'ask'
/** The few things Jeeva needs from any phone company (Exotel, Twilio, ...). Every method may reject; callers expect that. */
export interface TelephonyProvider {
  /** Rings `to` with the recorded menu `flow`, speaking `meta` by text-to-speech. Resolves with the provider's call id. */
  placeCall(to: string, flow: Flow, meta: Record<string, string>): Promise<string>
  /** Hands the live call to another number: the duty doctor after a "1". */
  transfer(callId: string, to: string): Promise<void>
  sendSms(to: string, text: string): Promise<void>
}

/** How a simulated number behaves when rung. `afterMs` is when it happens after the call is placed. */
export type Behaviour =
  | { kind: 'answer'; digit: string; afterMs?: number }
  | { kind: 'busy' | 'no-answer' | 'failed'; afterMs?: number }
  | { kind: 'ring' } // rings until our own deadline gives up
  | { kind: 'error' } // the provider's API itself fails: placeCall rejects, for the queue to retry
export interface SimOptions {
  onEvent: (e: WebhookEvent) => void
  clock?: Clock
  behaviour?: Record<string, Behaviour>
  /** For numbers not in `behaviour`. Default: answer and press 1 after 8 seconds, like a willing desk. */
  otherwise?: Behaviour
}
/** Plays the hospitals' phones for the demo and tests. Nothing leaves the computer. Events arrive shaped like real webhooks. */
export class SimulatedProvider implements TelephonyProvider {
  calls = new Map<string, { to: string; flow: Flow; meta: Record<string, string>; transferredTo?: string }>()
  sms: { to: string; text: string }[] = []
  behaviour: Record<string, Behaviour>
  private o: SimOptions; private clock: Clock; private n = 0
  constructor(o: SimOptions) { this.o = o; this.clock = o.clock ?? realClock; this.behaviour = { ...o.behaviour } }
  set(number: string, b: Behaviour) { this.behaviour[number] = b }
  async placeCall(to: string, flow: Flow, meta: Record<string, string>) {
    const b = this.behaviour[to] ?? this.o.otherwise ?? { kind: 'answer', digit: '1', afterMs: 8000 }
    if (b.kind === 'error') throw new Error('Simulated provider is down')
    const callId = `SIM-${++this.n}`, emit = (e: Omit<WebhookEvent, 'callId'>, ms: number) => this.clock.setTimer(() => this.o.onEvent({ callId, ...e }), ms)
    this.calls.set(callId, { to, flow, meta })
    emit({ status: 'ringing' }, 0)
    if (b.kind === 'answer') { const at = b.afterMs ?? 8000; emit({ status: 'answered' }, at - 1); emit({ status: 'answered', digit: b.digit }, at) }
    else if (b.kind !== 'ring') emit({ status: b.kind }, b.afterMs ?? 20_000)
    return callId
  }
  async transfer(callId: string, to: string) { const c = this.calls.get(callId); if (!c) throw new Error('No such call'); c.transferredTo = to }
  async sendSms(to: string, text: string) { if (this.behaviour[to]?.kind === 'error') throw new Error('Simulated SMS failed'); this.sms.push({ to, text }) }
}

/* ---------- the call service ---------- */
export type CallState = 'queued' | 'ringing' | 'possible' | 'refused' | 'silent' | 'failed' | 'link' | 'accepted' | 'released'
type Move = 'placed' | 'press1' | 'press2' | 'timeout' | 'no-answer' | 'busy' | 'failed' | 'link' | 'accept' | 'release'
/** The whole state machine as data. A move not listed from a state is refused, which is what keeps a late or forged event harmless. */
export const MOVES: Record<CallState, Partial<Record<Move, CallState>>> = {
  queued: { placed: 'ringing', failed: 'failed', release: 'released' },
  ringing: { press1: 'possible', press2: 'refused', timeout: 'silent', 'no-answer': 'silent', busy: 'silent', failed: 'failed', release: 'released' },
  silent: { link: 'link', release: 'released' },
  failed: { link: 'link', release: 'released' },
  link: { press1: 'possible', press2: 'refused', release: 'released' },
  possible: { accept: 'accepted', release: 'released' },
  refused: {}, accepted: {}, released: {},
}
/** Ends where nothing more will happen without a person: these count towards needing the human fallback. */
const DEAD: CallState[] = ['refused', 'silent', 'failed', 'released']

/** A hospital's numbers and its duty doctor's PIN hash (from auth.hashPin). Never the plain PIN. */
export interface Contact { name: string; desk: string; doctor: string; pinHash: string }
export interface AskInput { askId: string; requestId: string; hospital: string; need?: string }
export interface AskCall extends AskInput {
  state: CallState; callId: string | null; reason: string | null; doctor: string | null
  ringingAt: number | null; answeredAt: number | null; updatedAt: number; pinTries: number; smsSent: boolean
}
export type Change =
  | { type: 'state'; askId: string; requestId: string; hospital: string; from: CallState; to: CallState; reason: string | null; doctor: string | null; at: number }
  | { type: 'note'; askId: string; requestId: string; hospital: string; note: string; at: number }
  | { type: 'fallback'; requestId: string; fallback: Fallback; at: number }
export interface Fallback { needed: boolean; dial: { hospital: string; name: string; phone: string }[]; emergency: '108' }
export type WebhookResult = { ok: true; state: CallState } | { ignored: 'duplicate' | 'unknown' | 'late' | 'key' | 'stale' }

/** An error with the HTTP status the server should send. */
export class CallError extends Error {
  status: 403 | 404 | 409 | 410 | 429
  constructor(status: 403 | 404 | 409 | 410 | 429, message: string) { super(message); this.status = status }
}

export interface CallServiceOptions {
  provider: TelephonyProvider
  contacts: (hospital: string) => Contact | undefined
  clock?: Clock
  /** How long the desk phone may ring before the ask counts as silent. Default 40 s. */
  deadlineMs?: number
  /** How long an SMS link works. Default 10 minutes. */
  linkTtlMs?: number
  /** Start of the link sent by SMS; the token is appended. */
  linkBase?: string
  /** Wrong PINs allowed per ask before accepting is locked. */
  maxPinTries?: number
  onChange?: (c: Change) => void
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

export class CallService {
  private asks = new Map<string, AskCall>()
  private byCall = new Map<string, string>()
  private seen = new Set<string>()
  private timers = new Map<string, unknown>()
  private dialing = new Set<string>()
  // Only a hash of each link token is kept, so a leaked memory dump or log does not hand out working links.
  private links = new Map<string, { askId: string; expires: number }>()
  private fellBack = new Set<string>()
  private o: Required<Omit<CallServiceOptions, 'onChange'>> & Pick<CallServiceOptions, 'onChange'>
  constructor(o: CallServiceOptions) {
    this.o = { ...o, clock: o.clock ?? realClock, deadlineMs: o.deadlineMs ?? 40_000, linkTtlMs: o.linkTtlMs ?? 10 * 60_000, linkBase: o.linkBase ?? 'http://localhost:4600/a/', maxPinTries: o.maxPinTries ?? 5 }
  }

  /** Registers an ask in state `queued`. Adding the same askId again is a no-op, so a replayed orchestrator step is harmless. */
  add(a: AskInput): AskCall {
    const had = this.asks.get(a.askId); if (had) return { ...had }
    const ask: AskCall = { ...a, state: 'queued', callId: null, reason: null, doctor: null, ringingAt: null, answeredAt: null, updatedAt: this.o.clock.now(), pinTries: 0, smsSent: false }
    this.asks.set(a.askId, ask); return { ...ask }
  }
  /** A copy of the ask, for screens and for the gateway's object-level check (`ask.hospital`). */
  get(askId: string): AskCall | undefined { const a = this.asks.get(askId); return a && { ...a } }
  forRequest(requestId: string): AskCall[] { return [...this.asks.values()].filter(a => a.requestId === requestId).map(a => ({ ...a })) }

  /** The queue's job handler. Rings the hospital desk. Rejects if the provider fails, so the queue retries; a second run after success does nothing. */
  async dial(askId: string): Promise<void> {
    const a = this.asks.get(askId); if (!a) throw new CallError(404, 'No such ask')
    if (a.state !== 'queued' || this.dialing.has(askId)) return
    const c = this.o.contacts(a.hospital)
    if (!c) { this.move(a, 'failed', 'No phone number for this hospital'); return void this.sms(a) }
    this.dialing.add(askId)
    try {
      const callId = await this.o.provider.placeCall(c.desk, 'ask', { askId, need: a.need ?? 'patient', hospital: c.name })
      if (a.state !== 'queued') return // released while the provider was answering
      a.callId = callId; this.byCall.set(callId, askId); a.ringingAt = this.o.clock.now()
      this.move(a, 'placed', null)
      this.timers.set(askId, this.o.clock.setTimer(() => { if (a.state === 'ringing') { this.move(a, 'timeout', 'No key pressed in time'); this.sms(a) } }, this.o.deadlineMs))
    } finally { this.dialing.delete(askId) }
  }
  /** For when the queue gives up or its circuit breaker is open: skip the call and go straight to SMS. */
  giveUp(askId: string, reason = 'The phone line could not be reached'): void {
    const a = this.asks.get(askId); if (!a || a.state !== 'queued') return
    this.move(a, 'failed', reason); this.sms(a)
  }

  /** Handles a provider webhook (signature and shape already checked). Repeats of the same callId+digit+status do nothing. */
  handleWebhook(e: WebhookEvent): WebhookResult {
    const askId = this.byCall.get(e.callId)
    // An unknown call is not remembered, so the provider's retry still works once dial() has recorded the id.
    if (!askId) return { ignored: 'unknown' }
    const key = `${e.callId}|${e.digit ?? ''}|${e.status}`
    if (this.seen.has(key)) return { ignored: 'duplicate' }
    this.seen.add(key)
    const a = this.asks.get(askId)!
    if (e.digit !== undefined) {
      if (e.digit !== '1' && e.digit !== '2') return { ignored: 'key' }
      // The call is over for us: a key pressed after the deadline is politely refused, never counted.
      if (a.state !== 'ringing') return { ignored: a.state === 'silent' || a.state === 'link' || a.state === 'failed' ? 'late' : 'stale' }
      a.answeredAt ??= this.o.clock.now()
      this.press(a, e.digit, 'phone')
      return { ok: true, state: a.state }
    }
    if (e.status === 'answered') { if (a.state === 'ringing') a.answeredAt ??= this.o.clock.now(); return { ok: true, state: a.state } }
    if (e.status === 'busy' || e.status === 'no-answer' || e.status === 'failed') {
      if (a.state !== 'ringing') return { ignored: 'stale' }
      this.move(a, e.status, e.status === 'busy' ? 'The line was busy' : e.status === 'no-answer' ? 'Nobody answered' : 'The call failed')
      this.sms(a); return { ok: true, state: a.state }
    }
    return { ok: true, state: a.state } // queued, ringing, completed: nothing to change
  }

  /** The desk answers on screen (or after opening the SMS link): '1' possible, '2' no. Same rules as a key press. */
  answer(askId: string, digit: '1' | '2', reason?: string): AskCall {
    const a = this.need(askId)
    if (a.state !== 'ringing' && a.state !== 'link') throw new CallError(409, a.state === 'silent' || a.state === 'failed' ? 'Too late: this ask has timed out' : 'This ask is already answered')
    a.answeredAt ??= this.o.clock.now()
    this.press(a, digit, 'screen', reason)
    return { ...a }
  }

  /** The named duty doctor accepts. Only from `possible`, only with the right PIN, and only with a name. A wrong PIN changes nothing. */
  accept(askId: string, doctor: string, pin: string): AskCall {
    const a = this.need(askId)
    if (a.state !== 'possible') throw new CallError(409, a.state === 'accepted' ? 'Already accepted' : 'Only a hospital that said maybe can accept')
    const name = typeof doctor === 'string' ? doctor.trim() : ''
    if (!name || name.length > 60) throw new CallError(409, 'The duty doctor must give a name')
    if (a.pinTries >= this.o.maxPinTries) throw new CallError(429, 'Too many wrong PINs. Ask the desk to call back')
    const c = this.o.contacts(a.hospital)
    if (!c || !verifyPin(pin, c.pinHash)) { a.pinTries++; throw new CallError(403, 'That PIN is not right') }
    a.doctor = name
    this.move(a, 'accept', null)
    return { ...a }
  }

  /** Where SMS links point. The server sets it once it knows its real address (a LAN IP or PUBLIC_URL), since a link to
      localhost is useless on the desk's phone. Only links sent from then on carry the new base. */
  setLinkBase(base: string): void { this.o.linkBase = base.endsWith('/') ? base : base + '/' }
  get linkBase(): string { return this.o.linkBase }

  /** Looks at an SMS link without using it up, for the GET answer page. A phone's link preview fetches the page too,
      and must not burn the one use before a person has pressed anything. */
  peekSmsLink(token: string): AskCall {
    const l = this.link(token)
    if (l.expires <= this.o.clock.now()) throw new CallError(410, 'This link has expired')
    const a = this.asks.get(l.askId)!
    if (!MOVES[a.state].link) throw new CallError(410, 'This ask is closed')
    return { ...a }
  }

  /** Opens an SMS link. Works once, before it expires; returns the ask so the server can show the answer page. */
  redeemSmsLink(token: string): AskCall {
    const l = this.link(token)
    this.links.delete(sha(token)) // single use, whatever happens next
    if (l.expires <= this.o.clock.now()) throw new CallError(410, 'This link has expired')
    const a = this.asks.get(l.askId)!
    if (!MOVES[a.state].link) throw new CallError(410, 'This ask is closed')
    this.move(a, 'link', null)
    return { ...a }
  }

  /** The request was settled (confirmed elsewhere, cancelled): stop ringing, kill links. */
  release(askId: string): void {
    const a = this.asks.get(askId); if (!a || !MOVES[a.state].release) return
    this.move(a, 'release', null)
    for (const [h, l] of this.links) if (l.askId === askId) this.links.delete(h)
  }

  /** Numbers for a person to dial, best first, plus 108. `needed` once every automated route for the request has ended without a yes. */
  fallbackFor(requestId: string): Fallback {
    const asks = [...this.asks.values()].filter(a => a.requestId === requestId)
    const order = (a: AskCall) => ['accepted', 'possible', 'link', 'ringing', 'queued', 'silent', 'failed', 'refused', 'released'].indexOf(a.state)
    const dial = asks.filter(a => a.state !== 'refused' && a.state !== 'released').sort((x, y) => order(x) - order(y))
      .flatMap(a => { const c = this.o.contacts(a.hospital); return c ? [{ hospital: a.hospital, name: c.name, phone: c.desk }] : [] })
    return { needed: asks.length > 0 && asks.every(a => DEAD.includes(a.state)), dial, emergency: '108' }
  }

  private link(token: string) {
    const l = typeof token === 'string' && /^[\w-]{20,64}$/.test(token) ? this.links.get(sha(token)) : undefined
    if (!l) throw new CallError(404, 'This link has been used or is not valid')
    return l
  }
  private need(askId: string) { const a = this.asks.get(askId); if (!a) throw new CallError(404, 'No such ask'); return a }

  private press(a: AskCall, digit: '1' | '2', via: 'phone' | 'screen', reason?: string) {
    this.move(a, digit === '1' ? 'press1' : 'press2', digit === '2' ? (reason ?? 'Said no') : null)
    if (digit === '1' && via === 'phone' && a.callId) {
      const c = this.o.contacts(a.hospital)
      // If the transfer fails the ask stays possible: the doctor can still accept on screen.
      if (c) this.o.provider.transfer(a.callId, c.doctor).catch(() => this.note(a, 'Could not put the call through to the duty doctor'))
    }
  }

  private move(a: AskCall, m: Move, reason: string | null) {
    const to = MOVES[a.state][m]
    if (!to) throw new CallError(409, `Cannot go from ${a.state} by ${m}`)
    const from = a.state
    a.state = to; a.reason = reason ?? a.reason; a.updatedAt = this.o.clock.now()
    if (to !== 'ringing') { const t = this.timers.get(a.askId); if (t !== undefined) { this.o.clock.clearTimer(t); this.timers.delete(a.askId) } }
    this.o.onChange?.({ type: 'state', askId: a.askId, requestId: a.requestId, hospital: a.hospital, from, to, reason: a.reason, doctor: a.doctor, at: a.updatedAt })
    const f = this.fallbackFor(a.requestId)
    if (f.needed && !this.fellBack.has(a.requestId)) { this.fellBack.add(a.requestId); this.o.onChange?.({ type: 'fallback', requestId: a.requestId, fallback: f, at: a.updatedAt }) }
    else if (!f.needed) this.fellBack.delete(a.requestId)
  }

  private note(a: AskCall, note: string) { this.o.onChange?.({ type: 'note', askId: a.askId, requestId: a.requestId, hospital: a.hospital, note, at: this.o.clock.now() }) }

  /** One-time, expiring answer link by SMS. A failed SMS is reported, not thrown: the human fallback still stands. */
  private sms(a: AskCall) {
    const c = this.o.contacts(a.hospital); if (!c) return
    const token = randomBytes(24).toString('base64url')
    this.links.set(sha(token), { askId: a.askId, expires: this.o.clock.now() + this.o.linkTtlMs })
    a.smsSent = true
    // No patient name, only the need: data minimisation. In India the text must match a registered DLT template.
    const text = `Jeeva: an ambulance is asking for a bed${a.need ? ` (${a.need})` : ''}. Answer here, one use, ${Math.round(this.o.linkTtlMs / 60_000)} min: ${this.o.linkBase}${token}`
    this.o.provider.sendSms(c.desk, text).catch(() => { a.smsSent = false; this.note(a, 'The SMS could not be sent') })
  }
}
