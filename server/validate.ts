/* Input validation for every API body, with no library. A schema lists each allowed field; anything else is
   refused, so a client cannot slip in "state": "accepted" or "__proto__". Errors are a ValidationError (HTTP 400)
   with a plain-English message naming the field. The returned value is a fresh object holding only known fields. */
import { REASONS } from '../src/engine/network.ts'
import type { Age, Need } from '../src/engine/types.ts'

export class ValidationError extends Error {
  status = 400 as const
}
function bad(path: string, what: string): never { throw new ValidationError(`${path} ${what}`) }

interface Base { optional?: boolean }
export interface StringField extends Base { kind: 'string'; min?: number; max: number; pattern?: RegExp; hint?: string }
export interface EnumField<T extends string = string> extends Base { kind: 'enum'; values: readonly T[] }
export interface NumberField extends Base { kind: 'number'; min: number; max: number; integer?: boolean }
export interface BooleanField extends Base { kind: 'boolean' }
export interface ObjectField<S extends Shape = Shape> extends Base { kind: 'object'; shape: S; check?(v: Infer<S>): string | null } // method syntax: bivariant, so any ObjectField fits Field
export type Field = StringField | EnumField | NumberField | BooleanField | ObjectField
export type Shape = Record<string, Field>

type Value<F> = F extends EnumField<infer T> ? T : F extends StringField ? string : F extends NumberField ? number : F extends BooleanField ? boolean : F extends ObjectField<infer S> ? Infer<S> : never
type Opt<S extends Shape> = { [K in keyof S]: S[K] extends { optional: true } ? K : never }[keyof S]
/** The TypeScript type a shape accepts, so handlers get typed bodies for free. */
export type Infer<S extends Shape> = { [K in Exclude<keyof S, Opt<S>>]: Value<S[K]> } & { [K in Opt<S>]?: Value<S[K]> }

// Small builders keep the schemas below readable.
export const str = (max: number, o: Omit<StringField, 'kind' | 'max'> = {}): StringField => ({ kind: 'string', max, ...o })
export const oneOf = <const T extends string>(values: readonly T[]): EnumField<T> => ({ kind: 'enum', values })
export const num = (min: number, max: number, integer = false): NumberField => ({ kind: 'number', min, max, integer })
export const bool = (): BooleanField => ({ kind: 'boolean' })
export const obj = <S extends Shape>(shape: S, check?: (v: Infer<S>) => string | null): ObjectField<S> => ({ kind: 'object', shape, check })
export const optional = <F extends Field>(f: F): F & { optional: true } => ({ ...f, optional: true })

// Includes U+2028/2029, line separators that JSON allows but logs and old JavaScript choke on.
const hasControl = (s: string) => { for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 32 || c === 127 || c === 0x2028 || c === 0x2029) return true } return false }
const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v))

function check(f: Field, v: unknown, path: string): unknown {
  switch (f.kind) {
    case 'string':
      if (typeof v !== 'string') bad(path, 'must be text')
      if (v.length < (f.min ?? 1)) bad(path, f.min === 0 ? 'must be text' : 'must not be empty')
      if (v.length > f.max) bad(path, `must be at most ${f.max} characters`)
      // Control characters have no place in a name or code and can break logs and screens.
      if (hasControl(v)) bad(path, 'contains characters that are not allowed')
      if (f.pattern && !f.pattern.test(v)) bad(path, f.hint ?? 'is not in the right format')
      return v
    case 'enum':
      if (typeof v !== 'string' || !f.values.includes(v)) bad(path, `must be one of: ${f.values.join(', ')}`)
      return v
    case 'number':
      if (typeof v !== 'number' || !Number.isFinite(v)) bad(path, 'must be a number')
      if (f.integer && !Number.isInteger(v)) bad(path, 'must be a whole number')
      if (v < f.min || v > f.max) bad(path, `must be between ${f.min} and ${f.max}`)
      return v
    case 'boolean':
      if (typeof v !== 'boolean') bad(path, 'must be true or false')
      return v
    case 'object': {
      if (!isPlain(v)) bad(path, 'must be an object')
      const out: Record<string, unknown> = {}
      for (const k of Object.keys(v)) if (!Object.hasOwn(f.shape, k)) bad(path === 'body' ? JSON.stringify(k) : `${path}.${k}`, 'is not a field we accept')
      for (const [k, sub] of Object.entries(f.shape)) {
        const p = path === 'body' ? k : `${path}.${k}`
        if (v[k] === undefined) { if (!sub.optional) bad(p, 'is missing'); continue }
        out[k] = check(sub, v[k], p)
      }
      const problem = f.check?.(out as never)
      if (problem) bad(path === 'body' ? 'This request' : path, problem)
      return out
    }
  }
}

/** Checks `value` against a schema and returns a clean, typed copy, or throws ValidationError (400). */
export function validate<S extends Shape>(schema: ObjectField<S>, value: unknown): Infer<S> {
  return check(schema, value, 'body') as Infer<S>
}

/* Field rules shared by several endpoints. */
export const NEEDS = ['stroke', 'stemi', 'trauma', 'obstetric', 'general'] as const satisfies readonly Need[]
export const AGE_BANDS = ['child', 'adult', 'older'] as const
/** The API speaks in short codes; the engine in words. */
export const AGE_OF: Record<(typeof AGE_BANDS)[number], Age> = { child: 'Child', adult: 'Adult', older: 'Older adult' }
const ID = { pattern: /^[a-z0-9-]+$/, hint: 'must be lower-case letters, digits and dashes' }
const hospitalId = () => str(40, ID)
/** Latin and Devanagari letters, spaces and the punctuation names use. */
const personName = () => str(60, { pattern: /^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u, hint: 'must be a name: letters, spaces, dots, dashes' })

/* One schema per endpoint body in the guide's table. GET /api/requests/{id}/stream has no body. */
export const SCHEMAS = {
  /** POST /api/requests. Location as GPS, or a named pick-up place from the city pack (the demo has no GPS). */
  createRequest: obj({
    need: oneOf(NEEDS),
    ageBand: oneOf(AGE_BANDS),
    stabilising: optional(bool()),
    location: optional(obj({ lat: num(-90, 90), lng: num(-180, 180) })),
    place: optional(str(40, ID)),
  }, v => (v.location === undefined) === (v.place === undefined) ? 'must give exactly one of location or place' : null),
  /** POST /api/asks/{id}/answer. The same keys as the phone menu: 1 = possible, call the doctor; 2 = no. */
  answer: obj({ digit: oneOf(['1', '2']), reason: optional(oneOf(REASONS)) }, v => v.reason && v.digit !== '2' ? 'can give a reason only with a no (2)' : null),
  /** POST /api/asks/{id}/accept. The named duty doctor and their PIN; the PIN is checked against a stored hash, never kept. */
  accept: obj({ doctor: personName(), pin: str(8, { min: 4, pattern: /^\d+$/, hint: 'must be 4 to 8 digits' }) }),
  /** POST /api/requests/{id}/confirm. */
  confirm: obj({ hospital: hospitalId() }),
  /** POST /api/requests/{id}/outcome. Treated, or turned away at the door. */
  outcome: obj({ treated: bool(), hospital: optional(hospitalId()) }),
  /** POST /webhooks/telephony. Any phone key is accepted here so a stray 3 is not bounced back for the provider to retry; the call service ignores it. */
  webhook: obj({
    callId: str(64, { pattern: /^[A-Za-z0-9_-]+$/, hint: 'must be letters, digits, _ or -' }),
    digit: optional(str(1, { pattern: /^[0-9*#]$/, hint: 'must be one phone key' })),
    status: oneOf(['queued', 'ringing', 'answered', 'busy', 'no-answer', 'failed', 'completed']),
  }),
}
export type CreateRequestBody = Infer<typeof SCHEMAS.createRequest['shape']>
export type AnswerBody = Infer<typeof SCHEMAS.answer['shape']>
export type AcceptBody = Infer<typeof SCHEMAS.accept['shape']>
export type WebhookBody = Infer<typeof SCHEMAS.webhook['shape']>

/** The Idempotency-Key header: random letters, digits and dashes, 8 to 64 long (the app sends a UUID). */
export function idempotencyKey(header: string | string[] | undefined): string {
  if (typeof header !== 'string') bad('Idempotency-Key header', 'is missing')
  if (!/^[A-Za-z0-9-]{8,64}$/.test(header)) bad('Idempotency-Key header', 'must be 8 to 64 letters, digits or dashes')
  return header
}

/** An `{id}` from the address, e.g. R-4JRM. */
export function pathId(id: string | undefined): string {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(id)) bad('The id in the address', 'is not valid')
  return id
}
