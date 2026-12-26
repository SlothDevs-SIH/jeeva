import { Network, type Command, type ControlView, type CrewView, type FamilyView, type HospitalView, type Name } from '../engine/network.ts'
import { CITY } from '../engine/city.ts'
import { loadRoads } from './roads.ts'
import { newKey, Outbox } from './outbox.ts'
import { lastCase, refreshPhones, saveCase } from './offline.ts'

export type Crew = CrewView & { pace: number }
/** Operational numbers from the server's store (see GET /metrics). Times in seconds; null when nothing was recorded yet. */
export interface Kpis { firstAnswerSec: number | null; firstAnswerN: number; toYesSec: number | null; toYesN: number; asked: number; silentShare: number | null; arrivals: number; broken: number }
/** pins and kpis come only from the server: the in-page demo has no duty doctors and no store. */
export type Control = ControlView & { pace: number; codes: Record<string, string>; addresses: string[]; pins?: Record<string, string>; kpis?: Kpis | null }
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
/** A later destination replaces an earlier one that was never sent; so does a later note or outcome for the same case. */
const GROUP = (n: Name, a: unknown) => `${n === 'confirm' || n === 'head' ? 'destination' : n}:${String((a as { code?: string }).code)}`

export class RemoteLink implements Link {
  live = true; role: Link['role']; hospital: string | null; tunnel = false; private token = keep.get(TOKEN); private cuts = new Set<() => void>(); private dropped = ''
  /** Unsent crew actions, in IndexedDB, each with the Idempotency-Key it will always be sent with (see outbox.ts). */
  private box = new Outbox({ base: './api/', headers: (): Record<string, string> => (this.token ? { Authorization: 'Bearer ' + this.token } : {}), blocked: () => this.tunnel, onDropped: m => { this.dropped = m } })
  constructor(role: Link['role'], id: string | null) {
    this.role = role; this.hospital = id
    // Actions queued by the older sessionStorage version are moved over once, keeping their order.
    const old: { name: Name; arg: unknown }[] = (() => { try { return JSON.parse(keep.get(QUEUE) ?? '[]') } catch { return [] } })(); keep.set(QUEUE, null)
    void (async () => { for (const q of old) await this.box.add('do/' + q.name, q.arg, { group: GROUP(q.name, q.arg) }) })()
    this.box.start()
  }
  get waiting() { return this.box.size }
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
  private async post(path: string, body: unknown, key?: string) {
    if (this.tunnel) throw new Problem('No signal', true)
    let r: Response; try { r = key ? await this.box.send(path, body, key) : await fetch('./api/' + path, { method: 'POST', headers: this.head(), body: JSON.stringify(body), signal: AbortSignal.timeout(6000) }) } catch { throw new Problem('No signal', true) }
    if (r.status >= 502) throw new Problem('No signal', true)
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Problem(j.error ?? 'The server refused this', false, r.status >= 500); return j
  }
  /** An action that can wait gets its key before the first try. If that try times out after the server acted, the queued
      retry carries the same key and the server answers it from its record instead of acting twice. Waiting actions go first. */
  act: Act = async (name, arg) => {
    this.dropped = ''; const wait = CAN_WAIT.includes(name), key = newKey(), queue = async () => { await this.box.add('do/' + name, arg, { key, group: GROUP(name, arg) }); return { queued: true } }
    await this.box.flush()
    if (this.box.size || this.tunnel) { if (wait) return queue(); throw new Problem('No signal', true) }
    try { return await this.post('do/' + name, arg, wait ? key : undefined) } catch (e) { if (e instanceof Problem && e.offline && wait) return queue(); throw e }
  }
  private flush() { return this.box.flush() }
  watch<K extends keyof Views>(kind: K, id: string, got: (v: Got<K>) => void, signal: (s: Signal) => void, denied?: () => void) {
    let done = false, wait = 400, abort = new AbortController(), at = 0; const saved = `jeeva-last-${kind}-${id}`
    // After a reload with no signal the crew still gets the last plan this device saw.
    // sessionStorage dies with the tab, so IndexedDB holds a copy for a phone that closed it.
    let stored = 0; const store = (v: { gone?: boolean }) => { if (v.gone || Date.now() - stored > 3000) { stored = Date.now(); void saveCase(id, v).catch(() => {}) } }
    if (kind === 'crew') { const s = keep.get(saved); const j = s ? JSON.parse(s) : null; if (j && Date.now() - j.at > 2 * 3600e3) keep.set(saved, null); else if (j) { at = j.at; got(j.v); signal({ online: false, at }) } else void lastCase(id).then(c => { if (c && !at && !done) { at = c.at; got(c.v as Got<K>); signal({ online: false, at }) } }, () => {}) }
    const cut = () => abort.abort(); this.cuts.add(cut)
    // A phone leaving a tunnel reconnects at once instead of finishing its back-off.
    let wake = () => {}; const online = () => wake(); globalThis.addEventListener?.('online', online)
    void (async () => {
      while (!done) {
        abort = new AbortController(); let quiet: ReturnType<typeof setTimeout> | undefined; const alive = () => { clearTimeout(quiet); quiet = setTimeout(() => abort.abort(), 12000) }
        try {
          if (this.tunnel) throw 0; alive(); const r = await fetch(`./api/stream/${kind}/${id}`, { headers: this.head(), signal: abort.signal }); if (r.status === 403) { denied?.(); return } if (!r.ok || !r.body) throw 0
          // Reconnect = current state first. The server writes the whole view as the first line of every stream (never a diff),
          // so whatever was missed while away is replaced, not patched. Unsent taps go out before that view is shown.
          await this.flush(); if (kind === 'crew' && Date.now() - phoned > 6e5) phoned = Date.now(), void refreshPhones(fetch, this.token ? { Authorization: 'Bearer ' + this.token } : {}); const rd = r.body.getReader(), dec = new TextDecoder(); let buf = ''; wait = 400
          for (;;) { const x = await rd.read(); if (x.done) break; alive(); buf += dec.decode(x.value, { stream: true }); const lines = buf.split('\n'); buf = lines.pop()!; for (const l of lines) if (l && !done) { at = Date.now(); const v = JSON.parse(l); got(v); if (kind === 'crew') { keep.set(saved, v.gone ? null : JSON.stringify({ at, v })); store(v) } } if (!done) { const d = this.dropped; signal({ online: true, at: (at = Date.now()), dropped: d || undefined }) } }
        } catch { /* reconnect below */ } finally { clearTimeout(quiet) }
        if (done) return; signal({ online: false, at }); await new Promise<void>(r => { const t = setTimeout(r, wait); wake = () => { clearTimeout(t); r() } }); wake = () => {}; wait = Math.min(4000, wait * 1.7)
      }
    })()
    return () => { done = true; abort.abort(); wake(); this.cuts.delete(cut); globalThis.removeEventListener?.('online', online) }
  }
  async enter(code: string) { const j = await this.post('enter', { code }); this.token = j.token; keep.set(TOKEN, j.token); this.role = j.role; this.hospital = j.id; this.remember() }
  async pace(p: number) { await this.post('pace', { pace: p }) }
  setTunnel(on: boolean) { this.tunnel = on; if (on) for (const f of this.cuts) f() }
  leave() { this.token = null; keep.set(TOKEN, null); this.role = null; this.hospital = null; keep.set(LIVE, null) }
}
let once: Promise<Link> | null = null, phoned = 0
export const getLink = () => (once ??= (async (): Promise<Link> => (await RemoteLink.find()) ?? (await LocalLink.make()))().catch(e => { once = null; throw e }))
