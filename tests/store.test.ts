import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, Conflict, IllegalTransition, type Store } from '../server/store.ts'
import { CITY } from '../src/engine/city.ts'

const HOSPITALS = [
  { id: 'a', name: 'A', can: ['stroke', 'general'], beds: { icu: 1 } },
  { id: 'b', name: 'B', can: ['stroke'], beds: { icu: 2 } },
  { id: 'c', name: 'C', can: ['stroke'], beds: { icu: 0 } },
]
let t = Date.parse('2026-01-01T00:00:00Z')
const clock = () => t
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jeeva-store-')), 'db.sqlite')

/** Walk one ask to accepted, a minute per step. */
function accept(s: Store, requestId: string, hospital: string) {
  const a = s.addAsk(requestId, hospital, 'crew')
  t += 60e3; s.setAskStatus(a.id, 'ringing')
  t += 120e3; s.setAskStatus(a.id, 'possible')
  t += 60e3; return s.setAskStatus(a.id, 'accepted', { doctor: 'Dr Rao' })
}

let s: Store
beforeEach(() => { t = Date.parse('2026-01-01T00:00:00Z'); s = openStore(':memory:', { now: clock }); s.seedHospitals(HOSPITALS) })
afterEach(() => s.close())

describe('schema and settings', () => {
  it('uses WAL and foreign keys on a file database', () => {
    const f = openStore(tmp())
    expect(f.db.prepare('PRAGMA journal_mode').get()!.journal_mode).toBe('wal')
    expect(f.db.prepare('PRAGMA foreign_keys').get()!.foreign_keys).toBe(1)
    expect(() => f.db.exec("INSERT INTO asks (request_id, hospital_id, status, asked_at) VALUES ('nope', 'nope', 'queued', 'x')")).toThrow(/FOREIGN KEY/)
    f.close()
  })
  it('seeds the real city pack, beds from each report', () => {
    const f = openStore(':memory:'); f.seedHospitals(CITY.hospitals)
    const h = CITY.hospitals[0]
    expect(f.beds(h.id)).toEqual({ icu: { total: h.report!.beds, held: 0 } })
    f.seedHospitals(CITY.hospitals) // re-seeding is a no-op, not a second event
    expect(f.events().filter(e => e.type === 'beds.set')).toHaveLength(CITY.hospitals.length)
    f.close()
  })
  it('CHECK keeps held between 0 and total', () => {
    expect(() => s.db.exec("UPDATE beds SET held = 2 WHERE hospital_id = 'a'")).toThrow(/CHECK/)
    expect(() => s.db.exec("UPDATE beds SET held = -1 WHERE hospital_id = 'b'")).toThrow(/CHECK/)
    expect(s.beds('a').icu.held).toBe(0)
  })
  it('events cannot be edited or deleted', () => {
    expect(() => s.db.exec("UPDATE events SET type = 'x'")).toThrow(/append-only/)
    expect(() => s.db.exec('DELETE FROM events')).toThrow(/append-only/)
  })
  it('stores PINs only as hashes', () => {
    s.addUser({ id: 'desk-a', role: 'hospital', hospitalId: 'a', pin: '1234' })
    expect(String(s.db.prepare('SELECT pin_hash FROM users').get()!.pin_hash)).not.toContain('1234')
    expect(s.checkPin('desk-a', '1234')).toEqual({ id: 'desk-a', role: 'hospital', hospitalId: 'a' })
    expect(s.checkPin('desk-a', '9999')).toBeNull()
  })
})

describe('requests and asks', () => {
  it('an idempotency key makes a double tap one request', () => {
    const one = s.createRequest({ need: 'stroke', ageBand: 'Adult', idemKey: 'tap-1' })
    const two = s.createRequest({ need: 'stroke', ageBand: 'Adult', idemKey: 'tap-1' })
    expect(one.created).toBe(true); expect(two.created).toBe(false); expect(two.id).toBe(one.id)
    expect(s.db.prepare('SELECT COUNT(*) AS n FROM requests').get()!.n).toBe(1)
    expect(s.events().filter(e => e.type === 'request.created')).toHaveLength(1)
    expect(() => s.db.exec(`INSERT INTO requests (id, need, created_at, idem_key) VALUES ('x', 'stroke', 'now', 'tap-1')`)).toThrow(/UNIQUE/)
  })
  it('refuses a hospital that cannot treat the need', () => {
    const r = s.createRequest({ need: 'general' })
    expect(() => s.addAsk(r.id, 'b')).toThrow(/cannot treat/)
  })
  it('rejects every move not in the state machine', () => {
    const r = s.createRequest({ need: 'stroke' }), a = s.addAsk(r.id, 'a')
    expect(() => s.setAskStatus(a.id, 'accepted', { doctor: 'X' })).toThrow(IllegalTransition) // queued -> accepted skips ringing
    expect(() => s.setAskStatus(a.id, 'possible')).toThrow(IllegalTransition)
    expect(() => s.setAskStatus(a.id, 'confirmed')).toThrow(/confirm\(\)/)
    s.setAskStatus(a.id, 'ringing'); s.setAskStatus(a.id, 'refused')
    expect(() => s.setAskStatus(a.id, 'ringing')).toThrow(IllegalTransition) // refused is final
    expect(() => s.setAskStatus(a.id, 'released')).toThrow(IllegalTransition)
    const b = s.addAsk(r.id, 'b'); s.setAskStatus(b.id, 'ringing'); s.setAskStatus(b.id, 'possible')
    expect(() => s.setAskStatus(b.id, 'accepted')).toThrow(/named doctor/)
    expect(new IllegalTransition('x').status).toBe(422)
  })
  it('lets a silent ask be answered later by the SMS link, and nothing else', () => {
    const r = s.createRequest({ need: 'stroke' }), a = s.addAsk(r.id, 'a'), c = s.addAsk(r.id, 'c')
    s.setAskStatus(a.id, 'ringing'); s.setAskStatus(a.id, 'silent')
    expect(() => s.setAskStatus(a.id, 'accepted', { doctor: 'X' })).toThrow(IllegalTransition) // the link says maybe first
    expect(() => s.setAskStatus(a.id, 'ringing')).toThrow(IllegalTransition)
    s.setAskStatus(a.id, 'possible'); s.setAskStatus(a.id, 'accepted', { doctor: 'Dr Rao' })
    expect(s.events().filter(e => e.payload.askId === a.id).map(e => e.type)).toEqual(['ask.sent', 'ask.ringing', 'ask.silent', 'ask.possible', 'ask.accepted'])
    s.setAskStatus(c.id, 'ringing'); s.setAskStatus(c.id, 'silent'); s.setAskStatus(c.id, 'refused')
    expect(() => s.setAskStatus(c.id, 'possible')).toThrow(IllegalTransition) // a no by link is final too
    expect(s.replay()).toEqual(s.state())
  })
  it('records answer minutes from when the phone rang', () => {
    const r = s.createRequest({ need: 'stroke' }), a = accept(s, r.id, 'a')
    expect(a.doctor).toBe('Dr Rao')
    expect(s.events().find(e => e.type === 'ask.accepted')!.payload.minutes).toBe(2)
  })
})

describe('confirm: one ACID transaction', () => {
  it('holds a bed, confirms, releases the others, writes events', () => {
    const r = s.createRequest({ need: 'stroke' }), a = accept(s, r.id, 'a'), b = s.addAsk(r.id, 'b')
    s.confirm(r.id, a.id)
    expect(s.beds('a').icu.held).toBe(1)
    expect(s.getAsk(a.id).status).toBe('confirmed'); expect(s.getAsk(b.id).status).toBe('released')
    expect(s.getRequest(r.id).status).toBe('confirmed')
    expect(s.events().slice(-2).map(e => e.type)).toEqual(['ask.released', 'request.confirmed'])
  })
  it('no free bed -> Conflict 409 and nothing changes', () => {
    const r = s.createRequest({ need: 'stroke' }), c = accept(s, r.id, 'c'), before = s.lastSeq()
    const e = (() => { try { s.confirm(r.id, c.id) } catch (x) { return x } })()
    expect(e).toBeInstanceOf(Conflict); expect((e as Conflict).status).toBe(409)
    expect(s.getAsk(c.id).status).toBe('accepted'); expect(s.lastSeq()).toBe(before)
  })
  it('a failure after the bed was held rolls the bed back too', () => {
    const r = s.createRequest({ need: 'stroke' }), a = s.addAsk(r.id, 'a') // queued, not accepted
    const before = s.lastSeq()
    expect(() => s.confirm(r.id, a.id)).toThrow(/accepted/)
    expect(s.beds('a').icu.held).toBe(0); expect(s.lastSeq()).toBe(before)
  })
  it('a thrown error inside transaction() leaves no partial writes', () => {
    const before = s.state()
    expect(() => s.transaction(() => { s.createRequest({ need: 'stroke', idemKey: 'k' }); s.db.exec("UPDATE beds SET held = 1 WHERE hospital_id = 'b'"); throw new Error('crash') })).toThrow('crash')
    expect(s.state()).toEqual(before)
    expect(s.createRequest({ need: 'stroke', idemKey: 'k' }).created).toBe(true)
  })
  it('a second confirm for the same request is refused', () => {
    const r = s.createRequest({ need: 'stroke' }), a = accept(s, r.id, 'a')
    s.confirm(r.id, a.id)
    expect(() => s.confirm(r.id, a.id)).toThrow(Conflict)
    expect(s.beds('a').icu.held).toBe(1)
  })
  it('the partial unique index blocks two confirmed asks even from raw SQL that skips every check', () => {
    const r = s.createRequest({ need: 'stroke' }), a = accept(s, r.id, 'a'), b = accept(s, r.id, 'b')
    s.confirm(r.id, a.id)
    expect(() => s.db.exec(`UPDATE asks SET status = 'confirmed' WHERE id = ${b.id}`)).toThrow(/UNIQUE/)
    // A different request can still have its own confirmed ask.
    const r2 = s.createRequest({ need: 'stroke' }), b2 = accept(s, r2.id, 'b')
    expect(() => s.db.exec(`UPDATE asks SET status = 'confirmed' WHERE id = ${b2.id}`)).not.toThrow()
  })
  it('two ambulances, one bed, two connections: the second gets 409', () => {
    const file = tmp(), x = openStore(file, { now: clock, busyTimeoutMs: 50 }), y = openStore(file, { now: clock, busyTimeoutMs: 50 })
    x.seedHospitals(HOSPITALS)
    const r1 = x.createRequest({ need: 'stroke' }), r2 = y.createRequest({ need: 'stroke' })
    const a1 = accept(x, r1.id, 'a'), a2 = accept(y, r2.id, 'a')
    // While x is mid-transaction, y cannot even start: the write lock is taken. It is told to retry, not given the bed.
    x.transaction(() => { x.confirm(r1.id, a1.id); expect(() => y.confirm(r2.id, a2.id)).toThrow(Conflict) })
    // After x commits, y's retry sees held = total.
    expect(() => y.confirm(r2.id, a2.id)).toThrow(/No bed free/)
    expect(y.beds('a').icu).toEqual({ total: 1, held: 1 })
    expect(y.getAsk(a2.id).status).toBe('accepted')
    x.close(); y.close()
  })
  it('releaseHold and recordOutcome return the bed', () => {
    const r = s.createRequest({ need: 'stroke' }), a = accept(s, r.id, 'a')
    s.confirm(r.id, a.id); s.releaseHold(r.id)
    expect(s.beds('a').icu.held).toBe(0); expect(s.getRequest(r.id).status).toBe('open')
    const b = accept(s, r.id, 'b'); s.confirm(r.id, b.id)
    s.recordOutcome(r.id, false) // turned away: ask again from that door
    expect(s.beds('b').icu.held).toBe(0); expect(s.getAsk(b.id)).toMatchObject({ kept: false, status: 'released' }); expect(s.getRequest(r.id).status).toBe('open')
    expect(() => s.recordOutcome(r.id, true)).toThrow(/no confirmed/)
  })
})

/** A busy little history across hospitals, with a reset in the middle. */
function history(st: Store) {
  for (let i = 0; i < 6; i++) {
    const r = st.createRequest({ need: 'stroke', idemKey: `h${i}` })
    const a = accept(st, r.id, i % 2 ? 'a' : 'b')
    const c = st.addAsk(r.id, 'c'); st.setAskStatus(c.id, 'ringing'); t += 60e3; st.setAskStatus(c.id, i % 3 ? 'silent' : 'refused')
    st.confirm(r.id, a.id); t += 600e3
    if (i % 3 === 2) st.releaseHold(r.id); else st.recordOutcome(r.id, i !== 4)
    t += 3600e3
    if (i === 2) st.snapshot()
  }
}

describe('event sourcing and CQRS', () => {
  it('replay of events alone equals the live tables and projection', () => {
    history(s)
    expect(s.replay(undefined, { useSnapshots: false })).toEqual(s.state())
    expect(s.stats('b')).toMatchObject({ asked: 3, yes: 3 })
    expect(s.stats('c')).toMatchObject({ asked: 6, no: 2, silent: 4 })
  })
  it('rebuildProjections from events matches the incremental projection', () => {
    history(s)
    const live = { a: s.stats('a'), b: s.stats('b'), c: s.stats('c') }
    s.db.exec('DELETE FROM hospital_stats'); expect(s.stats('a').asked).toBe(0)
    s.rebuildProjections()
    expect({ a: s.stats('a'), b: s.stats('b'), c: s.stats('c') }).toEqual(live)
  })
  it('replay from a snapshot equals replay from event 1, at every seq', () => {
    history(s)
    const snaps = s.db.prepare('SELECT seq FROM snapshots').all()
    expect(snaps).toHaveLength(1)
    for (let seq = 1; seq <= s.lastSeq(); seq++) expect(s.replay(seq)).toEqual(s.replay(seq, { useSnapshots: false }))
  })
  it('a corrupted table can be checked against the events', () => {
    history(s)
    s.db.exec("UPDATE beds SET held = 1 WHERE hospital_id = 'b'") // a bug writes behind the store's back
    expect(s.replay()).not.toEqual(s.state())
  })
  it('statsAsOf sees only what was known at that moment', () => {
    const r = s.createRequest({ need: 'stroke' }), a = accept(s, r.id, 'a')
    s.confirm(r.id, a.id)
    const asked = t
    t += 3600e3; s.recordOutcome(r.id, false)
    expect(s.statsAsOf('a', asked)).toMatchObject({ asked: 1, yes: 1, arrivals: 0, kept: 0 })
    expect(s.statsAsOf('a', t)).toMatchObject({ arrivals: 1, kept: 0 })
    expect(s.statsAsOf('a', Date.parse('2025-01-01T00:00:00Z'))).toEqual({ asked: 0, yes: 0, no: 0, silent: 0, arrivals: 0, kept: 0 })
  })
  it('every event carries a version', () => {
    history(s)
    expect(s.events().every(e => e.version === 1)).toBe(true)
  })
})

describe('old log migration', () => {
  const lines = [
    { at: '2025-12-01T10:00:00.000Z', event: 'result', case: 'K1', hospital: 'a', need: 'stroke', answer: 'no', minutes: 3, kept: null },
    { at: '2025-12-02T10:00:00.000Z', event: 'reset' },
    { at: '2025-12-20T10:00:00.000Z', event: 'result', case: 'K2', hospital: 'a', need: 'stroke', answer: 'yes', minutes: 2, kept: true },
    { at: '2025-12-21T10:00:00.000Z', event: 'asked', case: 'K3', hospital: 'a' },
    { at: '2025-12-22T10:00:00.000Z', event: 'result', case: 'K3', hospital: 'a', answer: 'silent', minutes: null, kept: null },
  ]
  const write = () => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jeeva-log-')), 'log.jsonl'); fs.writeFileSync(f, lines.map(l => JSON.stringify(l)).join('\n') + '\nnot json\n'); return f }

  it('imports results and resets once, as version 0 events', () => {
    const f = write()
    expect(s.importLog(f)).toEqual({ imported: 4, duplicates: 0, skipped: 2 })
    expect(s.importLog(f)).toEqual({ imported: 0, duplicates: 4, skipped: 2 })
    expect(s.events().filter(e => e.version === 0).map(e => e.type)).toEqual(['result', 'stats.reset', 'result', 'result'])
    // The reset zeroes the projection, as the server ignores lines before the last reset.
    expect(s.stats('a')).toEqual({ asked: 2, yes: 1, no: 0, silent: 1, arrivals: 1, kept: 1 })
    expect(s.replay()).toEqual(s.state())
    expect(s.statsAsOf('a', '2025-12-01T12:00:00Z')).toMatchObject({ asked: 1, no: 1 })
  })
  it('answersFor gives Network.learn the engine Answer shape, newest first', () => {
    s.importLog(write())
    const r = s.createRequest({ need: 'stroke' }), a = accept(s, r.id, 'a'); s.confirm(r.id, a.id); s.recordOutcome(r.id, true)
    const got = s.answersFor('a', Date.parse('2026-01-02T00:00:00Z'))
    expect(got.map(x => [x.answer, x.minutes, x.kept])).toEqual([['yes', 2, true], ['silent', null, null], ['yes', 2, true]])
    expect(got[2].daysAgo).toBeCloseTo(12.583, 2)
    expect(got.every(x => x.daysAgo >= 0)).toBe(true)
  })
})
