/* The crew's outbox. A choice tapped with no signal (confirm, head, note, outcome) is saved on the phone and
   sent later, in the order it was tapped, with the SAME Idempotency-Key each time, so a reply that was lost in a
   tunnel cannot make the server count an outcome twice. It lives in IndexedDB so it survives a reload or a closed
   tab; where IndexedDB is missing (tests, some private modes) it falls back to memory and still works for the trip. */

export interface Item { key: string; seq: number; path: string; body: unknown; group: string; at: number }
/** Where items are kept. Order is by seq, never by key. */
export interface Backend { all(): Promise<Item[]>; put(i: Item): Promise<void>; del(key: string): Promise<void> }

export function memoryBackend(): Backend {
  const m = new Map<string, Item>()
  return { all: async () => [...m.values()].map(i => structuredClone(i)), put: async i => { m.set(i.key, structuredClone(i)) }, del: async k => { m.delete(k) } }
}

/** One small database for everything the crew phone keeps offline: the outbox, the last case, the phone list. */
const DB = 'jeeva', STORES = ['outbox', 'kv'] as const
let opening: Promise<IDBDatabase> | null = null
export function openDb(): Promise<IDBDatabase> {
  return (opening ??= new Promise<IDBDatabase>((ok, no) => {
    const r = indexedDB.open(DB, 1)
    r.onupgradeneeded = () => { for (const s of STORES) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s, s === 'outbox' ? { keyPath: 'key' } : undefined) }
    r.onsuccess = () => { r.result.onversionchange = () => { r.result.close(); opening = null }; ok(r.result) }
    r.onerror = () => no(r.error); r.onblocked = () => no(new Error('IndexedDB is blocked by another tab'))
  }).catch(e => { opening = null; throw e }))
}
export const req = <T>(r: IDBRequest<T>) => new Promise<T>((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error) })
export const hasIdb = () => { try { return typeof indexedDB !== 'undefined' && !!indexedDB } catch { return false } }

export function idbBackend(): Backend {
  const tx = async (mode: IDBTransactionMode) => (await openDb()).transaction('outbox', mode).objectStore('outbox')
  return {
    all: async () => (await req((await tx('readonly')).getAll())) as Item[],
    put: async i => { await req((await tx('readwrite')).put(i)) },
    del: async k => { await req((await tx('readwrite')).delete(k)) },
  }
}

/** IndexedDB when the browser has it and it opens; memory otherwise. A failing disk must not lose the tap. */
export function bestBackend(): Backend {
  if (!hasIdb()) return memoryBackend()
  const idb = idbBackend(), mem = memoryBackend(); let broken = false
  const use = async <T>(f: (b: Backend) => Promise<T>) => { if (!broken) try { return await f(idb) } catch { broken = true } return f(mem) }
  return { all: () => use(b => b.all()), put: i => use(b => b.put(i)), del: k => use(b => b.del(k)) }
}

export const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`)

export interface OutboxOptions {
  backend?: Backend
  fetch?: typeof fetch
  /** Prefix for paths, e.g. './api/'. */
  base?: string
  headers?: () => Record<string, string>
  /** True while sending is pointless (the tunnel test). Nothing is tried, nothing is dropped. */
  blocked?: () => boolean
  /** Background retry period. The `online` event also triggers a send. */
  everyMs?: number
  timeoutMs?: number
  onChange?: (waiting: number) => void
  /** A queued action the server refused for good (4xx), with its message. */
  onDropped?: (message: string, item: Item) => void
}
export type Result = 'sent' | 'dropped' | 'kept'

export class Outbox {
  private items: Item[] = []; private seq = 0; private running: Promise<void> | null = null; private timer: ReturnType<typeof setInterval> | null = null; private o: OutboxOptions; private b: Backend
  /** Resolves once saved items from an earlier visit are loaded. */
  readonly ready: Promise<void>
  constructor(o: OutboxOptions = {}) {
    this.o = o; this.b = o.backend ?? bestBackend()
    this.ready = this.b.all().then(a => { this.items = a.sort((x, y) => x.seq - y.seq); this.seq = Math.max(0, ...a.map(i => i.seq)); this.changed() }, () => {})
  }
  get size() { return this.items.length }
  list(): readonly Item[] { return this.items }
  private changed() { this.o.onChange?.(this.items.length) }

  /** Saves an action to send later. A later one in the same group (one case's destination, say) replaces an unsent earlier one,
      because only the latest choice matters and sending both would swing the hospitals back and forth. Re-adding a key is a no-op. */
  async add(path: string, body: unknown, o: { key?: string; group?: string } = {}): Promise<Item> {
    await this.ready
    const key = o.key ?? newKey(), same = this.items.find(i => i.key === key); if (same) return same
    const group = o.group ?? `${path}#${key}`, old = this.items.filter(i => i.group === group)
    const item: Item = { key, seq: ++this.seq, path, body, group, at: Date.now() }
    this.items = [...this.items.filter(i => i.group !== group), item]
    for (const x of old) await this.b.del(x.key).catch(() => {})
    await this.b.put(item).catch(() => {}); this.changed(); return item
  }

  /** Sends one request with its key. Exported so a first, direct attempt uses exactly the same rules and header. */
  async send(path: string, body: unknown, key: string): Promise<Response> {
    const f = this.o.fetch ?? fetch
    return f((this.o.base ?? '') + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...this.o.headers?.(), 'Idempotency-Key': key }, body: JSON.stringify(body), signal: AbortSignal.timeout(this.o.timeoutMs ?? 6000) })
  }

  /** 2xx: done. 4xx: the server has decided and will decide the same again, so drop it and say why.
      Network error, 5xx, 408 and 429: keep it, and stop so later items do not overtake it. */
  private async one(i: Item): Promise<Result> {
    let r: Response; try { r = await this.send(i.path, i.body, i.key) } catch { return 'kept' }
    if (r.status >= 500 || r.status === 408 || r.status === 429) return 'kept'
    if (r.status >= 400) { const j = await r.json().catch(() => ({})) as { error?: string }; this.o.onDropped?.(j.error ?? `Refused (${r.status})`, i); return 'dropped' }
    return 'sent'
  }

  /** Sends everything waiting, oldest first. Calls while a send is running share it. */
  flush(): Promise<void> {
    return (this.running ??= (async () => {
      try {
        await this.ready
        while (this.items.length && !this.o.blocked?.()) {
          const i = this.items[0]; if (await this.one(i) === 'kept') return
          this.items = this.items.filter(x => x.key !== i.key); await this.b.del(i.key).catch(() => {}); this.changed()
        }
      } finally { this.running = null }
    })())
  }

  /** Sends on the `online` event and every few seconds, because `online` is not fired reliably by every phone. */
  start() {
    if (this.timer) return
    const go = () => { if (this.items.length) void this.flush() }
    this.timer = setInterval(go, this.o.everyMs ?? 15000); globalThis.addEventListener?.('online', go); this.stopper = () => globalThis.removeEventListener?.('online', go)
    go()
  }
  private stopper = () => {}
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; this.stopper() }
}
