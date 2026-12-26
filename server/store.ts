/* Durable store for Jeeva: the guide's PostgreSQL design (section 8) on Node's built-in SQLite, so there is still nothing to install.
   Hybrid event sourcing (section 9): normal tables hold the current state, and every change appends an event in the SAME
   transaction, so the two can never disagree. Reads for statistics come from projections built from those events (CQRS);
   confirming a bed never reads a projection.

   Privacy: no table or event holds a patient's name, phone or address. Only a need, an age band and random ids are stored,
   because an append-only event log cannot honour "erase my data" if personal data ever goes into it.

   Postgres differences, kept small on purpose so the SQL ports almost line for line:
   - TEXT timestamps (ISO 8601, UTC) instead of timestamptz; ISO strings sort in time order, which statsAsOf relies on.
   - payload is TEXT checked with json_valid() instead of jsonb.
   - INTEGER PRIMARY KEY AUTOINCREMENT instead of bigserial / GENERATED ALWAYS AS IDENTITY.
   - kept is INTEGER 0/1 instead of boolean.
   - BEGIN IMMEDIATE takes the single database write lock up front. Postgres locks the one bed row instead, so it allows more
     concurrency, but the outcome for "two confirms, one bed" is the same: the second sees held = total and gets 409.
   - PRAGMA foreign_keys / journal_mode=WAL are SQLite settings; Postgres has both always on.
   Deliberate additions to the guide's tables: asks.bed_kind (so a hold can be returned), events.hospital_id and events.version. */
import type { DatabaseSync as DB } from 'node:sqlite'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import { createHash, randomUUID, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import type { Answer } from '../src/engine/types.ts'

// createRequire, not a static import: vite (vitest) strips the node: prefix and fails to resolve 'sqlite', which has no bare name.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS hospitals (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, area TEXT, lat REAL, lng REAL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS capabilities (
  hospital_id TEXT NOT NULL REFERENCES hospitals(id), need TEXT NOT NULL, PRIMARY KEY (hospital_id, need));
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK (role IN ('control', 'crew', 'hospital')),
  hospital_id TEXT REFERENCES hospitals(id), pin_hash TEXT NOT NULL,
  CHECK (role <> 'hospital' OR hospital_id IS NOT NULL));
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY, need TEXT NOT NULL, age_band TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'confirmed', 'closed')),
  created_at TEXT NOT NULL, idem_key TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS asks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL REFERENCES requests(id), hospital_id TEXT NOT NULL REFERENCES hospitals(id),
  status TEXT NOT NULL CHECK (status IN ('queued', 'ringing', 'possible', 'accepted', 'confirmed', 'refused', 'silent', 'released')),
  asked_at TEXT NOT NULL, answered_at TEXT, doctor TEXT, kept INTEGER CHECK (kept IN (0, 1)), bed_kind TEXT,
  UNIQUE (request_id, hospital_id));
-- The rule from the guide: even a bug in our code cannot confirm two hospitals for one request.
CREATE UNIQUE INDEX IF NOT EXISTS one_confirmed ON asks(request_id) WHERE status = 'confirmed';
CREATE TABLE IF NOT EXISTS beds (
  hospital_id TEXT NOT NULL REFERENCES hospitals(id), kind TEXT NOT NULL,
  total INTEGER NOT NULL CHECK (total >= 0), held INTEGER NOT NULL DEFAULT 0,
  CHECK (held >= 0 AND held <= total), PRIMARY KEY (hospital_id, kind));
-- Append-only: rows are never updated or deleted. id is the global order (seq). No foreign keys, because a fact stays
-- true even if the hospital it names is later removed, and imported history may name hospitals not seeded yet.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT, hospital_id TEXT, type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload)), actor TEXT, at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1);
CREATE INDEX IF NOT EXISTS events_hospital_at ON events(hospital_id, at);
CREATE INDEX IF NOT EXISTS events_request ON events(request_id);
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
-- Projection (read model). Can always be dropped and rebuilt from events.
CREATE TABLE IF NOT EXISTS hospital_stats (
  hospital_id TEXT PRIMARY KEY, asked INTEGER NOT NULL DEFAULT 0, yes INTEGER NOT NULL DEFAULT 0, no INTEGER NOT NULL DEFAULT 0,
  silent INTEGER NOT NULL DEFAULT 0, arrivals INTEGER NOT NULL DEFAULT 0, kept INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS snapshots (seq INTEGER PRIMARY KEY, at TEXT NOT NULL, state TEXT NOT NULL CHECK (json_valid(state)));
-- Hashes of imported log lines, so importing the same file twice adds nothing.
CREATE TABLE IF NOT EXISTS imported_lines (hash TEXT PRIMARY KEY);
`

export type AskStatus = 'queued' | 'ringing' | 'possible' | 'accepted' | 'confirmed' | 'refused' | 'silent' | 'released'
export type RequestStatus = 'open' | 'confirmed' | 'closed'
export interface RequestRow { id: string; need: string; ageBand: string | null; status: RequestStatus; createdAt: string; idemKey: string | null }
export interface AskRow { id: number; requestId: string; hospitalId: string; status: AskStatus; askedAt: string; answeredAt: string | null; doctor: string | null; kept: boolean | null; bedKind: string | null }
export interface EventRow { seq: number; requestId: string | null; hospitalId: string | null; type: string; payload: Record<string, unknown>; actor: string | null; at: string; version: number }
export interface Stats { asked: number; yes: number; no: number; silent: number; arrivals: number; kept: number }
/** Anything shaped like a city pack hospital works; beds default to { icu: report.beds }. */
export interface SeedHospital { id: string; name: string; area?: string; lat?: number; lng?: number; can: readonly string[]; beds?: Record<string, number>; report?: { beds: number } | null }
/** State derived from events alone. Same shape as Store.state(), which reads the tables, so the two can be compared. */
export interface DerivedState {
  seq: number
  requests: Record<string, { need: string; ageBand: string | null; status: RequestStatus }>
  asks: Record<string, { requestId: string; hospitalId: string; status: AskStatus; doctor: string | null; kept: boolean | null }>
  beds: Record<string, { total: number; held: number }>
  stats: Record<string, Stats>
}

/** HTTP-ish status lets the server map errors straight to a reply. */
export class StoreError extends Error { status = 400 }
export class Conflict extends StoreError { status = 409 }
export class NotFound extends StoreError { status = 404 }
export class IllegalTransition extends StoreError { status = 422 }

/** Section 6 state machine. 'confirmed' is reachable only through confirm(), which also holds a bed.
    silent -> possible | refused is the SMS fallback: the call service's silent|failed -> link -> 1|2 (telephony.ts MOVES).
    The store has no 'link' (or 'failed') status of its own: it keeps 'silent', the last real answer, until the link is
    answered, so old database files need no new CHECK value. The ask.silent event stays in the log, so the hospital's
    record still shows it missed the call. */
export const TRANSITIONS: Record<AskStatus, readonly AskStatus[]> = {
  queued: ['ringing', 'released'],
  ringing: ['possible', 'refused', 'silent', 'released'],
  possible: ['accepted', 'released'],
  accepted: ['released'],
  silent: ['possible', 'refused'],
  confirmed: [], refused: [], released: [],
}
const OPEN: readonly AskStatus[] = ['queued', 'ringing', 'possible', 'accepted']
const STAT_KEYS = ['asked', 'yes', 'no', 'silent', 'arrivals', 'kept'] as const
const zero = (): Stats => ({ asked: 0, yes: 0, no: 0, silent: 0, arrivals: 0, kept: 0 })

/** How one event moves hospital_stats. The single source of truth for the live projection, rebuilds, replay and statsAsOf.
    Version 0 is the old JSONL 'result' line, upcast here so old events keep their old shape forever. */
export function statDelta(e: Pick<EventRow, 'type' | 'payload' | 'version'>): Partial<Stats> | 'reset' | null {
  const p = e.payload
  switch (e.type) {
    case 'stats.reset': return 'reset'
    case 'ask.sent': return { asked: 1 }
    case 'ask.accepted': return { yes: 1 }
    case 'ask.refused': return { no: 1 }
    case 'ask.silent': return { silent: 1 }
    case 'outcome': return { arrivals: 1, kept: p.kept ? 1 : 0 }
    case 'result': {
      const a = p.answer as string; if (!['yes', 'no', 'silent'].includes(a)) return null
      return { asked: 1, [a]: 1, arrivals: p.kept == null ? 0 : 1, kept: p.kept ? 1 : 0 }
    }
    default: return null
  }
}

/** Pure reducer: replay is just events.reduce(apply, empty). */
export function apply(s: DerivedState, e: EventRow): DerivedState {
  const p = e.payload, h = e.hospitalId ?? (p.hospital as string), ask = p.askId != null ? s.asks[String(p.askId)] : undefined
  const bed = (d: number) => { const b = s.beds[`${h}:${p.bedKind}`]; if (b) b.held += d }
  s.seq = e.seq
  if (e.type === 'beds.set') s.beds[`${h}:${p.kind}`] = { total: p.total as number, held: s.beds[`${h}:${p.kind}`]?.held ?? 0 }
  else if (e.type === 'request.created') s.requests[e.requestId!] = { need: p.need as string, ageBand: (p.ageBand as string) ?? null, status: 'open' }
  else if (e.type === 'ask.sent') s.asks[String(p.askId)] = { requestId: e.requestId!, hospitalId: h, status: 'queued', doctor: null, kept: null }
  else if (e.type.startsWith('ask.') && ask) { ask.status = e.type.slice(4) as AskStatus; if (p.doctor !== undefined) ask.doctor = p.doctor as string | null }
  else if (e.type === 'request.confirmed') { bed(1); if (ask) ask.status = 'confirmed'; s.requests[e.requestId!].status = 'confirmed' }
  else if (e.type === 'hold.released') { bed(-1); if (ask) ask.status = 'released'; s.requests[e.requestId!].status = 'open' }
  else if (e.type === 'outcome') {
    bed(-1); if (ask) { ask.kept = !!p.kept; if (!p.kept) ask.status = 'released' }
    s.requests[e.requestId!].status = p.kept ? 'closed' : 'open'
  }
  const d = statDelta(e)
  if (d === 'reset') s.stats = {}
  else if (d && h) { const st = (s.stats[h] ??= zero()); for (const k of STAT_KEYS) st[k] += d[k] ?? 0 }
  return s
}
const empty = (): DerivedState => ({ seq: 0, requests: {}, asks: {}, beds: {}, stats: {} })

type Row = Record<string, unknown>
const toAsk = (r: Row): AskRow => ({ id: Number(r.id), requestId: r.request_id as string, hospitalId: r.hospital_id as string, status: r.status as AskStatus, askedAt: r.asked_at as string, answeredAt: (r.answered_at as string) ?? null, doctor: (r.doctor as string) ?? null, kept: r.kept == null ? null : r.kept === 1, bedKind: (r.bed_kind as string) ?? null })
const toRequest = (r: Row): RequestRow => ({ id: r.id as string, need: r.need as string, ageBand: (r.age_band as string) ?? null, status: r.status as RequestStatus, createdAt: r.created_at as string, idemKey: (r.idem_key as string) ?? null })
const toEvent = (r: Row): EventRow => ({ seq: Number(r.id), requestId: (r.request_id as string) ?? null, hospitalId: (r.hospital_id as string) ?? null, type: r.type as string, payload: JSON.parse(r.payload as string), actor: (r.actor as string) ?? null, at: r.at as string, version: Number(r.version) })
const sqliteCode = (e: unknown) => (e as { errcode?: number }).errcode ?? -1
const BUSY = 5, UNIQUE = 2067, CHECK = 275
const minutesBetween = (a: string, b: string) => Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 6000) / 10)

export interface StoreOptions { now?: () => number; busyTimeoutMs?: number }
export type Store = ReturnType<typeof openStore>

/** Open (and create if needed) a store. file is a path or ':memory:'. Several stores may open the same file; the database
    serialises their writes. Every write method is one transaction that also appends its events. */
export function openStore(file: string, o: StoreOptions = {}) {
  const db: DB = new DatabaseSync(file)
  const now = () => new Date((o.now ?? Date.now)()).toISOString()
  db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(o.busyTimeoutMs ?? 5000))}`)
  db.exec('PRAGMA foreign_keys = ON')
  // WAL: readers do not block the writer, and COMMIT is durable once it is in the log. In-memory databases ignore it.
  db.exec('PRAGMA journal_mode = WAL'); db.exec('PRAGMA synchronous = FULL')
  db.exec(SCHEMA)
  const q = (sql: string) => db.prepare(sql)

  let depth = 0
  /** Run fn atomically. Nested calls become savepoints, so a method can call another without breaking atomicity.
      Errors from SQLite are turned into Conflict where the database itself refused the change. */
  function transaction<T>(fn: () => T): T {
    const sp = `sp${depth}`
    try { db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`) } catch (e) { throw sqliteCode(e) === BUSY ? new Conflict('Another change is in progress. Try again') : e }
    depth++
    try {
      const r = fn(); depth--
      db.exec(depth === 0 ? 'COMMIT' : `RELEASE ${sp}`); return r
    } catch (e) {
      depth--
      db.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`)
      if (e instanceof StoreError) throw e
      const c = sqliteCode(e)
      if (c === UNIQUE || c === CHECK || c === BUSY) throw Object.assign(new Conflict((e as Error).message), { cause: e })
      throw e
    }
  }

  const insertEvent = q('INSERT INTO events (request_id, hospital_id, type, payload, actor, at, version) VALUES (?, ?, ?, ?, ?, ?, ?)')
  /** Append one event and move the live projection with it. Always call inside the transaction that made the change. */
  function appendEvent(e: { requestId?: string | null; hospitalId?: string | null; type: string; payload?: Record<string, unknown>; actor?: string | null; at?: string; version?: number }): EventRow {
    return transaction(() => {
      const row: Omit<EventRow, 'seq'> = { requestId: e.requestId ?? null, hospitalId: e.hospitalId ?? null, type: e.type, payload: e.payload ?? {}, actor: e.actor ?? null, at: e.at ?? now(), version: e.version ?? 1 }
      const r = insertEvent.run(row.requestId, row.hospitalId, row.type, JSON.stringify(row.payload), row.actor, row.at, row.version)
      const ev = { seq: Number(r.lastInsertRowid), ...row }; project(ev); return ev
    })
  }
  const bump = q(`INSERT INTO hospital_stats (hospital_id, ${STAT_KEYS.join(', ')}) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (hospital_id) DO UPDATE SET ${STAT_KEYS.map(k => `${k} = ${k} + excluded.${k}`).join(', ')}`)
  function project(e: EventRow) {
    const d = statDelta(e)
    if (d === 'reset') q('DELETE FROM hospital_stats').run()
    else if (d && e.hospitalId) bump.run(e.hospitalId, ...STAT_KEYS.map(k => d[k] ?? 0))
  }

  const getAskRow = q('SELECT * FROM asks WHERE id = ?')
  const getRequestRow = q('SELECT * FROM requests WHERE id = ?')
  function mustAsk(id: number) { const r = getAskRow.get(id); if (!r) throw new NotFound('No such ask'); return toAsk(r) }
  function mustRequest(id: string) { const r = getRequestRow.get(id); if (!r) throw new NotFound('No such request'); return toRequest(r) }

  function seedHospitals(list: readonly SeedHospital[], actor = 'seed') {
    transaction(() => {
      for (const h of list) {
        q(`INSERT INTO hospitals (id, name, area, lat, lng) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET name = excluded.name, area = excluded.area, lat = excluded.lat, lng = excluded.lng`).run(h.id, h.name, h.area ?? null, h.lat ?? null, h.lng ?? null)
        for (const need of h.can) q('INSERT INTO capabilities (hospital_id, need) VALUES (?, ?) ON CONFLICT DO NOTHING').run(h.id, need)
        for (const [kind, total] of Object.entries(h.beds ?? { icu: h.report?.beds ?? 0 })) {
          const old = q('SELECT total FROM beds WHERE hospital_id = ? AND kind = ?').get(h.id, kind)
          if (old && old.total === total) continue
          q('INSERT INTO beds (hospital_id, kind, total) VALUES (?, ?, ?) ON CONFLICT (hospital_id, kind) DO UPDATE SET total = excluded.total').run(h.id, kind, total)
          appendEvent({ hospitalId: h.id, type: 'beds.set', payload: { kind, total }, actor })
        }
      }
    })
  }

  /** Idempotent: a second call with the same idemKey returns the first request (created: false) and writes nothing. */
  function createRequest(a: { need: string; ageBand?: string | null; idemKey?: string | null; actor?: string }): RequestRow & { created: boolean } {
    return transaction(() => {
      if (a.idemKey) { const old = q('SELECT * FROM requests WHERE idem_key = ?').get(a.idemKey); if (old) return { ...toRequest(old), created: false } }
      const id = randomUUID(), at = now()
      q('INSERT INTO requests (id, need, age_band, status, created_at, idem_key) VALUES (?, ?, ?, ?, ?, ?)').run(id, a.need, a.ageBand ?? null, 'open', at, a.idemKey ?? null)
      appendEvent({ requestId: id, type: 'request.created', payload: { need: a.need, ageBand: a.ageBand ?? null }, actor: a.actor ?? null, at })
      return { ...mustRequest(id), created: true }
    })
  }

  function addAsk(requestId: string, hospitalId: string, actor: string | null = null): AskRow {
    return transaction(() => {
      const r = mustRequest(requestId)
      if (r.status !== 'open') throw new Conflict('This request is not open')
      if (!q('SELECT 1 FROM capabilities WHERE hospital_id = ? AND need = ?').get(hospitalId, r.need)) throw new StoreError('That hospital cannot treat this need')
      const at = now()
      const id = Number(q("INSERT INTO asks (request_id, hospital_id, status, asked_at) VALUES (?, ?, 'queued', ?)").run(requestId, hospitalId, at).lastInsertRowid)
      appendEvent({ requestId, hospitalId, type: 'ask.sent', payload: { askId: id }, actor, at })
      return mustAsk(id)
    })
  }

  /** Move an ask along the state machine. Any move not in TRANSITIONS is rejected. The UPDATE is conditional on the old
      status too (optimistic check), so two racing callers cannot both make the same move. */
  function setAskStatus(askId: number, to: AskStatus, o: { doctor?: string; actor?: string } = {}): AskRow {
    return transaction(() => {
      const a = mustAsk(askId)
      if (to === 'confirmed') throw new IllegalTransition('Use confirm(), which also holds a bed')
      if (!TRANSITIONS[a.status].includes(to)) throw new IllegalTransition(`An ask cannot go from ${a.status} to ${to}`)
      if (to === 'accepted' && !o.doctor?.trim()) throw new StoreError('A named doctor must accept')
      const at = now()
      const askedAt = to === 'ringing' ? at : a.askedAt // minutes to answer count from when the phone rang
      const answeredAt = ['possible', 'refused', 'silent'].includes(to) ? at : a.answeredAt
      const doctor = to === 'accepted' ? o.doctor!.trim() : a.doctor
      if (q('UPDATE asks SET status = ?, asked_at = ?, answered_at = ?, doctor = ? WHERE id = ? AND status = ?').run(to, askedAt, answeredAt, doctor, askId, a.status).changes !== 1) throw new Conflict('The ask changed. Try again')
      const payload: Record<string, unknown> = { askId }
      if (to === 'accepted') payload.doctor = doctor
      if (to === 'accepted' || to === 'refused') payload.minutes = answeredAt ? minutesBetween(askedAt, answeredAt) : null
      appendEvent({ requestId: a.requestId, hospitalId: a.hospitalId, type: `ask.${to}`, payload, actor: o.actor ?? null, at })
      return mustAsk(askId)
    })
  }

  /** The guide's confirm, step for step, as ONE transaction: hold a bed only if one is free, confirm the accepted ask,
      release every other open ask, write the events. Any failure rolls all of it back. No free bed -> Conflict (409). */
  function confirm(requestId: string, askId: number, bedKind = 'icu', actor: string | null = null): AskRow {
    return transaction(() => {
      const a = mustAsk(askId)
      if (a.requestId !== requestId) throw new NotFound('That ask belongs to another request')
      if (q('UPDATE beds SET held = held + 1 WHERE hospital_id = ? AND kind = ? AND held < total').run(a.hospitalId, bedKind).changes === 0) throw new Conflict('No bed free')
      if (q("UPDATE asks SET status = 'confirmed', bed_kind = ? WHERE id = ? AND status = 'accepted'").run(bedKind, askId).changes === 0) throw new Conflict('Only an accepted ask can be confirmed')
      if (q("UPDATE requests SET status = 'confirmed' WHERE id = ? AND status = 'open'").run(requestId).changes === 0) throw new Conflict('This request is already confirmed or closed')
      const others = q(`SELECT id, hospital_id FROM asks WHERE request_id = ? AND id <> ? AND status IN (${OPEN.map(() => '?').join(', ')})`).all(requestId, askId, ...OPEN)
      q(`UPDATE asks SET status = 'released' WHERE request_id = ? AND id <> ? AND status IN (${OPEN.map(() => '?').join(', ')})`).run(requestId, askId, ...OPEN)
      const at = now()
      for (const x of others) appendEvent({ requestId, hospitalId: x.hospital_id as string, type: 'ask.released', payload: { askId: Number(x.id) }, actor, at })
      appendEvent({ requestId, hospitalId: a.hospitalId, type: 'request.confirmed', payload: { askId, bedKind }, actor, at })
      return mustAsk(askId)
    })
  }

  function confirmedAsk(requestId: string) {
    const r = q("SELECT * FROM asks WHERE request_id = ? AND status = 'confirmed'").get(requestId)
    if (!r) throw new Conflict('This request has no confirmed hospital'); return toAsk(r)
  }
  /** Give the bed back (crew cancelled or redirected before arrival). The request opens again so it can be asked anew. */
  function releaseHold(requestId: string, actor: string | null = null): AskRow {
    return transaction(() => {
      const a = confirmedAsk(requestId)
      q('UPDATE beds SET held = held - 1 WHERE hospital_id = ? AND kind = ?').run(a.hospitalId, a.bedKind)
      q("UPDATE asks SET status = 'released' WHERE id = ?").run(a.id)
      q("UPDATE requests SET status = 'open' WHERE id = ?").run(requestId)
      appendEvent({ requestId, hospitalId: a.hospitalId, type: 'hold.released', payload: { askId: a.id, bedKind: a.bedKind }, actor })
      return mustAsk(a.id)
    })
  }
  /** At the door: kept = treated as promised. Either way the hold ends (a kept bed is now a patient, not a hold).
      Turned away releases the ask and reopens the request, so Jeeva can ask again from that door. */
  function recordOutcome(requestId: string, kept: boolean, actor: string | null = null): AskRow {
    return transaction(() => {
      const a = confirmedAsk(requestId)
      q('UPDATE beds SET held = held - 1 WHERE hospital_id = ? AND kind = ?').run(a.hospitalId, a.bedKind)
      q('UPDATE asks SET kept = ?, status = ? WHERE id = ?').run(kept ? 1 : 0, kept ? 'confirmed' : 'released', a.id)
      q('UPDATE requests SET status = ? WHERE id = ?').run(kept ? 'closed' : 'open', requestId)
      appendEvent({ requestId, hospitalId: a.hospitalId, type: 'outcome', payload: { askId: a.id, bedKind: a.bedKind, kept }, actor })
      return mustAsk(a.id)
    })
  }

  const scryptOpts = { N: 16384, r: 8, p: 1 }
  /** PINs are stored only as salted scrypt hashes. */
  function addUser(u: { id: string; role: 'control' | 'crew' | 'hospital'; hospitalId?: string | null; pin: string }) {
    const salt = randomBytes(16), hash = scryptSync(u.pin, salt, 32, scryptOpts)
    transaction(() => q('INSERT INTO users (id, role, hospital_id, pin_hash) VALUES (?, ?, ?, ?)').run(u.id, u.role, u.hospitalId ?? null, `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`))
  }
  function checkPin(id: string, pin: string): { id: string; role: string; hospitalId: string | null } | null {
    const r = q('SELECT * FROM users WHERE id = ?').get(id); if (!r) return null
    const [, salt, hash] = String(r.pin_hash).split('$'), want = Buffer.from(hash, 'base64')
    return timingSafeEqual(scryptSync(pin, Buffer.from(salt, 'base64'), want.length, scryptOpts), want) ? { id, role: r.role as string, hospitalId: (r.hospital_id as string) ?? null } : null
  }

  // ---- Reads, projections, replay ----
  const events = (afterSeq = 0, upToSeq = Number.MAX_SAFE_INTEGER): EventRow[] => q('SELECT * FROM events WHERE id > ? AND id <= ? ORDER BY id').all(afterSeq, upToSeq).map(toEvent)
  const lastSeq = () => Number(q('SELECT COALESCE(MAX(id), 0) AS s FROM events').get()!.s)

  function stats(hospitalId: string): Stats {
    const r = q('SELECT * FROM hospital_stats WHERE hospital_id = ?').get(hospitalId)
    return r ? Object.fromEntries(STAT_KEYS.map(k => [k, Number(r[k])])) as unknown as Stats : zero()
  }
  /** Throw the projection away and rebuild it from every event. Returns the number of events read. */
  function rebuildProjections(): number {
    return transaction(() => { q('DELETE FROM hospital_stats').run(); const all = events(); for (const e of all) project(e); return all.length })
  }
  /** Current state read from the normal tables (and the stats projection). replay() must always equal this. */
  function state(): DerivedState {
    const s = empty(); s.seq = lastSeq()
    for (const r of q('SELECT * FROM requests').all()) s.requests[r.id as string] = { need: r.need as string, ageBand: (r.age_band as string) ?? null, status: r.status as RequestStatus }
    for (const r of q('SELECT * FROM asks').all().map(toAsk)) s.asks[String(r.id)] = { requestId: r.requestId, hospitalId: r.hospitalId, status: r.status, doctor: r.doctor, kept: r.kept }
    for (const r of q('SELECT * FROM beds').all()) s.beds[`${r.hospital_id}:${r.kind}`] = { total: Number(r.total), held: Number(r.held) }
    for (const r of q('SELECT hospital_id FROM hospital_stats').all()) s.stats[r.hospital_id as string] = stats(r.hospital_id as string)
    return s
  }
  /** Save the derived state at the current seq, so later replays start here instead of at event 1. */
  function snapshot(): number {
    const s = replay(); q('INSERT INTO snapshots (seq, at, state) VALUES (?, ?, ?) ON CONFLICT (seq) DO NOTHING').run(s.seq, now(), JSON.stringify(s)); return s.seq
  }
  /** Work out the state from events alone, up to and including upToSeq. Starts from the newest snapshot at or before it. */
  function replay(upToSeq = Number.MAX_SAFE_INTEGER, o: { useSnapshots?: boolean } = {}): DerivedState {
    const snap = o.useSnapshots === false ? undefined : q('SELECT state FROM snapshots WHERE seq <= ? ORDER BY seq DESC LIMIT 1').get(upToSeq)
    const start: DerivedState = snap ? JSON.parse(snap.state as string) : empty()
    return events(start.seq, upToSeq).reduce(apply, start)
  }
  /** What was known about a hospital at a moment: only events stamped at or before it. Building ML features this way keeps
      later outcomes from leaking into the training row for an earlier ask. */
  function statsAsOf(hospitalId: string, at: string | number | Date): Stats {
    const iso = new Date(at).toISOString(), s = zero()
    for (const r of q("SELECT * FROM events WHERE at <= ? AND (hospital_id = ? OR type = 'stats.reset') ORDER BY at, id").all(iso, hospitalId)) {
      const d = statDelta(toEvent(r)); if (d === 'reset') Object.assign(s, zero()); else if (d) for (const k of STAT_KEYS) s[k] += d[k] ?? 0
    }
    return s
  }

  /** The engine's Answer[] for one hospital, newest first, since the last reset, so Network.learn can be fed from here. */
  function answersFor(hospitalId: string, nowMs = (o.now ?? Date.now)()): Answer[] {
    const after = Number(q("SELECT COALESCE(MAX(id), 0) AS s FROM events WHERE type = 'stats.reset'").get()!.s)
    const out: (Answer & { askId?: number; t: string })[] = []
    for (const e of q('SELECT * FROM events WHERE id > ? AND hospital_id = ? ORDER BY id').all(after, hospitalId).map(toEvent)) {
      const p = e.payload
      if (e.type === 'result' && ['yes', 'no', 'silent'].includes(p.answer as string)) out.push({ t: e.at, answer: p.answer as Answer['answer'], minutes: (p.minutes as number) ?? null, kept: (p.kept as boolean) ?? null, daysAgo: 0 })
      else if (e.type === 'ask.accepted' || e.type === 'ask.refused' || e.type === 'ask.silent') out.push({ t: e.at, askId: p.askId as number, answer: e.type === 'ask.accepted' ? 'yes' : e.type === 'ask.refused' ? 'no' : 'silent', minutes: e.type === 'ask.silent' ? null : (p.minutes as number) ?? null, kept: null, daysAgo: 0 })
      else if (e.type === 'outcome') { const a = out.findLast(x => x.askId === p.askId); if (a) a.kept = !!p.kept }
    }
    return out.reverse().map(({ t, answer, minutes, kept }) => ({ daysAgo: Math.max(0, (nowMs - Date.parse(t)) / 864e5), answer, minutes, kept }))
  }

  /** One old-format log line. 'result' lines become version 0 events, 'reset' becomes stats.reset; anything else is skipped.
      Each distinct line is taken once, however often it is offered (the hash of the line is remembered), so the server can
      mirror each line as it writes it and still import the whole file again on the next start. */
  function importLine(line: string): 'imported' | 'duplicate' | 'skipped' {
    if (!line.trim()) return 'skipped'
    let l: Record<string, unknown>; try { l = JSON.parse(line) } catch { return 'skipped' }
    const at = typeof l?.at === 'string' && !isNaN(Date.parse(l.at)) ? new Date(l.at).toISOString() : null
    const ok = at && (l.event === 'reset' || (l.event === 'result' && typeof l.hospital === 'string' && ['yes', 'no', 'silent'].includes(l.answer as string)))
    if (!ok) return 'skipped'
    return transaction(() => {
      const hash = createHash('sha256').update(line.trim()).digest('hex')
      if (q('INSERT INTO imported_lines (hash) VALUES (?) ON CONFLICT DO NOTHING').run(hash).changes === 0) return 'duplicate' as const
      // The old case code is random and the need is not personal, so both are safe to keep; nothing else is copied.
      if (l.event === 'reset') appendEvent({ type: 'stats.reset', actor: 'import', at, version: 0 })
      else appendEvent({ hospitalId: l.hospital as string, type: 'result', payload: { hospital: l.hospital, need: l.need ?? null, answer: l.answer, minutes: typeof l.minutes === 'number' ? l.minutes : null, kept: typeof l.kept === 'boolean' ? l.kept : null }, actor: 'import', at, version: 0 })
      return 'imported' as const
    })
  }
  /** Migrate the old append-only JSONL log, every line through importLine, in one transaction. */
  function importLog(path: string): { imported: number; duplicates: number; skipped: number } {
    const n = { imported: 0, duplicates: 0, skipped: 0 }
    if (!fs.existsSync(path)) return n
    transaction(() => {
      for (const line of fs.readFileSync(path, 'utf8').split('\n')) {
        if (!line.trim()) continue
        const r = importLine(line); if (r === 'imported') n.imported++; else if (r === 'duplicate') n.duplicates++; else n.skipped++
      }
    })
    return n
  }

  // ---- Small reads the server needs: owner checks, timers after a restart, metrics, training data ----
  /** Who created a request: the actor of its request.created event (the ambulance token's subject). */
  function ownerOf(requestId: string): string | null {
    const r = q("SELECT actor FROM events WHERE request_id = ? AND type = 'request.created' ORDER BY id LIMIT 1").get(requestId)
    return r ? ((r.actor as string) ?? null) : null
  }
  /** Asks that still need a timer: open ones, and confirmed holds whose request has no outcome yet. */
  function liveAsks(): AskRow[] {
    return q(`SELECT a.* FROM asks a JOIN requests r ON r.id = a.request_id
      WHERE a.status IN ('queued', 'ringing', 'possible', 'accepted') OR (a.status = 'confirmed' AND r.status = 'confirmed') ORDER BY a.id`).all().map(toAsk)
  }
  /** When this request's hospital was last confirmed (the hold started), or null. */
  function confirmedAt(requestId: string): string | null {
    const r = q("SELECT at FROM events WHERE request_id = ? AND type = 'request.confirmed' ORDER BY id DESC LIMIT 1").get(requestId)
    return r ? (r.at as string) : null
  }
  /** When an ask last changed (for timers rebuilt after a restart). */
  function askChangedAt(askId: number): string | null {
    const r = q("SELECT at FROM events WHERE type LIKE 'ask.%' AND json_extract(payload, '$.askId') = ? ORDER BY id DESC LIMIT 1").get(askId)
    return r ? (r.at as string) : null
  }
  /** Hospitals with a confirmed patient not yet arrived, and how many: the ranking's "inbound". */
  function inbound(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const r of q("SELECT a.hospital_id AS h, COUNT(*) AS n FROM asks a JOIN requests r ON r.id = a.request_id WHERE a.status = 'confirmed' AND r.status = 'confirmed' GROUP BY a.hospital_id").all()) out[r.h as string] = Number(r.n)
    return out
  }
  /** Stores (or replaces) a user's PIN hash as given. The hash is made by the caller (auth.hashPin); the plain PIN never arrives here. */
  function setUserPinHash(u: { id: string; role: 'control' | 'crew' | 'hospital'; hospitalId?: string | null; pinHash: string }) {
    transaction(() => q('INSERT INTO users (id, role, hospital_id, pin_hash) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET role = excluded.role, hospital_id = excluded.hospital_id, pin_hash = excluded.pin_hash').run(u.id, u.role, u.hospitalId ?? null, u.pinHash))
  }
  function userPinHash(id: string): string | null { const r = q('SELECT pin_hash FROM users WHERE id = ?').get(id); return r ? (r.pin_hash as string) : null }
  /** The numbers the guide says to watch, straight from the tables and events. Times in seconds. */
  function kpis() {
    const requests: Record<RequestStatus, number> = { open: 0, confirmed: 0, closed: 0 }
    for (const r of q('SELECT status, COUNT(*) AS n FROM requests GROUP BY status').all()) requests[r.status as RequestStatus] = Number(r.n)
    const spans = (types: string[]) => {
      const rows = q(`SELECT (julianday(MIN(e.at)) - julianday(r.created_at)) * 86400 AS s FROM requests r JOIN events e ON e.request_id = r.id
        WHERE e.type IN (${types.map(() => '?').join(', ')}) GROUP BY r.id`).all(...types)
      const v = rows.map(r => Math.max(0, Number(r.s)))
      return { count: v.length, sum: v.reduce((a, b) => a + b, 0) }
    }
    const t = q('SELECT COALESCE(SUM(asked), 0) AS asked, COALESCE(SUM(silent), 0) AS silent, COALESCE(SUM(arrivals), 0) AS arrivals, COALESCE(SUM(kept), 0) AS kept FROM hospital_stats').get()!
    const asks: Record<string, number> = {}
    for (const r of q('SELECT status, COUNT(*) AS n FROM asks GROUP BY status').all()) asks[r.status as string] = Number(r.n)
    return { requests, asks, firstAnswer: spans(['ask.possible', 'ask.refused', 'ask.silent']), toYes: spans(['ask.accepted']),
      asked: Number(t.asked), silent: Number(t.silent), arrivals: Number(t.arrivals), broken: Number(t.arrivals) - Number(t.kept), events: lastSeq() }
  }
  /** Every past answer since the last reset, oldest first, for training: live asks (with their request's need and later
      outcome) and imported 'result' lines. There is no personal data to return. */
  function answerHistory(): { at: string; hospital: string; need: string | null; answer: 'yes' | 'no' | 'silent'; minutes: number | null; kept: boolean | null }[] {
    const after = Number(q("SELECT COALESCE(MAX(id), 0) AS s FROM events WHERE type = 'stats.reset'").get()!.s)
    const out: { at: string; hospital: string; need: string | null; answer: 'yes' | 'no' | 'silent'; minutes: number | null; kept: boolean | null; askId?: number }[] = []
    const needOf = new Map<string, string>()
    for (const e of q("SELECT * FROM events WHERE id > ? AND type IN ('request.created', 'result', 'ask.accepted', 'ask.refused', 'ask.silent', 'outcome') ORDER BY id").all(after).map(toEvent)) {
      const p = e.payload
      if (e.type === 'request.created') needOf.set(e.requestId!, p.need as string)
      else if (e.type === 'result') out.push({ at: e.at, hospital: e.hospitalId!, need: (p.need as string) ?? null, answer: p.answer as 'yes' | 'no' | 'silent', minutes: (p.minutes as number) ?? null, kept: (p.kept as boolean) ?? null })
      else if (e.type === 'outcome') { const a = out.findLast(x => x.askId === p.askId); if (a) a.kept = !!p.kept }
      else out.push({ at: e.at, hospital: e.hospitalId!, need: needOf.get(e.requestId!) ?? null, answer: e.type === 'ask.accepted' ? 'yes' : e.type === 'ask.refused' ? 'no' : 'silent', minutes: e.type === 'ask.silent' ? null : (p.minutes as number) ?? null, kept: null, askId: p.askId as number })
    }
    return out.map(({ askId: _, ...r }) => r)
  }

  return {
    db, transaction, appendEvent, seedHospitals, createRequest, addAsk, setAskStatus, confirm, releaseHold, recordOutcome, addUser, checkPin,
    getRequest: (id: string) => mustRequest(id),
    getAsk: (id: number) => mustAsk(id),
    asksFor: (requestId: string) => q('SELECT * FROM asks WHERE request_id = ? ORDER BY id').all(requestId).map(toAsk),
    beds: (hospitalId: string) => Object.fromEntries(q('SELECT kind, total, held FROM beds WHERE hospital_id = ?').all(hospitalId).map(r => [r.kind as string, { total: Number(r.total), held: Number(r.held) }])),
    events, lastSeq, stats, rebuildProjections, state, snapshot, replay, statsAsOf, answersFor, importLog, importLine,
    ownerOf, liveAsks, confirmedAt, askChangedAt, inbound, setUserPinHash, userPinHash, kpis, answerHistory,
    /** A cheap query that fails if the database is unusable, for /healthz. */
    ping: () => q('SELECT 1 AS ok').get()?.ok === 1,
    close: () => db.close(),
  }
}

