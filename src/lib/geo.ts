/* The ambulance's position, if the phone will give it. Requests are made against named pick-up places, so a fix is
   snapped to the nearest one. Any failure returns a reason and the crew picks the place by hand: location never blocks a request. */
import { CITY } from '../engine/city.ts'
import type { Place } from '../engine/types.ts'

export type Fix =
  | { ok: true; lat: number; lng: number; accuracyM: number; place: Place; km: number; far: boolean }
  | { ok: false; reason: 'unsupported' | 'insecure' | 'denied' | 'timeout' | 'unavailable'; message: string }

const R = 6371
export function km(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)))
}
export function nearestPlace(lat: number, lng: number, places: Place[] = CITY.places) {
  let best = places[0], d = Infinity
  for (const p of places) { const x = km({ lat, lng }, p); if (x < d) { d = x; best = p } }
  return { place: best, km: d }
}

const MSG: Record<Exclude<Fix, { ok: true }>['reason'], string> = {
  unsupported: 'This phone cannot share its location. Choose the place below.',
  insecure: 'Location only works over a secure (https) address. Choose the place below.',
  denied: 'Location is turned off for Jeeva. Choose the place below.',
  timeout: 'The location took too long. Choose the place below.',
  unavailable: 'The phone could not find its location. Choose the place below.',
}
const fail = (reason: keyof typeof MSG): Fix => ({ ok: false, reason, message: MSG[reason] })

export interface LocateOptions { timeoutMs?: number; geo?: Geolocation | null; places?: Place[]; secure?: boolean; permissions?: Permissions | null; farKm?: number }

/** One fix, never longer than timeoutMs. A position older than a minute is accepted, because the ambulance has not gone far. */
export async function locate(o: LocateOptions = {}): Promise<Fix> {
  const nav = typeof navigator === 'undefined' ? undefined : navigator, geo = o.geo === undefined ? nav?.geolocation : o.geo, timeout = o.timeoutMs ?? 8000
  if (!geo) return fail('unsupported')
  if (!(o.secure ?? (globalThis as { isSecureContext?: boolean }).isSecureContext ?? true)) return fail('insecure')
  // Asking an already refused permission would only wait for the timeout.
  try { const perms = o.permissions === undefined ? nav?.permissions : o.permissions; if (perms && (await perms.query({ name: 'geolocation' })).state === 'denied') return fail('denied') } catch { /* some browsers cannot query it; just ask */ }
  return new Promise<Fix>(done => {
    let over = false; const end = (f: Fix) => { if (!over) { over = true; clearTimeout(guard); done(f) } }
    // Some browsers never call back while the permission prompt is ignored, so the timeout is kept here too.
    const guard = setTimeout(() => end(fail('timeout')), timeout + 500)
    try {
      geo.getCurrentPosition(p => {
        const { latitude: lat, longitude: lng, accuracy } = p.coords, n = nearestPlace(lat, lng, o.places)
        end({ ok: true, lat, lng, accuracyM: accuracy, place: n.place, km: n.km, far: n.km > (o.farKm ?? 5) })
      }, e => end(fail(e.code === 1 ? 'denied' : e.code === 3 ? 'timeout' : 'unavailable')), { enableHighAccuracy: true, timeout, maximumAge: 60000 })
    } catch { end(fail('unavailable')) }
  })
}
