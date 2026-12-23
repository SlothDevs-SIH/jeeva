import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { createApp } from '../server/server.ts'
let stop: (() => Promise<void>)[] = []; afterEach(async () => { await Promise.all(stop.map(f => f())); stop = [] })
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jeeva-'))
async function up(o = {}) {
  const logFile = path.join(dir(), 'log.jsonl'), app = createApp({ logFile, tickMs: 20, pace: 20, trustLocal: false, ...o }); stop.push(app.stop)
  await new Promise<void>(r => app.server.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const post = async (p: string, b: unknown, t?: string, h: Record<string, string> = {}) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}), ...h }, body: typeof b === 'string' ? b : JSON.stringify(b) }); return { status: r.status, body: await r.json() } }
  const enter = async (k: string) => (await post('/api/enter', { code: app.codes.get(k) })).body.token as string
  const stream = async (p: string, t: string | undefined, ok: (v: any) => boolean, ms = 4000) => { const c = new AbortController(), r = await fetch(base + '/api/stream/' + p, { headers: t ? { Authorization: 'Bearer ' + t } : {}, signal: c.signal }); if (r.status !== 200) { c.abort(); return r.status } const d = r.body!.getReader(), dec = new TextDecoder(), end = Date.now() + ms; let buf = ''; for (;;) { const x = await d.read(); buf += dec.decode(x.value, { stream: true }); const lines = buf.split('\n'); buf = lines.pop()!; for (const l of lines) if (l) { const v = JSON.parse(l); if (ok(v)) { c.abort(); return v } } if (x.done || Date.now() > end) { c.abort(); throw new Error('stream never matched') } } }
  return { app, base, post, enter, stream, logFile }
}
const NEW = { kind: 'ambulance', need: 'stroke', age: 'Adult', place: 'dadar' }

describe('live server', () => {
  it('runs a whole case across two devices, and the record survives a restart', async () => {
    const s = await up({ pace: 0.5 }), crew = await s.enter('crew'), desk = await s.enter('causeway'), hold = new AbortController()
    void fetch(s.base + '/api/stream/hospital/causeway', { headers: { Authorization: 'Bearer ' + desk }, signal: hold.signal }).catch(() => {}); await new Promise(r => setTimeout(r, 100))
    const { code } = (await s.post('/api/do/create', NEW, crew)).body
    expect((await s.stream('hospital/causeway', desk, v => v.cases.length === 1)).cases[0].state).toBe('asked')
    await s.post('/api/do/answer', { hospital: 'causeway', code, say: 'possible' }, desk); expect((await s.post('/api/do/answer', { hospital: 'causeway', code, say: 'accept', doctor: 'Meera Rao' }, desk)).status).toBe(200)
    expect((await s.post('/api/do/confirm', { code, hospital: 'causeway' }, crew)).status).toBe(200); const before = s.app.net.hospitalView('causeway').record.arrivals
    s.app.net.tick(60); expect((await s.post('/api/do/outcome', { code, treated: false }, crew)).status).toBe(200); hold.abort()
    const again = createApp({ logFile: s.logFile, trustLocal: false }); stop.push(again.stop); await new Promise<void>(r => again.server.listen(0, '127.0.0.1', r))
    expect(again.net.hospitalView('causeway').record.arrivals).toBe(before + 1); expect(fs.readFileSync(s.logFile, 'utf8')).not.toMatch(/Adult|Dadar|Meera/)
  })
  it('refuses anyone without a code, on every route that matters', async () => {
    const s = await up(); expect((await s.post('/api/do/create', NEW)).status).toBe(403); expect((await s.post('/api/pace', { pace: 1 })).status).toBe(403)
    for (const p of ['crew/J-AAAA', 'hospital/causeway', 'control/all']) expect(await s.stream(p, undefined, () => true)).toBe(403); expect((await s.post('/api/do/create', NEW, 'made-up')).status).toBe(403)
  })
  it('one hospital cannot answer, read or report for another', async () => {
    const s = await up({ pace: 0.02 }), crew = await s.enter('crew'), other = await s.enter('tramway'), { code } = (await s.post('/api/do/create', NEW, crew)).body
    expect((await s.post('/api/do/answer', { hospital: 'causeway', code, say: 'no', reason: 'No bed free' }, other)).status).toBe(403); expect((await s.post('/api/do/report', { hospital: 'causeway', beds: 0, doctorOn: true }, other)).status).toBe(403); expect(await s.stream('hospital/causeway', other, () => true)).toBe(403); expect((await s.post('/api/do/create', NEW, other)).status).toBe(403)
  })
  it('one crew cannot touch or watch another crew\'s case, or the control screen', async () => {
    const s = await up({ pace: 0.02 }), a = await s.enter('crew'), b = await s.enter('crew'), { code } = (await s.post('/api/do/create', NEW, a)).body
    expect((await s.post('/api/do/cancel', { code }, b)).status).toBe(403); expect(await s.stream('crew/' + code, b, () => true)).toBe(403); expect((await s.post('/api/do/reset', {}, a)).status).toBe(403); expect(await s.stream('control/all', a, () => true)).toBe(403)
  })
  it('a closed case is deleted even when nothing else is running', async () => { const s = await up({ pace: 300 }), t = await s.enter('crew'), { code } = (await s.post('/api/do/create', NEW, t)).body; await s.post('/api/do/cancel', { code }, t); for (let i = 0; i < 40 && s.app.net.cases.length; i++) await new Promise(r => setTimeout(r, 50)); expect(s.app.net.cases).toHaveLength(0) })
  it('locks out code guessing', async () => { const s = await up(); for (let i = 0; i < 8; i++) expect((await s.post('/api/enter', { code: '00000' + i + 'x' })).status).toBe(403); expect((await s.post('/api/enter', { code: s.app.codes.get('crew') })).status).toBe(429) })
  it('a right code does not wipe out wrong guesses', async () => { const s = await up(); let last = 0; for (let i = 0; i < 12; i++) { last = (await s.post('/api/enter', { code: 'bad' + i })).status; if (i % 3 === 2) await s.post('/api/enter', { code: s.app.codes.get('crew') }) } expect(last).toBe(429) })
  it('a malformed address does not stop the server', async () => { const s = await up(), port = Number(new URL(s.base).port); const code = await new Promise<number>(r => http.get({ host: '127.0.0.1', port, path: '//', headers: { Host: 'localhost' } }, x => { x.resume(); r(x.statusCode!) })); expect(code).toBe(400); expect((await fetch(s.base + '/api/hello')).status).toBe(200) })
  it('another web page cannot act or listen through this computer', async () => { const s = await up({ trustLocal: true }); for (const site of ['cross-site', 'same-site']) { expect((await fetch(s.base + '/api/stream/hospital/causeway', { headers: { 'Sec-Fetch-Site': site } })).status).toBe(403); expect((await s.post('/api/do/reset', {}, undefined, { 'Sec-Fetch-Site': site })).status).toBe(403) } expect(s.app.net.isPresent('causeway')).toBe(false) })
  it('keeps running when the log cannot be written, and starts from a damaged log', async () => {
    const d = dir(), s = await up({ logFile: path.join(d, 'missing', 'log.jsonl') }), t = await s.enter('crew'), { code, } = (await s.post('/api/do/create', NEW, t)).body; expect(code).toMatch(/^J-/); await new Promise(r => setTimeout(r, 200)); expect((await fetch(s.base + '/api/hello')).status).toBe(200)
    const f = path.join(d, 'x.jsonl'); fs.writeFileSync(f, 'null\n{"event":\n7\n{"event":"result","hospital":"nobody","answer":"yes"}\n{"at":"2026-12-23T00:00:00Z","event":"result","hospital":"causeway","answer":"yes","minutes":2,"kept":true}'); const a = createApp({ logFile: f }), b = createApp({ logFile: path.join(d, 'none') }); stop.push(a.stop, b.stop); expect(a.net.hospitalView('causeway').record.arrivals).toBe(b.net.hospitalView('causeway').record.arrivals + 1)
  })
  it('survives junk without falling over', async () => {
    const s = await up(), t = await s.enter('crew'); for (const b of ['', '{', '[]', 'null', '"x"', '1']) expect((await s.post('/api/do/create', b, t)).status).toBe(400)
    expect((await s.post('/api/do/create', { ...NEW, need: '__proto__' }, t)).status).toBe(400); expect((await s.post('/api/do/constructor', {}, t)).status).toBe(404); expect((await s.post('/api/do/note', { code: 'J-0000', note: null }, t)).status).toBe(403)
    expect((await s.post('/api/do/create', JSON.stringify(NEW), t, { 'Content-Type': 'text/plain' })).status).toBe(400); await s.post('/api/do/create', 'x'.repeat(9000), t).catch(() => {}); expect((await s.post('/api/do/create', NEW, t)).status).toBe(200)
  })
  it('does not serve files outside the built site, or answer to a foreign host name', async () => {
    const d = dir(); fs.writeFileSync(path.join(d, 'index.html'), 'hi'); const s = await up({ dist: d }), port = Number(new URL(s.base).port)
    const raw = (p: string, host: string) => new Promise<number>(r => http.get({ host: '127.0.0.1', port, path: p, headers: { Host: host } }, x => { x.resume(); r(x.statusCode!) })); expect(await raw('/', 'localhost')).toBe(200)
    for (const p of ['/../package.json', '/%2e%2e/package.json', '/..%5cpackage.json', '/server/server.ts']) expect(await raw(p, 'localhost')).toBe(404); expect(await raw('/', 'evil.example')).toBe(421)
  })
  it('a relative needs only their link, and a wrong link shows nothing', async () => { const s = await up({ pace: 0.02 }), t = await s.enter('crew'), { code } = (await s.post('/api/do/create', NEW, t)).body; expect((await s.stream('family/' + s.app.net.case(code).family, undefined, () => true)).state).toBe('finding'); expect(await s.stream('family/WRONGLINK1', undefined, () => true)).toEqual({ gone: true }) })
})
