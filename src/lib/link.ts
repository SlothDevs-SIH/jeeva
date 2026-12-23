import { Network, type Command, type ControlView, type CrewView, type FamilyView, type HospitalView, type Name } from '../engine/network.ts'
import { CITY } from '../engine/city.ts'
import { loadRoads } from './roads.ts'

export type Crew = CrewView & { pace: number }
export type Control = ControlView & { pace: number; codes: Record<string, string>; addresses: string[] }
export interface Views { crew: Crew; hospital: HospitalView; family: FamilyView; control: Control }
export interface Signal { online: boolean; at: number; dropped?: string }
export type Got<K extends keyof Views> = Views[K] | { gone: true }
export type Act = <N extends Name>(name: N, arg: Command[N]) => Promise<{ code?: string; queued?: boolean }>
export class Problem extends Error { offline: boolean; retry: boolean; constructor(m: string, offline = false, retry = offline) { super(m); this.offline = offline; this.retry = retry } }

/** What a screen needs, whether the network lives on a server or inside this page. */
export interface Link {
  live: boolean; role: 'control' | 'crew' | 'hospital' | null; hospital: string | null; tunnel: boolean; waiting: number
  watch<K extends keyof Views>(kind: K, id: string, got: (v: Got<K>) => void, signal: (s: Signal) => void, denied?: () => void): () => void
  act: Act; enter(code: string): Promise<void>; pace(p: number): Promise<void>; setTunnel(on: boolean): void; leave(): void
}

/** The whole network inside one page. Used by the demo on the landing page and when no server is running. */
export class LocalLink implements Link {
  live = false; role = 'control' as const; hospital = null; tunnel = false; waiting = 0
  readonly net: Network; private subs = new Set<() => void>(); private present: string[] = []; private speed = 0.5; private timer: ReturnType<typeof setInterval>; private last = performance.now()
  constructor(net: Network, speed = 0.5) { this.net = net; this.speed = speed; this.timer = setInterval(() => this.step(), 200) }
  static async make() { const { roads, reach } = await loadRoads(); return new LocalLink(new Network(CITY, roads, { reach })) }
  private step() { const n = performance.now(), dt = Math.min(1.5, (n - this.last) / 1000); this.last = n; if (this.net.cases.length) { this.net.tick(dt * this.speed); this.push() } }
  private push() { for (const f of this.subs) f() }
  watch<K extends keyof Views>(kind: K, id: string, got: (v: Got<K>) => void, signal: (s: Signal) => void) {
    const read = (): unknown => kind === 'crew' ? (this.net.cases.some(c => c.code === id) ? { ...this.net.crewView(id), pace: this.speed } : { gone: true }) : kind === 'hospital' ? this.net.hospitalView(id) : kind === 'family' ? this.net.familyView(id) ?? { gone: true } : { ...this.net.controlView(), pace: this.speed, codes: {}, addresses: [] }
    const f = () => { if (this.tunnel && kind === 'crew') return; got(read() as Got<K>); signal({ online: true, at: Date.now() }) }
    if (kind === 'hospital') { this.present.push(id); this.net.setPresent(this.present) }
    this.subs.add(f); f(); return () => { this.subs.delete(f); if (kind === 'hospital') { this.present.splice(this.present.indexOf(id), 1); this.net.setPresent(this.present) } }
  }
  act: Act = async (name, arg) => { try { const r = this.net.run(name, arg) as { code?: string } | undefined; this.push(); return r ?? {} } catch (e) { throw new Problem((e as Error).message) } }
  async enter() {} async pace(p: number) { this.speed = p; this.push() } setTunnel(on: boolean) { this.tunnel = on; this.push() } leave() {}
  stop() { clearInterval(this.timer); this.subs.clear() }
}

const TOKEN = 'jeeva-token', LIVE = 'jeeva-live', QUEUE = 'jeeva-unsent'
const keep = { get: (k: string) => { try { return sessionStorage.getItem(k) } catch { return null } }, set: (k: string, v: string | null) => { try { v === null ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, v) } catch { /* private mode: works without */ } } }
/** These may wait for signal: they record what the crew has already done. A new request may not, because nobody would be asked. */
const CAN_WAIT: Name[] = ['confirm', 'head', 'note', 'outcome']
/** A later destination replaces an earlier one that was never sent. */
const GROUP = (n: Name) => (n === 'confirm' || n === 'head' ? 'destination' : n)

export class RemoteLink implements Link {
  live = true; role: Link['role']; hospital: string | null; tunnel = false; private token = keep.get(TOKEN); private cuts = new Set<() => void>(); private queue: { name: Name; arg: unknown }[] = JSON.parse(keep.get(QUEUE) ?? '[]'); private busy = false; private dropped = ''
  constructor(role: Link['role'], id: string | null) { this.role = role; this.hospital = id }
  get waiting() { return this.queue.length }
  static async find(): Promise<RemoteLink | null> {
    // A tab that was talking to a server stays in live mode when the server cannot be reached, so a reload in a tunnel keeps the trip.
    const before = () => { const s = keep.get(LIVE); if (!s) return null; const j = JSON.parse(s); return new RemoteLink(j.role, j.id) }
    const t = keep.get(TOKEN); let r: Response
    try { r = await fetch('./api/hello', { headers: t ? { Authorization: 'Bearer ' + t } : {}, signal: AbortSignal.timeout(2500) }) } catch { return before() }
    if (r.status >= 500) return before()
    try { const j = await r.json(); if (!r.ok || !j.live) return null; if (!j.role && t) keep.set(TOKEN, null); const l = new RemoteLink(j.role, j.id); l.remember(); return l } catch { return null }
  }
  private remember() { keep.set(LIVE, JSON.stringify({ role: this.role, id: this.hospital })) }
  private head() { return { 'Content-Type': 'application/json', ...(this.token ? { Authorization: 'Bearer ' + this.token } : {}) } }
  private async post(path: string, body: unknown) {
    if (this.tunnel) throw new Problem('No signal', true)
    let r: Response; try { r = await fetch('./api/' + path, { method: 'POST', headers: this.head(), body: JSON.stringify(body), signal: AbortSignal.timeout(6000) }) } catch { throw new Problem('No signal', true) }
    if (r.status >= 502) throw new Problem('No signal', true)
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Problem(j.error ?? 'The server refused this', false, r.status >= 500); return j
  }
  act: Act = async (name, arg) => { this.dropped = ''; try { if (this.queue.length) await this.flush(); if (this.queue.length) throw new Problem('No signal', true); return await this.post('do/' + name, arg) } catch (e) { if (e instanceof Problem && e.offline && CAN_WAIT.includes(name)) { this.queue = this.queue.filter(q => GROUP(q.name) !== GROUP(name) || JSON.stringify((q.arg as { code?: string }).code) !== JSON.stringify((arg as { code?: string }).code)); this.queue.push({ name, arg }); keep.set(QUEUE, JSON.stringify(this.queue)); return { queued: true } } throw e } }
  private async flush() {
    if (this.busy) return; this.busy = true
    try { while (this.queue.length) { try { await this.post('do/' + this.queue[0].name, this.queue[0].arg) } catch (e) { if ((e as Problem).retry) return; this.dropped = (e as Error).message } this.queue.shift(); keep.set(QUEUE, this.queue.length ? JSON.stringify(this.queue) : null) } } finally { this.busy = false }
  }
  watch<K extends keyof Views>(kind: K, id: string, got: (v: Got<K>) => void, signal: (s: Signal) => void, denied?: () => void) {
    let done = false, wait = 400, abort = new AbortController(), at = 0; const saved = `jeeva-last-${kind}-${id}`
    // After a reload with no signal the crew still gets the last plan this device saw.
    if (kind === 'crew') { const s = keep.get(saved); const j = s ? JSON.parse(s) : null; if (j && Date.now() - j.at > 2 * 3600e3) keep.set(saved, null); else if (j) { at = j.at; got(j.v); signal({ online: false, at }) } }
    const cut = () => abort.abort(); this.cuts.add(cut)
    void (async () => {
      while (!done) {
        abort = new AbortController(); let quiet: ReturnType<typeof setTimeout> | undefined; const alive = () => { clearTimeout(quiet); quiet = setTimeout(() => abort.abort(), 12000) }
        try {
          if (this.tunnel) throw 0; alive(); const r = await fetch(`./api/stream/${kind}/${id}`, { headers: this.head(), signal: abort.signal }); if (r.status === 403) { denied?.(); return } if (!r.ok || !r.body) throw 0
          await this.flush(); const rd = r.body.getReader(), dec = new TextDecoder(); let buf = ''; wait = 400
          for (;;) { const x = await rd.read(); if (x.done) break; alive(); buf += dec.decode(x.value, { stream: true }); const lines = buf.split('\n'); buf = lines.pop()!; for (const l of lines) if (l && !done) { at = Date.now(); const v = JSON.parse(l); got(v); if (kind === 'crew') keep.set(saved, v.gone ? null : JSON.stringify({ at, v })) } if (!done) { const d = this.dropped; signal({ online: true, at: (at = Date.now()), dropped: d || undefined }) } }
        } catch { /* reconnect below */ } finally { clearTimeout(quiet) }
        if (done) return; signal({ online: false, at }); await new Promise(r => setTimeout(r, wait)); wait = Math.min(4000, wait * 1.7)
      }
    })()
    return () => { done = true; abort.abort(); this.cuts.delete(cut) }
  }
  async enter(code: string) { const j = await this.post('enter', { code }); this.token = j.token; keep.set(TOKEN, j.token); this.role = j.role; this.hospital = j.id; this.remember() }
  async pace(p: number) { await this.post('pace', { pace: p }) }
  setTunnel(on: boolean) { this.tunnel = on; if (on) for (const f of this.cuts) f() }
  leave() { this.token = null; keep.set(TOKEN, null); this.role = null; this.hospital = null; keep.set(LIVE, null) }
}
let once: Promise<Link> | null = null
export const getLink = () => (once ??= (async (): Promise<Link> => (await RemoteLink.find()) ?? (await LocalLink.make()))().catch(e => { once = null; throw e }))
