/* The versioned REST API from the study guide (section 3), plus login tokens, health, metrics, the model report and the
   digital twin. server.ts keeps the original demo routes (/api/enter, /api/do, /api/stream, /api/pace) and hands every
   other address here first. Every check of section 5 runs in this order: token (JWT), role, rate limit, input, then the
   object-level check against the loaded record. Errors carry their HTTP status (.status) and are answered as JSON. */
import type http from 'node:http'
import fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import { REASONS, type Network } from '../src/engine/network.ts'
import { chanceOfYes, card, emptyRegistry, evaluate, fromJSON, liveCard, promote, register, shadowCompare, syntheticHistory, toJSON, type AskRecord, type Metrics, type Registry } from '../src/engine/ml.ts'
import { rng } from '../src/engine/sim.ts'
import { compareScenarios, type Spread } from '../src/engine/twin.ts'
import { NEEDS as NEED_INFO } from '../src/engine/needs.ts'
import type { Need } from '../src/engine/types.ts'
import { AuthError, bearer, routeKey, signToken, verifyToken, verifyWebhook, type Claims, type Role } from './auth.ts'
import { cacheAside, StillRunning, type FastMem } from './fastmem.ts'
import type { Orchestrator } from './orchestrator.ts'
import type { Store } from './store.ts'
import { NEEDS, obj, oneOf, optional, SCHEMAS, str, validate, ValidationError } from './validate.ts'

export interface Counters { responses: Record<string, number>; errors: number }
export interface ApiContext {
  store: Store; mem: FastMem; net: Network; orch: Orchestrator
  secret: string; webhookSecret: string
  /** The demo's access codes: 'crew' and one per hospital id. */
  codes: Map<string, string>
  /** Wrong-code counter shared with /api/enter, so the two doors cannot be used to double the guesses. */
  fails: Map<string, { n: number; until: number }>
  local: (ip: string) => boolean
  same: (a: string, b: string) => boolean
  /** The demo screens' own session check (opaque tokens from /api/enter, or this computer as control). */
  session: (req: http.IncomingMessage) => { role: string } | null
  counters: Counters
  tokenTtlSec?: number; registryFile?: string; twinHours?: number
}

const TOKEN = obj({ code: optional(str(12, { pattern: /^\d{4,12}$/, hint: 'must be the 6-digit code' })), pin: optional(str(8, { min: 4, pattern: /^\d+$/, hint: 'must be 4 to 8 digits' })), role: optional(oneOf(['ambulance', 'desk', 'doctor', 'admin'] as const)) })
const STATUSES = new Set([400, 401, 403, 404, 409, 410, 413, 415, 422, 429, 503])
const MAX_STREAMS = 500, MIN_REAL_RECORDS = 200

export function createApi(ctx: ApiContext) {
  const { store, mem, net, orch } = ctx
  const streams = new Set<http.ServerResponse>()

  const send = (res: http.ServerResponse, code: number, body: unknown, headers: Record<string, string | number> = {}) => {
    if (res.headersSent) return void res.end()
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }); res.end(JSON.stringify(body))
  }
  function fail(res: http.ServerResponse, e: unknown) {
    const s = (e as { status?: unknown }).status
    if (e instanceof StillRunning) return send(res, 409, { error: 'The same request is still being handled. Try again in a moment' })
    if (typeof s === 'number' && STATUSES.has(s)) return send(res, s, { error: (e as Error).message }, (e as { retryAfter?: number }).retryAfter ? { 'Retry-After': (e as { retryAfter: number }).retryAfter } : {})
    console.error(e); send(res, 500, { error: 'Something went wrong on the server' })
  }
  const err = (status: number, m: string) => Object.assign(new Error(m), { status })

  /** Reads the raw body (the webhook signature is over these exact bytes). Over the limit -> 413. */
  const readBody = (req: http.IncomingMessage, limit = 8000) => new Promise<string>((resolve, reject) => {
    let body = '', big = false
    req.setEncoding('utf8')
    req.on('data', (d: string) => { if (big) return; body += d; if (body.length > limit) { big = true; reject(err(413, 'Too much data')) } })
    req.on('end', () => { if (!big) resolve(body) }); req.on('error', reject)
  })
  const json = (req: http.IncomingMessage, raw: string): unknown => {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new ValidationError('Send JSON')
    try { return JSON.parse(raw) } catch { throw new ValidationError('Send JSON') }
  }
  const claimsOf = (req: http.IncomingMessage) => verifyToken(bearer(req.headers.authorization), ctx.secret)
  /** The control screen on this computer, or an admin token. */
  function isControl(req: http.IncomingMessage) {
    const h = req.headers.authorization ?? ''
    if (/^Bearer [\w-]+\.[\w-]+\.[\w-]*$/.test(h)) { try { return claimsOf(req).role === 'admin' } catch { return false } }
    return ctx.session(req)?.role === 'control'
  }

  // ---------- login: swap a demo access code for a short-lived signed token ----------
  function token(body: unknown, ip: string) {
    const b = validate(TOKEN, body), now = Date.now(), ttl = ctx.tokenTtlSec ?? 3600
    const issue = (c: { sub: string; role: Role; hospital?: string }, sec: number) => ({ token: signToken(c, ctx.secret, sec), role: c.role, hospital: c.hospital ?? null, expiresIn: sec })
    if (b.role === 'admin' || b.code === undefined) {
      if (b.role !== undefined && b.role !== 'admin') throw new ValidationError('code is missing')
      if (!ctx.local(ip)) throw err(403, 'Only the control computer can get an admin token')
      return issue({ sub: 'control', role: 'admin' }, Math.min(ttl, 900))
    }
    const f = ctx.fails.get(ip); if (f && f.until > now && f.n >= 8) throw err(429, 'Too many wrong codes. Wait five minutes')
    const wrong = (m: string) => { ctx.fails.set(ip, { n: (f && f.until > now ? f.n : 0) + 1, until: now + 3e5 }); return err(403, m) }
    const hit = [...ctx.codes].find(([, c]) => ctx.same(c, b.code!))
    if (!hit) throw wrong('That code is not right. Check the control screen')
    const rand = randomBytes(6).toString('base64url')
    if (hit[0] === 'crew') {
      if (b.role && b.role !== 'ambulance') throw err(403, 'This is an ambulance code')
      return issue({ sub: `amb-${rand}`, role: 'ambulance' }, ttl)
    }
    const hospital = hit[0]
    if (b.role === 'ambulance') throw err(403, 'This is a hospital code')
    if (b.role === 'doctor' || b.pin !== undefined) {
      if (b.pin === undefined) throw new ValidationError('pin is missing')
      if (!orch.checkDoctorPin(hospital, b.pin)) throw wrong('That PIN is not right')
      return issue({ sub: `doctor-${hospital}`, role: 'doctor', hospital }, Math.min(ttl, 900))
    }
    return issue({ sub: `desk-${hospital}-${rand}`, role: 'desk', hospital }, ttl)
  }

  // ---------- live stream (Server-Sent Events) ----------
  function stream(res: http.ServerResponse, claims: Claims, id: string) {
    orch.ownerCheck(claims, 'GET /api/requests/:id/stream', id)
    if (streams.size >= MAX_STREAMS) throw err(503, 'Too many open screens')
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
    const write = (data: string) => res.write(`event: state\ndata: ${data}\n\n`)
    // State first: pub/sub stores nothing, so a screen that (re)connects always starts from the whole picture.
    write(JSON.stringify(orch.view(id)))
    const off = orch.subscribe(id, write), beat = setInterval(() => res.write(': still here\n\n'), 15_000)
    streams.add(res)
    const end = () => { off(); clearInterval(beat); streams.delete(res) }
    res.on('error', end); res.on('close', end)
  }

  // ---------- model report ----------
  let registry: Registry | null = null
  const loadRegistry = (): Registry => {
    if (registry) return registry
    try { registry = ctx.registryFile && fs.existsSync(ctx.registryFile) ? fromJSON(fs.readFileSync(ctx.registryFile, 'utf8')) : emptyRegistry() } catch (e) { console.error('The model registry could not be read, starting a new one:', (e as Error).message); registry = emptyRegistry() }
    return registry
  }
  const saveRegistry = (r: Registry) => {
    // Keep the last 20 versions plus whatever is or was live, so rollback still works.
    const keep = new Set([...r.cards.slice(-20).map(c => c.version), ...r.live]); registry = { cards: r.cards.filter(c => keep.has(c.version)), live: r.live }
    if (ctx.registryFile) try { fs.writeFileSync(ctx.registryFile + '.tmp', toJSON(registry)); fs.renameSync(ctx.registryFile + '.tmp', ctx.registryFile) } catch (e) { console.error('The model registry could not be saved:', (e as Error).message) }
  }
  const brief = (m: Metrics, calibration = false) => ({ n: m.n, brier: m.brier, logLoss: m.logLoss, auc: m.auc, ...(calibration ? { calibration: m.calibration } : {}) })
  function observed(): AskRecord[] {
    const known = new Set(net.hospitals.map(h => h.id))
    return store.answerHistory().flatMap(r => {
      if (!known.has(r.hospital) || !r.need || !(NEEDS as readonly string[]).includes(r.need)) return []
      const d = new Date(r.at)
      // Asks recorded by the store carry no open-ask count or drive time yet, so both are 0 for every observed row.
      return [{ at: d.getTime(), hospital: r.hospital, need: r.need as Need, hour: d.getUTCHours(), weekday: d.getUTCDay(), answer: r.answer, kept: r.kept, answerMin: r.minutes, openAsks: 0, driveMin: 0 }]
    })
  }
  async function model() {
    const real = observed(), enough = real.length >= MIN_REAL_RECORDS && real.some(r => r.answer === 'yes') && real.some(r => r.answer !== 'yes')
    return cacheAside(mem, `model:${enough ? 'observed' : 'invented'}:${store.lastSeq()}`, 600, () => {
      const records = enough ? real : syntheticHistory(net.city.hospitals, 90, rng(42))
      const reports = (['logistic', 'stumps'] as const).map(kind => evaluate(records, { kind }))
      const best = [...reports].sort((a, b) => a.model.brier - b.model.brier)[0]
      let reg = loadRegistry(); const c = card(`v${(reg.cards.length ? Number(reg.cards.at(-1)!.version.slice(1)) || reg.cards.length : 0) + 1}`, Date.now(), best)
      reg = register(reg, c); const p = promote(reg, c.version); reg = p.reg; saveRegistry(reg)
      const live = liveCard(reg), sh = live ? shadowCompare(records.slice(best.trainN), live.model) : null
      const sample = records.at(-1)!
      return {
        data: enough ? 'observed' : 'invented',
        note: enough ? `Trained on ${real.length} real answers recorded by this server.` : `INVENTED DATA: only ${real.length} real answers are recorded (at least ${MIN_REAL_RECORDS} are needed), so this report trains on synthetic history made up from the city pack. It shows the pipeline works, not that the model is any good.`,
        records: records.length, observedRecords: real.length,
        candidates: reports.map(r => ({ kind: r.kind, trainN: r.trainN, testN: r.testN, model: brief(r.model), baseline: brief(r.baseline), beatsBaseline: r.beatsBaseline })),
        chosen: { version: c.version, kind: best.kind, model: brief(best.model, true), baseline: brief(best.baseline, true) },
        promotion: { ok: p.ok, reason: p.reason },
        live: live ? { version: live.version, kind: live.kind, trainedAt: new Date(live.trainedAt).toISOString(), testN: live.metrics.testN, model: brief(live.metrics.model), baseline: brief(live.metrics.baseline) } : null,
        shadow: sh ? { n: sh.rows.length, decisionsUsed: sh.decisionsUsed, rule: brief(sh.rule), model: brief(sh.model), meanAbsGap: sh.meanAbsGap } : null,
        example: { hospital: sample.hospital, ...chanceOfYes(reg, records, { ...sample, at: sample.at + 1 }) },
        decisions: 'The rule in score.ts still makes every live decision; the model only runs in shadow.',
      }
    })
  }

  // ---------- digital twin ----------
  async function twin(u: URL) {
    const runs = Math.max(1, Math.min(50, Math.floor(Number(u.searchParams.get('runs') ?? 10)) || 10)), hours = ctx.twinHours ?? 24
    const sp = (s: Spread) => ({ mean: s.mean, median: s.median, p90: s.p90, lo: s.lo, hi: s.hi })
    return cacheAside(mem, `twin:${runs}:${hours}`, 3600, () => ({
      simulated: true, note: 'SIMULATED on invented hospitals and real roads. Every number must be checked against real outcomes before anyone trusts it.',
      runs, hours,
      rows: compareScenarios(net.city, net.reach, { hours }, undefined, runs).map(r => ({ name: r.name, label: r.label, meanMinutes: sp(r.mc.mean), p90Minutes: sp(r.mc.p90), turnedAway: sp(r.mc.turnedAway), asksPerPatient: sp(r.mc.asksPerPatient), firstTime: sp(r.mc.firstTime), savingVsFirst: sp(r.vsFirst) })),
    }))
  }

  // ---------- metrics (Prometheus text format) ----------
  function metrics() {
    const k = store.kpis(), q = orch.queue.stats(), b = orch.breaker.stats(), out: string[] = []
    const m = (name: string, type: string, help: string, rows: [string, number][]) => { out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`); for (const [l, v] of rows) out.push(`${name}${l} ${Number.isFinite(v) ? v : 0}`) }
    m('jeeva_up', 'gauge', 'The server is running.', [['', 1]])
    m('jeeva_requests', 'gauge', 'Requests in the store by status.', Object.entries(k.requests).map(([s, n]) => [`{status="${s}"}`, n]))
    m('jeeva_asks', 'gauge', 'Asks in the store by status.', Object.entries(k.asks).map(([s, n]) => [`{status="${s}"}`, n]))
    m('jeeva_time_to_first_answer_seconds', 'summary', 'From request to the first hospital answer (possible, no or silent).', [['_sum', k.firstAnswer.sum], ['_count', k.firstAnswer.count]])
    m('jeeva_time_to_yes_seconds', 'summary', 'From request to the first named doctor accepting.', [['_sum', k.toYes.sum], ['_count', k.toYes.count]])
    m('jeeva_silent_share', 'gauge', 'Share of asks that got no answer (since the last reset).', [['', k.asked ? k.silent / k.asked : 0]])
    m('jeeva_broken_promises_total', 'counter', 'Arrivals where an accepted patient was turned away at the door.', [['', k.broken]])
    m('jeeva_arrivals_total', 'counter', 'Arrivals with a recorded outcome.', [['', k.arrivals]])
    m('jeeva_events_total', 'counter', 'Events in the append-only log.', [['', k.events]])
    m('jeeva_queue_jobs_total', 'counter', 'Call jobs by what happened to them.', (['enqueued', 'deduped', 'done', 'failed', 'retried', 'dead'] as const).map(e => [`{event="${e}"}`, q[e]]))
    m('jeeva_queue_jobs', 'gauge', 'Call jobs right now.', [['{state="waiting"}', q.waiting], ['{state="active"}', q.active], ['{state="dead"}', q.deadNow]])
    m('jeeva_breaker_state', 'gauge', 'Phone provider circuit breaker (1 = current state).', (['closed', 'open', 'half-open'] as const).map(s => [`{state="${s}"}`, b.state === s ? 1 : 0]))
    m('jeeva_breaker_failures_total', 'counter', 'Phone provider calls that failed.', [['', b.failures]])
    m('jeeva_breaker_short_circuits_total', 'counter', 'Calls skipped because the breaker was open.', [['', b.shortCircuits]])
    m('jeeva_http_responses_total', 'counter', 'HTTP responses by status class.', Object.entries(ctx.counters.responses).map(([c, n]) => [`{class="${c}"}`, n]))
    m('jeeva_http_errors_total', 'counter', 'HTTP responses with a 5xx status.', [['', ctx.counters.errors]])
    m('jeeva_demo_cases', 'gauge', 'Open cases in the demo screens (engine).', [['', net.cases.length]])
    m('jeeva_sse_streams', 'gauge', 'Open live streams on the REST API.', [['', streams.size]])
    return out.join('\n') + '\n'
  }

  // ---------- SMS fallback link: /a/:token ----------
  // The desk missed the call, so it got an SMS with a one-time link. GET shows the ask without using the link up (a phone's
  // link preview fetches it too); POST answers 1 or 2 and uses it. Plain HTML with a real form and no script, so it works
  // on the oldest phone browser; JSON for clients that ask for it. Outside /api/ on purpose: the token is the key.
  const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
  function page(res: http.ServerResponse, code: number, title: string, body: string) {
    if (res.headersSent) return void res.end()
    // This page's own policy: nothing loads from anywhere, and its form may post back here (the site-wide one says form-action 'none').
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
    res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' })
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Jeeva: ${esc(title)}</title><style>body{font:18px/1.4 system-ui,sans-serif;margin:0;padding:24px 16px;background:#f4f6f5;color:#06191d}main{max-width:32rem;margin:auto}button,select{font:inherit;width:100%;min-height:56px;margin:6px 0;border-radius:14px;border:2px solid #06191d}button{font-weight:700}.yes{background:#0b6b3a;color:#fff;border-color:#0b6b3a}.no{background:#a3202a;color:#fff;border-color:#a3202a}p{color:#2b4a50}</style></head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>`)
  }
  const form = (req: http.IncomingMessage, raw: string) => {
    if (!/^application\/x-www-form-urlencoded\b/.test(req.headers['content-type'] ?? '')) throw new ValidationError('Send the form')
    const f = new URLSearchParams(raw), reason = f.get('reason')
    return { digit: f.get('digit') ?? undefined, ...(reason ? { reason } : {}) }
  }
  function smsLink(req: http.IncomingMessage, res: http.ServerResponse, token: string) {
    const method = req.method ?? 'GET', accept = String(req.headers.accept ?? '')
    const asJson = method === 'GET' ? /\bapplication\/json\b/.test(accept) && !/\btext\/html\b/.test(accept) : /^application\/json\b/.test(req.headers['content-type'] ?? '')
    ;(async () => {
      if (method === 'GET') {
        const v = orch.linkView(token), need = v.need && v.need in NEED_INFO ? NEED_INFO[v.need as Need].label.toLowerCase() : 'an emergency'
        if (asJson) return send(res, 200, { ...v, how: 'POST {"digit":"1"} (possible) or {"digit":"2"} (no) to this address. The link works once.' })
        return page(res, 200, 'An ambulance is asking for a bed', `<p>For <b>${esc(v.name)}</b>: a patient with <b>${esc(need)}</b>. Can your hospital take them? A duty doctor still has to accept by name with the PIN.</p>
<form method="post"><button class="yes" name="digit" value="1">1 Possible, we can take them</button></form>
<form method="post"><input type="hidden" name="digit" value="2"><select name="reason" aria-label="Reason"><option value="">No reason given</option>${(REASONS as readonly string[]).map(r => `<option>${esc(r)}</option>`).join('')}</select><button class="no">2 No, we cannot</button></form>
<p>This link works once. If you are not the emergency desk, close this page.</p>`)
      }
      const raw = await readBody(req, 2000)
      const r = orch.answerLink(token, asJson ? json(req, raw) : form(req, raw))
      if (asJson) return send(res, 200, r)
      return page(res, 200, r.call === 'possible' ? 'Thank you: you said possible' : 'Thank you: you said no', r.call === 'possible'
        ? `<p>The ambulance crew can see it now. The duty doctor must accept by name with the PIN on the Jeeva hospital screen, or the crew will keep asking others.</p>`
        : `<p>The crew will ask another hospital. Nothing else to do.</p>`)
    })().catch(e => {
      if ((e as { status?: number }).status === 413) req.resume()
      if (asJson) return fail(res, e)
      const s = (e as { status?: unknown }).status, known = typeof s === 'number' && STATUSES.has(s)
      if (!known) console.error(e)
      page(res, known ? s : 500, s === 410 || s === 404 ? 'This link no longer works' : 'That did not work', `<p>${esc(known ? (e as Error).message : 'Something went wrong on the server')}.</p><p>The ambulance crew can still reach you by phone.</p>`)
    })
  }

  /** The same operational numbers as /metrics, as plain averages for the control screen. Read at most every 2 s, since the
      control stream is rebuilt on every engine tick and the two time spans scan the event log. */
  let kpiCache: { at: number; v: ReturnType<typeof kpiNow> } | null = null
  function kpiNow() {
    const k = store.kpis(), avg = (s: { sum: number; count: number }) => (s.count ? Math.round(s.sum / s.count) : null)
    return { firstAnswerSec: avg(k.firstAnswer), firstAnswerN: k.firstAnswer.count, toYesSec: avg(k.toYes), toYesN: k.toYes.count, asked: k.asked, silentShare: k.asked ? k.silent / k.asked : null, arrivals: k.arrivals, broken: k.broken }
  }
  const kpis = () => { const now = Date.now(); if (!kpiCache || now - kpiCache.at > 2000) { try { kpiCache = { at: now, v: kpiNow() } } catch { return kpiCache?.v ?? null } } return kpiCache.v }

  /** Returns true if this module answered the request. */
  function handle(req: http.IncomingMessage, res: http.ServerResponse, u: URL, ip: string): boolean {
    const method = req.method ?? 'GET', p = u.pathname
    if ((method === 'GET' || method === 'HEAD') && p === '/healthz') {
      let ok = false; try { ok = store.ping() } catch { /* reported below */ }
      send(res, ok ? 200 : 503, { ok, db: ok ? 'ok' : 'error' }); return true
    }
    if (method === 'GET' && p === '/metrics') {
      try { const body = metrics(); res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(body) } catch (e) { fail(res, e) }
      return true
    }
    const sm = /^\/a\/([^/]{1,100})$/.exec(p)
    if (sm) {
      if (method === 'GET' || method === 'POST') smsLink(req, res, sm[1]); else send(res, 405, { error: 'Method not allowed' })
      return true
    }
    if (method === 'GET' && p === '/api/phones') {
      // Same rule as the screens: any joined device or this computer. The invented hospitals have no real numbers.
      if (!ctx.session(req) && !(() => { try { return !!claimsOf(req) } catch { return false } })()) { send(res, 403, { error: 'Enter the code for this screen' }); return true }
      send(res, 200, net.hospitals.map(h => ({ id: h.id, tel: null }))); return true
    }
    if (method === 'GET' && (p === '/api/model' || p === '/api/twin')) {
      if (!isControl(req)) { send(res, 403, { error: 'Only the control screen can see this' }); return true }
      ;(p === '/api/model' ? model() : twin(u)).then(b => send(res, 200, b), e => fail(res, e))
      return true
    }
    const route = p === '/api/token' && method === 'POST' ? 'token' : routeKey(method, p)
    if (!route) {
      // A known address with the wrong method gets 405, so a client bug is not mistaken for a missing route.
      if (/^\/(api\/(requests|asks|token)|webhooks\/telephony)(\/|$)/.test(p)) { send(res, 405, { error: 'Method not allowed' }); return true }
      return false
    }
    ;(async () => {
      if (route === 'token') return send(res, 200, token(json(req, await readBody(req, 2000)), ip))
      if (route.key === 'POST /webhooks/telephony') {
        const raw = await readBody(req, 4000)
        verifyWebhook(raw, req.headers['x-signature'] as string | undefined, ctx.webhookSecret) // over the raw bytes, before parsing
        let body: unknown; try { body = JSON.parse(raw) } catch { throw new ValidationError('Send JSON') }
        return send(res, 200, orch.webhook(validate(SCHEMAS.webhook, body)))
      }
      const claims = claimsOf(req), id = route.id ?? ''
      switch (route.key) {
        case 'GET /api/requests/:id/stream': return stream(res, claims, id)
        case 'POST /api/requests': { const r = await orch.createRequest(claims, json(req, await readBody(req)), req.headers['idempotency-key']); return send(res, r.status, r.body, r.status === 200 ? { 'Idempotent-Replayed': 'true' } : {}) }
        case 'POST /api/asks/:id/answer': return send(res, 200, orch.answer(claims, id, json(req, await readBody(req))))
        case 'POST /api/asks/:id/accept': return send(res, 200, orch.accept(claims, id, json(req, await readBody(req))))
        case 'POST /api/requests/:id/confirm': return send(res, 200, orch.confirm(claims, id, json(req, await readBody(req))))
        case 'POST /api/requests/:id/outcome': return send(res, 200, await orch.outcome(claims, id, json(req, await readBody(req))))
      }
    })().catch(e => { if (e instanceof AuthError || (e as { status?: number }).status === 413) req.resume(); fail(res, e) })
    return true
  }

  return { handle, metrics, kpis, closeStreams: () => { for (const s of streams) s.destroy() } }
}
