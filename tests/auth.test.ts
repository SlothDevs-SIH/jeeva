import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { AuthError, RateLimiter, authorize, bearer, hashPin, routeKey, signToken, signWebhook, verifyPin, verifyToken, verifyWebhook, type Claims, type EndpointKey, type Role } from '../server/auth.ts'
import { SCHEMAS, ValidationError, idempotencyKey, pathId, validate } from '../server/validate.ts'

const SECRET = 'a-test-secret-that-is-long-enough-1234', T0 = 1_800_000_000_000
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
const status = (f: () => unknown) => { try { f() } catch (e) { return (e as AuthError | ValidationError).status } return 'ok' }
const message = (f: () => unknown) => { try { f() } catch (e) { return (e as Error).message } return 'ok' }

describe('JWT', () => {
  it('round trips claims', () => {
    const c = verifyToken(signToken({ sub: 'desk-7', role: 'desk', hospital: 'riverbank' }, SECRET, 900, T0), SECRET, T0 + 1000)
    expect(c).toMatchObject({ sub: 'desk-7', role: 'desk', hospital: 'riverbank', iat: T0 / 1000, exp: T0 / 1000 + 900 })
  })
  it('rejects a tampered payload or signature, and a different secret', () => {
    const t = signToken({ sub: 'amb-1', role: 'ambulance' }, SECRET, 900, T0), [h, p, s] = t.split('.')
    const forged = b64({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), role: 'admin' })
    expect(status(() => verifyToken(`${h}.${forged}.${s}`, SECRET, T0))).toBe(401)
    expect(status(() => verifyToken(`${h}.${p}.${s.slice(0, -2)}AA`, SECRET, T0))).toBe(401)
    expect(status(() => verifyToken(t, SECRET + 'x', T0))).toBe(401)
    expect(status(() => verifyToken('not.a-token', SECRET, T0))).toBe(401)
  })
  it('rejects alg=none and any algorithm but HS256', () => {
    const body = b64({ sub: 'x', role: 'admin', iat: T0 / 1000, exp: T0 / 1000 + 900 })
    expect(message(() => verifyToken(`${b64({ alg: 'none', typ: 'JWT' })}.${body}.`, SECRET, T0))).toMatch(/not allowed/)
    // Even a correctly MACed token is refused when the header names another algorithm.
    const h = b64({ alg: 'HS512', typ: 'JWT' }), sig = createHmac('sha256', SECRET).update(`${h}.${body}`).digest('base64url')
    expect(status(() => verifyToken(`${h}.${body}.${sig}`, SECRET, T0))).toBe(401)
  })
  it('rejects expired and not-yet-valid tokens', () => {
    const t = signToken({ sub: 'a', role: 'ambulance' }, SECRET, 60, T0)
    expect(status(() => verifyToken(t, SECRET, T0 + 59_000))).toBe('ok')
    expect(message(() => verifyToken(t, SECRET, T0 + 120_000))).toMatch(/expired/)
    expect(status(() => verifyToken(signToken({ sub: 'a', role: 'ambulance', nbf: T0 / 1000 + 600 }, SECRET, 900, T0), SECRET, T0))).toBe(401)
    expect(status(() => verifyToken(t, SECRET, T0 - 600_000))).toBe(401) // issued in the future
  })
  it('refuses short secrets, unknown roles and a desk with no hospital', () => {
    expect(() => signToken({ sub: 'a', role: 'admin' }, 'short', 60)).toThrow(/32 bytes/)
    expect(status(() => verifyToken(signToken({ sub: 'a', role: 'root' as Role }, SECRET, 60, T0), SECRET, T0))).toBe(401)
    expect(status(() => verifyToken(signToken({ sub: 'a', role: 'desk' }, SECRET, 60, T0), SECRET, T0))).toBe(401)
  })
  it('reads only well-formed bearer headers', () => {
    expect(bearer('Bearer a.b.c')).toBe('a.b.c')
    for (const h of [undefined, 'a.b.c', 'Basic a.b.c', 'Bearer a.b', ['Bearer a.b.c']]) expect(status(() => bearer(h))).toBe(401)
  })
})

describe('PIN hashing', () => {
  it('verifies the right PIN and nothing else, and never stores it plain', () => {
    const h = hashPin('4821')
    expect(h).not.toContain('4821'); expect(h.startsWith('scrypt$')).toBe(true)
    expect(verifyPin('4821', h)).toBe(true)
    expect(verifyPin('4822', h)).toBe(false)
    expect(verifyPin('', h)).toBe(false)
  })
  it('salts, so the same PIN hashes differently, and a broken hash is just a no', () => {
    expect(hashPin('1111')).not.toBe(hashPin('1111'))
    for (const bad of ['', 'plain', 'scrypt$999999999$8$1$AAAA$AAAA', 'scrypt$16384$8$1$$']) expect(verifyPin('1111', bad)).toBe(false)
  })
})

describe('RBAC', () => {
  const who = (role: Role, extra: Partial<Claims> = {}): Claims => ({ sub: `${role}-1`, role, iat: 0, exp: 1, ...(role === 'desk' || role === 'doctor' ? { hospital: 'riverbank' } : {}), ...extra })
  const res = (key: EndpointKey, c: Claims) => key.includes('/asks/') ? { hospital: c.hospital ?? 'riverbank' } : key.includes(':id') ? { owner: c.sub } : undefined
  const MATRIX: Record<EndpointKey, Role[]> = {
    'POST /api/requests': ['ambulance', 'admin'],
    'GET /api/requests/:id/stream': ['ambulance', 'admin'],
    'POST /api/requests/:id/confirm': ['ambulance', 'admin'],
    'POST /api/requests/:id/outcome': ['ambulance', 'admin'],
    'POST /api/asks/:id/answer': ['desk'],
    'POST /api/asks/:id/accept': ['doctor'],
    'POST /webhooks/telephony': [],
  }
  for (const [key, allowed] of Object.entries(MATRIX) as [EndpointKey, Role[]][]) for (const role of ['ambulance', 'desk', 'doctor', 'admin'] as Role[]) {
    const ok = allowed.includes(role)
    it(`${role} ${ok ? 'may' : 'may not'} call ${key}`, () => { const c = who(role); expect(status(() => authorize(c, key, res(key, c)))).toBe(ok ? 'ok' : 403) })
  }
  it('object level: Riverbank cannot answer City Heart\'s ask, and a doctor only accepts for their own hospital', () => {
    expect(message(() => authorize(who('desk', { hospital: 'riverbank' }), 'POST /api/asks/:id/answer', { hospital: 'city-heart' }))).toMatch(/another hospital/)
    expect(status(() => authorize(who('doctor', { hospital: 'riverbank' }), 'POST /api/asks/:id/accept', { hospital: 'city-heart' }))).toBe(403)
    expect(status(() => authorize(who('desk'), 'POST /api/asks/:id/answer'))).toBe(403) // no record loaded: fail closed
  })
  it('object level: an ambulance acts only on its own request; admin may act on any', () => {
    expect(status(() => authorize(who('ambulance', { sub: 'amb-2' }), 'POST /api/requests/:id/confirm', { owner: 'amb-1' }))).toBe(403)
    expect(status(() => authorize(who('ambulance', { sub: 'amb-1' }), 'POST /api/requests/:id/confirm', { owner: 'amb-1' }))).toBe('ok')
    expect(status(() => authorize(who('admin'), 'POST /api/requests/:id/outcome', { owner: 'amb-1' }))).toBe('ok')
  })
  it('unknown endpoints are denied and paths map to keys', () => {
    expect(status(() => authorize(who('admin'), 'DELETE /api/everything' as EndpointKey))).toBe(403)
    expect(routeKey('POST', '/api/asks/A-12/accept')).toEqual({ key: 'POST /api/asks/:id/accept', id: 'A-12' })
    expect(routeKey('POST', '/api/requests')).toEqual({ key: 'POST /api/requests' })
    expect(routeKey('GET', '/api/asks/A-12/accept')).toBeNull()
    expect(routeKey('POST', '/api/asks/../accept')).toBeNull()
  })
  it('rate limit: 30 a minute per user, then 429, then a fresh window', () => {
    const r = new RateLimiter(30, 60_000)
    for (let i = 0; i < 30; i++) r.hit('u42', T0)
    expect(status(() => r.hit('u42', T0 + 1))).toBe(429)
    expect(r.hit('someone-else', T0 + 1)).toBe(1)
    expect(r.hit('u42', T0 + 60_000)).toBe(1)
  })
})

describe('webhook HMAC', () => {
  const body = '{"callId":"SIM-1","digit":"1","status":"answered"}', ts = T0 / 1000
  it('accepts a good signature', () => expect(verifyWebhook(body, signWebhook(body, SECRET, ts), SECRET, T0 + 5000)).toBe(true))
  it('rejects a changed body, wrong secret, or missing header', () => {
    const sig = signWebhook(body, SECRET, ts)
    expect(status(() => verifyWebhook(body.replace('"1"', '"2"'), sig, SECRET, T0))).toBe(401)
    expect(status(() => verifyWebhook(body, signWebhook(body, 'other', ts), SECRET, T0))).toBe(401)
    expect(status(() => verifyWebhook(body, undefined, SECRET, T0))).toBe(401)
    expect(status(() => verifyWebhook(body, sig.replace(/t=\d+/, `t=${ts + 1}`), SECRET, T0))).toBe(401) // fresh time on an old signature
  })
  it('rejects a replay older than the tolerance, and one from the future', () => {
    const sig = signWebhook(body, SECRET, ts)
    expect(message(() => verifyWebhook(body, sig, SECRET, T0 + 301_000))).toMatch(/too old/)
    expect(status(() => verifyWebhook(body, sig, SECRET, T0 - 301_000))).toBe(401)
    expect(verifyWebhook(body, sig, SECRET, T0 + 299_000)).toBe(true)
  })
})

describe('validation', () => {
  const good = { need: 'stroke', ageBand: 'older', stabilising: true, location: { lat: 18.52, lng: 73.85 } }
  it('accepts the guide\'s example and returns a clean copy', () => expect(validate(SCHEMAS.createRequest, good)).toEqual(good))
  it('rejects unknown fields, at any depth, including __proto__', () => {
    expect(message(() => validate(SCHEMAS.createRequest, { ...good, state: 'accepted' }))).toMatch(/"state" is not a field/)
    expect(message(() => validate(SCHEMAS.createRequest, { ...good, location: { lat: 1, lng: 1, alt: 3 } }))).toMatch(/location.alt/)
    expect(status(() => validate(SCHEMAS.createRequest, JSON.parse('{"need":"stroke","ageBand":"adult","place":"sion","__proto__":{"x":1}}')))).toBe(400)
  })
  it('rejects wrong enums, types, ranges and missing fields', () => {
    expect(message(() => validate(SCHEMAS.createRequest, { ...good, need: 'burns' }))).toMatch(/need must be one of: stroke/)
    expect(message(() => validate(SCHEMAS.createRequest, { ...good, ageBand: 'Older adult' }))).toMatch(/ageBand/)
    expect(message(() => validate(SCHEMAS.createRequest, { ...good, location: { lat: 91, lng: 0 } }))).toMatch(/location.lat must be between -90 and 90/)
    expect(message(() => validate(SCHEMAS.createRequest, { ...good, location: { lat: 1, lng: '73' } }))).toMatch(/lng must be a number/)
    expect(message(() => validate(SCHEMAS.createRequest, { ...good, stabilising: 'yes' }))).toMatch(/true or false/)
    expect(message(() => validate(SCHEMAS.createRequest, { need: 'stroke', location: good.location }))).toMatch(/ageBand is missing/)
    expect(message(() => validate(SCHEMAS.createRequest, { need: 'stroke', ageBand: 'child' }))).toMatch(/exactly one of location or place/)
    expect(status(() => validate(SCHEMAS.createRequest, [good]))).toBe(400)
  })
  it('answer digit is 1 or 2, a reason only with a no; accept needs a name and a numeric PIN', () => {
    expect(validate(SCHEMAS.answer, { digit: '2', reason: 'No bed free' })).toEqual({ digit: '2', reason: 'No bed free' })
    expect(status(() => validate(SCHEMAS.answer, { digit: 1 }))).toBe(400)
    expect(status(() => validate(SCHEMAS.answer, { digit: '3' }))).toBe(400)
    expect(status(() => validate(SCHEMAS.answer, { digit: '1', reason: 'No bed free' }))).toBe(400)
    expect(validate(SCHEMAS.accept, { doctor: 'Dr. A. Rao', pin: '4821' }).doctor).toBe('Dr. A. Rao')
    expect(status(() => validate(SCHEMAS.accept, { doctor: '<script>', pin: '4821' }))).toBe(400)
    expect(status(() => validate(SCHEMAS.accept, { doctor: 'Rao', pin: '12a4' }))).toBe(400)
    expect(message(() => validate(SCHEMAS.accept, { doctor: 'R'.repeat(61), pin: '1234' }))).toMatch(/at most 60/)
    expect(status(() => validate(SCHEMAS.confirm, { hospital: 'River\nbank' }))).toBe(400)
    expect(validate(SCHEMAS.outcome, { treated: false })).toEqual({ treated: false })
    expect(validate(SCHEMAS.webhook, { callId: 'SIM-1', digit: '#', status: 'answered' })).toEqual({ callId: 'SIM-1', digit: '#', status: 'answered' })
    expect(status(() => validate(SCHEMAS.webhook, { callId: 'SIM-1', status: 'hung-up' }))).toBe(400)
  })
  it('checks idempotency keys and ids', () => {
    expect(idempotencyKey('7f3c-91ab')).toBe('7f3c-91ab')
    for (const k of [undefined, 'short', 'has space in it', 'x'.repeat(65)]) expect(status(() => idempotencyKey(k))).toBe(400)
    expect(pathId('R-4JRM')).toBe('R-4JRM'); expect(status(() => pathId('../etc'))).toBe(400)
  })
})
