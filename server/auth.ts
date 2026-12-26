/* The gateway checks that run before every API request: who are you (JWT), may your role call this
   (RBAC), may you touch this one record (object-level check), are you calling too often (rate limit),
   and is this webhook really from the phone provider (HMAC). node:crypto only, nothing to install.
   Every failure is an AuthError carrying the HTTP status the server should send. */
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

export class AuthError extends Error {
  status: 401 | 403 | 429
  constructor(status: 401 | 403 | 429, message: string) { super(message); this.status = status }
}
function fail(status: 401 | 403 | 429, m: string): never { throw new AuthError(status, m) }

export const ROLES = ['ambulance', 'desk', 'doctor', 'admin'] as const
export type Role = (typeof ROLES)[number]
export interface Claims { sub: string; role: Role; hospital?: string; iat: number; exp: number; nbf?: number }
export type NewClaims = Omit<Claims, 'iat' | 'exp'>

const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64url')
const mac = (data: string, secret: string) => createHmac('sha256', secret).update(data).digest()
const sameBytes = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b)
// A short secret can be brute-forced offline from any one token, so refuse to sign or verify with one.
const checkSecret = (secret: string) => { if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw new Error('The token secret must be at least 32 bytes') }
// One fixed header: the verifier compares against exactly this, so "alg":"none" or RS256 confusion cannot get in.
const HEADER = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
/** Small allowance for clocks on two machines disagreeing. */
const SKEW = 30

/** Signs claims as a compact JWT (HS256). `now` is milliseconds, as Date.now(); times inside the token are seconds, as the JWT standard says. */
export function signToken(claims: NewClaims, secret: string, ttlSec: number, now = Date.now()): string {
  checkSecret(secret)
  if (!(ttlSec > 0)) throw new Error('A token must expire')
  const iat = Math.floor(now / 1000), body = b64(JSON.stringify({ ...claims, iat, exp: iat + Math.floor(ttlSec) }))
  return `${HEADER}.${body}.${b64(mac(`${HEADER}.${body}`, secret))}`
}

/** Returns the claims of a good token, or throws AuthError 401. The token is signed, not hidden: never put secrets in it. */
export function verifyToken(token: string, secret: string, now = Date.now()): Claims {
  checkSecret(secret)
  if (typeof token !== 'string' || token.length > 4096) fail(401, 'Log in again')
  const parts = token.split('.'); if (parts.length !== 3) fail(401, 'Log in again')
  const [h, p, s] = parts
  let header: unknown, payload: unknown
  try { header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')); payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) } catch { fail(401, 'Log in again') }
  // Checked before the signature so a forged "none" token is named for what it is, and the strict match means no other algorithm is ever tried.
  if (!header || typeof header !== 'object' || (header as { alg?: unknown }).alg !== 'HS256') fail(401, 'This login uses a method that is not allowed')
  if (!sameBytes(Buffer.from(s, 'base64url'), mac(`${h}.${p}`, secret))) fail(401, 'Log in again')
  const c = payload as Partial<Claims>, t = now / 1000
  if (!c || typeof c !== 'object' || typeof c.sub !== 'string' || !c.sub || !ROLES.includes(c.role as Role)) fail(401, 'Log in again')
  if (c.hospital !== undefined && typeof c.hospital !== 'string') fail(401, 'Log in again')
  if (typeof c.exp !== 'number' || typeof c.iat !== 'number') fail(401, 'Log in again')
  if (c.exp! <= t - SKEW) fail(401, 'Your login has expired. Log in again')
  if (c.iat! > t + SKEW || (typeof c.nbf === 'number' && c.nbf > t + SKEW)) fail(401, 'This login is not valid yet')
  if ((c.role === 'desk' || c.role === 'doctor') && !c.hospital) fail(401, 'Log in again')
  return c as Claims
}

/** Pulls the token out of an `Authorization: Bearer <token>` header, or throws 401. */
export function bearer(header: string | string[] | undefined): string {
  const m = typeof header === 'string' ? /^Bearer ([\w-]+\.[\w-]+\.[\w-]*)$/.exec(header) : null
  return m ? m[1] : fail(401, 'Log in first')
}

/* Duty doctor PINs. scrypt is slow on purpose, so a stolen list of hashes cannot be tried quickly; the random
   salt means two doctors with the same PIN get different hashes. The plain PIN is never stored. */
const SCRYPT = { N: 16384, r: 8, p: 1 }
/** Returns `scrypt$N$r$p$salt$hash` (base64url parts), safe to store. */
export function hashPin(pin: string): string {
  if (typeof pin !== 'string' || !pin) throw new Error('A PIN is needed')
  const salt = randomBytes(16), h = scryptSync(pin, salt, 32, SCRYPT)
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, b64(salt), b64(h)].join('$')
}
/** True only if `pin` matches the stored hash. A malformed hash is a no, never an error. */
export function verifyPin(pin: string, stored: string): boolean {
  if (typeof pin !== 'string' || typeof stored !== 'string') return false
  const [kind, n, r, p, salt, h] = stored.split('$')
  if (kind !== 'scrypt' || !salt || !h) return false
  const N = Number(n), R = Number(r), Pp = Number(p)
  // Bounds stop a planted hash from asking scrypt for gigabytes of memory.
  if (!(N >= 1024 && N <= 2 ** 17 && (N & (N - 1)) === 0 && R >= 1 && R <= 16 && Pp >= 1 && Pp <= 4)) return false
  const want = Buffer.from(h, 'base64url')
  if (want.length < 16 || want.length > 64) return false
  return sameBytes(scryptSync(pin, Buffer.from(salt, 'base64url'), want.length, { N, r: R, p: Pp }), want)
}

/* RBAC. Each endpoint lists who may call it; anything not listed is refused (deny by default).
   `owner` says which object-level check applies once the record is loaded. */
export interface Route { roles: readonly Role[]; owner?: 'request' | 'ask'; auth: 'jwt' | 'webhook' }
export const ROUTES = {
  'POST /api/requests': { roles: ['ambulance', 'admin'], auth: 'jwt' },
  'GET /api/requests/:id/stream': { roles: ['ambulance', 'admin'], owner: 'request', auth: 'jwt' },
  'POST /api/requests/:id/confirm': { roles: ['ambulance', 'admin'], owner: 'request', auth: 'jwt' },
  'POST /api/requests/:id/outcome': { roles: ['ambulance', 'admin'], owner: 'request', auth: 'jwt' },
  // No admin here on purpose: a "yes" must come from the hospital itself, the defence against a fake yes.
  'POST /api/asks/:id/answer': { roles: ['desk'], owner: 'ask', auth: 'jwt' },
  'POST /api/asks/:id/accept': { roles: ['doctor'], owner: 'ask', auth: 'jwt' },
  // The provider has no login: it proves itself with an HMAC signature, see verifyWebhook.
  'POST /webhooks/telephony': { roles: [], auth: 'webhook' },
} as const satisfies Record<string, Route>
export type EndpointKey = keyof typeof ROUTES

/** Maps a real method and path to its table key and the `:id` in it, or null for anything not in the table. */
export function routeKey(method: string, pathname: string): { key: EndpointKey; id?: string } | null {
  for (const key of Object.keys(ROUTES) as EndpointKey[]) {
    const [m, pattern] = key.split(' ')
    if (m !== method) continue
    const re = new RegExp('^' + pattern.replace(':id', '([A-Za-z0-9_-]{1,40})') + '$'), hit = re.exec(pathname)
    if (hit) return hit[1] ? { key, id: hit[1] } : { key }
  }
  return null
}

/** What the object-level check needs to know about the record: the hospital an ask belongs to, or the user who made a request. */
export interface Resource { hospital?: string; owner?: string }

/** Throws AuthError 403 unless `claims` may call `key` on `resource`. Load the record first and pass it: an object route without one is refused. */
export function authorize(claims: Claims, key: EndpointKey, resource?: Resource): void {
  const r: Route | undefined = ROUTES[key]
  if (!r) fail(403, 'Not allowed')
  if (r.auth !== 'jwt') fail(403, 'This address is only for the phone provider')
  if (!r.roles.includes(claims.role)) fail(403, 'Your role cannot do this')
  // Checking the role alone is not enough: Riverbank's desk is a desk, but may answer only Riverbank's ask.
  if (r.owner === 'ask' && (!resource?.hospital || !claims.hospital || resource.hospital !== claims.hospital)) fail(403, 'This ask is for another hospital')
  if (r.owner === 'request' && claims.role !== 'admin' && (!resource?.owner || resource.owner !== claims.sub)) fail(403, 'This request belongs to another ambulance')
}

/** Fixed-window counter per user per minute, the in-memory twin of Redis INCR + EXPIRE. `hit` throws 429 past the limit. */
export class RateLimiter {
  limit: number; windowMs: number; private seen = new Map<string, { n: number; until: number }>()
  constructor(limit = 30, windowMs = 60_000) { this.limit = limit; this.windowMs = windowMs }
  hit(who: string, now = Date.now()): number {
    let w = this.seen.get(who)
    if (!w || w.until <= now) { w = { n: 0, until: now + this.windowMs }; this.seen.set(who, w) }
    // Old windows are swept now and then so a flood of names cannot grow the map without end.
    if (this.seen.size > 10_000) for (const [k, v] of this.seen) if (v.until <= now) this.seen.delete(k)
    if (++w.n > this.limit) fail(429, 'Too many requests. Wait a minute')
    return w.n
  }
}

/* Provider webhooks: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">`. The time is inside the
   signature, so an old captured request cannot be replayed with a fresh time; within the tolerance, repeats
   are caught by the call service, which ignores a callId+digit+status it has already seen. */
export function signWebhook(body: string, secret: string, ts: number): string {
  return `t=${Math.floor(ts)},v1=${createHmac('sha256', secret).update(`${Math.floor(ts)}.${body}`).digest('hex')}`
}
/** Returns true or throws AuthError 401. `now` is milliseconds; `body` must be the raw bytes as received, before JSON parsing. */
export function verifyWebhook(body: string, sigHeader: string | undefined, secret: string, now = Date.now(), toleranceSec = 300): true {
  if (!secret) throw new Error('A webhook secret is needed')
  const m = typeof sigHeader === 'string' ? /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(sigHeader) : null
  if (!m) fail(401, 'Missing or malformed signature')
  const ts = Number(m![1])
  if (Math.abs(now / 1000 - ts) > toleranceSec) fail(401, 'Signature is too old or from the future')
  const want = createHmac('sha256', secret).update(`${ts}.${body}`).digest()
  if (!sameBytes(Buffer.from(m![2], 'hex'), want)) fail(401, 'Bad signature')
  return true
}
