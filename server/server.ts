/* Jeeva live server. Node 22.18+ only, nothing to install.
   npm start            this computer only
   npm start -- --lan   phones on the same Wi-Fi can join with a code */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { CITY } from '../src/engine/city.ts'
import { Roads } from '../src/engine/roads.ts'
import { Network, Refused, type Name } from '../src/engine/network.ts'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png' }
const CREW: Name[] = ['create', 'confirm', 'head', 'note', 'outcome', 'cancel'], DESK: Name[] = ['seen', 'answer', 'ready', 'report'], CONTROL: Name[] = ['conditions', 'staleReports', 'reset']
type Session = { role: 'control' } | { role: 'crew'; cases: Set<string> } | { role: 'hospital'; id: string }
interface Stream { res: http.ServerResponse; view: () => unknown; last: string; hospital?: string; ip: string; beat: number }
export interface Options { logFile: string; dist?: string; tickMs?: number; pace?: number; trustLocal?: boolean }

export function createApp(o: Options) {
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', CITY.roadFile), 'utf8'))
  // A full disk must not stop a live case, so a failed write is reported and the server carries on.
  let logBroken = false
  const write = (l: object) => { try { fs.appendFileSync(o.logFile, JSON.stringify({ at: new Date().toISOString(), ...l }) + '\n'); logBroken = false } catch (e) { if (!logBroken) console.error('The log cannot be written, so new records will be lost on restart:', (e as Error).message); logBroken = true } }
  const net = new Network(CITY, new Roads(raw, CITY.floods), { random: () => randomInt(0, 2 ** 31) / 2 ** 31, onLog: write })
  // The log is the only memory. Records survive a restart; cases, ages and places are never written, so they do not.
  if (fs.existsSync(o.logFile)) {
    const lines = fs.readFileSync(o.logFile, 'utf8').split('\n').flatMap(l => { try { const j = l.trim() ? JSON.parse(l) : null; return j && typeof j === 'object' ? [j] : [] } catch { return [] } })
    for (const l of lines.slice(lines.findLastIndex(l => l.event === 'reset') + 1)) if (l.event === 'result' && ['yes', 'no', 'silent'].includes(l.answer)) net.learn(l.hospital, { daysAgo: Math.max(0, (Date.now() - Date.parse(l.at)) / 864e5) || 0, answer: l.answer, minutes: l.minutes ?? null, kept: l.kept ?? null })
  }
  const digits = () => String(randomInt(0, 1e6)).padStart(6, '0'), codes = new Map<string, string>()
  const unique = () => { let c = digits(); while ([...codes.values()].includes(c)) c = digits(); return c }
  codes.set('crew', unique()); for (const h of net.hospitals) codes.set(h.id, unique())
  const sessions = new Map<string, Session & { ip: string }>(), fails = new Map<string, { n: number; until: number }>(), streams = new Set<Stream>()
  let pace = o.pace ?? 0.5 // simulated minutes per real second

  const files = new Map<string, { body: Buffer; gz: Buffer | null; type: string; fixed: boolean }>()
  const load = (dir: string, base = '') => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name), u = base + '/' + e.name; if (e.isDirectory()) load(p, u); else { const body = fs.readFileSync(p), ext = path.extname(p); files.set(u, { body, gz: /\.(js|css|html|json|svg)$/.test(ext) ? zlib.gzipSync(body) : null, type: TYPES[ext] ?? 'application/octet-stream', fixed: base.startsWith('/assets') }) } } }
  if (o.dist && fs.existsSync(o.dist)) load(o.dist)

  const local = (ip: string) => (o.trustLocal ?? true) && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)
  const goodHost = (h = '') => { const n = h.replace(/:\d+$/, '').replace(/^\[|\]$/g, ''); return n === 'localhost' || n === '::1' || /^(\d{1,3}\.){3}\d{1,3}$/.test(n) }
  const who = (req: http.IncomingMessage): Session | null => { const t = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1]; if (t) return sessions.get(t) ?? null; return local(req.socket.remoteAddress ?? '') ? { role: 'control' } : null }
  const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

  function allowed(s: Session, name: Name, a: Record<string, unknown>) {
    if (s.role === 'control') return true
    if (s.role === 'crew') return CREW.includes(name) && (name === 'create' || s.cases.has(String(a.code)))
    return DESK.includes(name) && a.hospital === s.id
  }
  function viewFor(s: Session | null, kind: string, id: string): (() => unknown) | null {
    if (kind === 'family') return () => net.familyView(id) ?? { gone: true }
    if (!s) return null
    if (kind === 'crew' && (s.role === 'control' || (s.role === 'crew' && s.cases.has(id)))) return () => (net.cases.some(c => c.code === id) ? { ...net.crewView(id), pace } : { gone: true })
    if (kind === 'hospital' && net.hospitals.some(h => h.id === id) && (s.role === 'control' || (s.role === 'hospital' && s.id === id))) return () => net.hospitalView(id)
    if (kind === 'control' && s.role === 'control') return () => ({ ...net.controlView(), pace, codes: Object.fromEntries(codes), addresses: addresses() })
    return null
  }
  const push = () => { for (const s of streams) { const j = JSON.stringify(s.view()); if (j !== s.last) { s.last = j; s.beat = Date.now(); s.res.write(j + '\n') } else if (Date.now() - s.beat > 8000) { s.beat = Date.now(); s.res.write('\n') } } }
  const present = () => net.setPresent([...streams].flatMap(s => (s.hospital ? [s.hospital] : [])))
  let lastTick = Date.now()
  const timer = setInterval(() => { const now = Date.now(), dt = Math.min(2, (now - lastTick) / 1000); lastTick = now; try { if (net.cases.length) net.tick(dt * pace); push() } catch (e) { console.error(e) } }, o.tickMs ?? 400)

  const server = http.createServer((req, res) => {
    const ip = req.socket.remoteAddress ?? '?', send = (c: number, b: unknown) => { res.writeHead(c, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(b)) }
    let u: URL; try { u = new URL(req.url ?? '/', 'http://x') } catch { return send(400, { error: 'Bad address' }) }
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    if (!goodHost(req.headers.host)) return send(421, { error: 'Open this page by its address' })
    // Another web page open on this computer must not be able to act here, or to pose as a hospital that is listening.
    if (u.pathname.startsWith('/api/') && !['same-origin', 'none', undefined].includes(req.headers['sec-fetch-site'] as string | undefined)) return send(403, { error: 'Open Jeeva directly' })
    if (req.method === 'GET' && u.pathname === '/api/hello') { const s = who(req); return send(200, { live: true, role: s?.role ?? null, id: s?.role === 'hospital' ? s.id : null }) }
    const st = /^\/api\/stream\/(crew|hospital|family|control)\/([\w-]{1,20})$/.exec(u.pathname)
    if (req.method === 'GET' && st) {
      const s = who(req), view = viewFor(s, st[1], st[2]); if (!view) return send(403, { error: 'Enter the code for this screen' })
      if ([...streams].filter(x => x.ip === ip).length >= 30) return send(429, { error: 'Too many open screens' })
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' })
      const x: Stream = { res, view, last: '', ip, beat: Date.now(), hospital: st[1] === 'hospital' ? st[2] : undefined }; streams.add(x); present(); push()
      res.on('error', () => {}); return void res.on('close', () => { streams.delete(x); present() })
    }
    if (req.method === 'POST' && (u.pathname === '/api/enter' || u.pathname === '/api/pace' || u.pathname.startsWith('/api/do/'))) {
      let body = '', big = false
      req.on('data', d => { if (big) return; body += d; if (body.length > 4000) { big = true; send(413, { error: 'Too much data' }); req.destroy() } })
      return void req.on('end', () => {
        if (big) return
        try {
          if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new Refused('Send JSON')
          let a: Record<string, unknown>; try { a = JSON.parse(body) } catch { throw new Refused('Send JSON') }
          if (!a || typeof a !== 'object' || Array.isArray(a)) throw new Refused('Send JSON')
          if (u.pathname === '/api/enter') {
            const f = fails.get(ip); if (f && f.until > Date.now() && f.n >= 8) return send(429, { error: 'Too many wrong codes. Wait five minutes' })
            const hit = [...codes].find(([, c]) => same(c, String(a.code ?? '')))
            if (!hit) { fails.set(ip, { n: (f && f.until > Date.now() ? f.n : 0) + 1, until: Date.now() + 3e5 }); return send(403, { error: 'That code is not right. Check the control screen' }) }
            // Wrong guesses are not forgiven by a right one, and one device can only push out its own old sessions.
            const mine = [...sessions].filter(([, s]) => s.ip === ip); if (mine.length >= 20) sessions.delete(mine[0][0]); else if (sessions.size >= 2000) return send(503, { error: 'Too many devices have joined' })
            const token = randomBytes(24).toString('base64url'); sessions.set(token, hit[0] === 'crew' ? { role: 'crew', cases: new Set(), ip } : { role: 'hospital', id: hit[0], ip })
            return send(200, { token, role: hit[0] === 'crew' ? 'crew' : 'hospital', id: hit[0] === 'crew' ? null : hit[0] })
          }
          const s = who(req); if (!s) return send(403, { error: 'Enter the code for this screen' })
          if (u.pathname === '/api/pace') { if (s.role !== 'control') return send(403, { error: 'Only the control screen can do this' }); const p = Number(a.pace); if (!(p >= 1 / 60 && p <= 3)) throw new Refused('Pace is out of range'); pace = p; push(); return send(200, { ok: true }) }
          const name = u.pathname.slice(8) as Name
          if (![...CREW, ...DESK, ...CONTROL].includes(name)) return send(404, { error: 'Unknown action' })
          if (!allowed(s, name, a)) return send(403, { error: 'This screen cannot do that' })
          const out = net.run(name, a as never) as { code?: string } | undefined
          if (name === 'create' && s.role === 'crew' && out?.code) s.cases.add(out.code)
          if (name === 'reset') write({ event: 'reset' })
          push(); send(200, out ?? { ok: true })
        } catch (e) { if (e instanceof Refused) send(400, { error: e.message }); else { console.error(e); send(500, { error: 'Something went wrong on the server' }) } }
      })
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const f = files.get(u.pathname === '/' ? '/index.html' : u.pathname)
      if (f) { const gz = f.gz && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? '')); res.writeHead(200, { 'Content-Type': f.type, 'Cache-Control': f.fixed ? 'public, max-age=31536000, immutable' : 'no-cache', ...(gz ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}) }); return void res.end(req.method === 'HEAD' ? undefined : gz ? f.gz : f.body) }
    }
    send(404, { error: 'Not found' })
  })
  function addresses() { const a = server.address(); if (!a || typeof a === 'string' || a.address === '127.0.0.1') return []; return Object.values(os.networkInterfaces()).flat().filter(n => n && n.family === 'IPv4' && !n.internal).map(n => `http://${n!.address}:${a.port}`) }
  server.on('close', () => clearInterval(timer))
  return { server, net, codes, stop: () => new Promise<void>(r => { for (const s of streams) s.res.destroy(); server.close(() => r()); server.closeAllConnections() }) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const lan = process.argv.includes('--lan'), port = Number(process.env.PORT ?? 4600), dist = path.join(ROOT, 'dist')
  if (!fs.existsSync(dist)) console.log('No built site yet. Run "npm run build" first; the live API still works.')
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true })
  const { server, codes } = createApp({ logFile: path.join(ROOT, 'data', 'jeeva-log.jsonl'), dist })
  server.on('error', (e: NodeJS.ErrnoException) => { console.error(e.code === 'EADDRINUSE' ? `Port ${port} is busy. Jeeva may already be running, or set PORT to another number.` : e.message); process.exit(1) })
  server.listen(port, lan ? '0.0.0.0' : '127.0.0.1', () => {
    console.log(`Jeeva is running at http://localhost:${port}`)
    if (lan) { for (const n of Object.values(os.networkInterfaces()).flat()) if (n?.family === 'IPv4' && !n.internal) console.log(`On a phone:  http://${n.address}:${port}`); console.log(`Crew code: ${codes.get('crew')}. Hospital codes are on the control screen of this computer.`) }
  })
}
