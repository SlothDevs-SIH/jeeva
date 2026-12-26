import { describe, expect, it } from 'vitest'
import { hashPin } from '../server/auth.ts'
import { CallError, CallService, ManualClock, MOVES, SimulatedProvider, type Behaviour, type Change, type Contact } from '../server/telephony.ts'

const PIN = hashPin('4821')
const CONTACTS: Record<string, Contact> = {
  riverbank: { name: 'Riverbank General', desk: '+911111', doctor: '+911112', pinHash: PIN },
  'city-heart': { name: 'City Heart', desk: '+912221', doctor: '+912222', pinHash: PIN },
  harbour: { name: 'Harbour Hospital', desk: '+913331', doctor: '+913332', pinHash: PIN },
}

function setup(behaviour: Record<string, Behaviour> = {}) {
  const clock = new ManualClock(1_000_000), changes: Change[] = []
  let svc: CallService
  const sim = new SimulatedProvider({ clock, behaviour, onEvent: e => results.push(svc.handleWebhook(e)) }), results: ReturnType<CallService['handleWebhook']>[] = []
  svc = new CallService({ provider: sim, clock, contacts: h => CONTACTS[h], onChange: c => changes.push(c), linkBase: 'https://jeeva.test/a/' })
  const ask = (hospital = 'riverbank', askId = `A-${hospital}`, requestId = 'R-1') => svc.add({ askId, requestId, hospital, need: 'stroke' }).askId
  const tick = async (ms: number) => { clock.advance(ms); await Promise.resolve(); await Promise.resolve() }
  const token = () => { const t = sim.sms.at(-1)!.text.split('/a/')[1]; return t }
  return { clock, sim, svc, changes, results, ask, tick, token }
}
const errStatus = (f: () => unknown) => { try { f() } catch (e) { return (e as CallError).status } return 'ok' }

describe('call service', () => {
  it('happy path: ring, press 1, transfer to doctor, PIN and name accept', async () => {
    const t = setup({ '+911111': { kind: 'answer', digit: '1', afterMs: 5000 } }), id = t.ask()
    expect(t.svc.get(id)!.state).toBe('queued')
    await t.svc.dial(id)
    expect(t.svc.get(id)!.state).toBe('ringing')
    expect(t.sim.calls.get(t.svc.get(id)!.callId!)!.to).toBe('+911111')
    await t.tick(5000)
    expect(t.svc.get(id)!.state).toBe('possible')
    expect(t.sim.calls.get(t.svc.get(id)!.callId!)!.transferredTo).toBe('+911112')
    const a = t.svc.accept(id, ' Dr. Rao ', '4821')
    expect(a).toMatchObject({ state: 'accepted', doctor: 'Dr. Rao' })
    expect(t.changes.filter(c => c.type === 'state').map(c => c.type === 'state' && c.to)).toEqual(['ringing', 'possible', 'accepted'])
    await t.tick(60_000) // the old deadline must not fire
    expect(t.svc.get(id)!.state).toBe('accepted')
    expect(t.sim.sms).toHaveLength(0)
  })

  it('press 2 is a refusal, and the desk can also answer on screen with a reason', async () => {
    const t = setup({ '+911111': { kind: 'answer', digit: '2', afterMs: 3000 }, '+912221': { kind: 'ring' } })
    const a = t.ask('riverbank'), b = t.ask('city-heart')
    await t.svc.dial(a); await t.svc.dial(b); await t.tick(3000)
    expect(t.svc.get(a)!.state).toBe('refused')
    expect(t.svc.answer(b, '2', 'No bed free')).toMatchObject({ state: 'refused', reason: 'No bed free' })
    expect(errStatus(() => t.svc.answer(b, '1'))).toBe(409)
  })

  it('timeout after 40 s goes silent and sends a one-time SMS link that works once', async () => {
    const t = setup({ '+911111': { kind: 'ring' } }), id = t.ask()
    await t.svc.dial(id); await t.tick(39_999)
    expect(t.svc.get(id)!.state).toBe('ringing')
    await t.tick(1)
    expect(t.svc.get(id)).toMatchObject({ state: 'silent', smsSent: true })
    expect(t.sim.sms).toHaveLength(1)
    expect(t.sim.sms[0].to).toBe('+911111')
    expect(t.sim.sms[0].text).not.toMatch(/name/i)
    const tok = t.token()
    expect(tok.length).toBeGreaterThanOrEqual(32)
    expect(t.svc.redeemSmsLink(tok).state).toBe('link')
    expect(errStatus(() => t.svc.redeemSmsLink(tok))).toBe(404) // second use
    t.svc.answer(id, '1')
    expect(t.svc.accept(id, 'Dr. Iyer', '4821').state).toBe('accepted')
  })

  it('an SMS link expires', async () => {
    const t = setup({ '+911111': { kind: 'ring' } }), id = t.ask()
    await t.svc.dial(id); await t.tick(40_000)
    const tok = t.token()
    await t.tick(10 * 60_000)
    expect(errStatus(() => t.svc.redeemSmsLink(tok))).toBe(410)
    expect(errStatus(() => t.svc.redeemSmsLink(tok))).toBe(404)
    expect(errStatus(() => t.svc.redeemSmsLink('made-up-token-made-up-token'))).toBe(404)
    expect(t.svc.get(id)!.state).toBe('silent')
  })

  it('looking at an SMS link does not use it up; a changed link base reaches the next SMS', async () => {
    const t = setup({ '+911111': { kind: 'ring' } }), id = t.ask()
    t.svc.setLinkBase('http://192.168.1.5:4600/a')
    expect(t.svc.linkBase).toBe('http://192.168.1.5:4600/a/')
    await t.svc.dial(id); await t.tick(40_000)
    expect(t.sim.sms[0].text).toContain('http://192.168.1.5:4600/a/')
    const tok = t.token()
    expect(t.svc.peekSmsLink(tok)).toMatchObject({ state: 'silent', askId: id })
    expect(t.svc.peekSmsLink(tok).state).toBe('silent') // still there
    expect(t.svc.redeemSmsLink(tok).state).toBe('link')
    expect(errStatus(() => t.svc.peekSmsLink(tok))).toBe(404)
    expect(t.svc.answer(id, '2', 'No bed').state).toBe('refused')
  })

  it('a duplicate webhook does nothing, and an unknown call is ignored', async () => {
    const t = setup({ '+911111': { kind: 'ring' } }), id = t.ask()
    await t.svc.dial(id)
    const callId = t.svc.get(id)!.callId!
    expect(t.svc.handleWebhook({ callId, digit: '1', status: 'answered' })).toEqual({ ok: true, state: 'possible' })
    const n = t.changes.length
    expect(t.svc.handleWebhook({ callId, digit: '1', status: 'answered' })).toEqual({ ignored: 'duplicate' })
    expect(t.changes.length).toBe(n)
    expect(t.svc.handleWebhook({ callId: 'nope', digit: '1', status: 'answered' })).toEqual({ ignored: 'unknown' })
    expect(t.svc.handleWebhook({ callId, digit: '2', status: 'answered' })).toEqual({ ignored: 'stale' }) // already possible
    expect(t.svc.get(id)!.state).toBe('possible')
  })

  it('a key pressed after the timeout is politely refused', async () => {
    const t = setup({ '+911111': { kind: 'answer', digit: '1', afterMs: 45_000 } }), id = t.ask()
    await t.svc.dial(id); await t.tick(45_000)
    expect(t.results).toContainEqual({ ignored: 'late' })
    expect(t.svc.get(id)!.state).toBe('silent')
    expect(errStatus(() => t.svc.answer(id, '1'))).toBe(409)
  })

  it('other keys are ignored and the call keeps ringing', async () => {
    const t = setup({ '+911111': { kind: 'answer', digit: '7', afterMs: 1000 } }), id = t.ask()
    await t.svc.dial(id); await t.tick(1000)
    expect(t.results).toContainEqual({ ignored: 'key' })
    expect(t.svc.get(id)!.state).toBe('ringing')
  })

  it('busy and no-answer statuses go silent with SMS; failed goes failed with SMS', async () => {
    const t = setup({ '+911111': { kind: 'busy', afterMs: 2000 }, '+912221': { kind: 'no-answer', afterMs: 30_000 }, '+913331': { kind: 'failed', afterMs: 500 } })
    const [a, b, c] = ['riverbank', 'city-heart', 'harbour'].map(h => t.ask(h))
    for (const x of [a, b, c]) await t.svc.dial(x)
    await t.tick(30_000)
    expect(t.svc.get(a)).toMatchObject({ state: 'silent', reason: 'The line was busy' })
    expect(t.svc.get(b)).toMatchObject({ state: 'silent', reason: 'Nobody answered' })
    expect(t.svc.get(c)).toMatchObject({ state: 'failed', reason: 'The call failed' })
    expect(t.sim.sms.map(s => s.to).sort()).toEqual(['+911111', '+912221', '+913331'])
  })

  it('a wrong PIN keeps the ask possible; no name is refused; too many wrong PINs lock it', async () => {
    const t = setup({ '+911111': { kind: 'answer', digit: '1', afterMs: 1000 } }), id = t.ask()
    await t.svc.dial(id); await t.tick(1000)
    expect(errStatus(() => t.svc.accept(id, 'Dr. Rao', '0000'))).toBe(403)
    expect(t.svc.get(id)!.state).toBe('possible')
    expect(errStatus(() => t.svc.accept(id, '   ', '4821'))).toBe(409)
    for (let i = 0; i < 4; i++) expect(errStatus(() => t.svc.accept(id, 'Dr. Rao', '9999'))).toBe(403)
    expect(errStatus(() => t.svc.accept(id, 'Dr. Rao', '4821'))).toBe(429)
    expect(t.svc.get(id)!.state).toBe('possible')
  })

  it('cannot accept without first saying maybe', async () => {
    const t = setup({ '+911111': { kind: 'ring' } }), id = t.ask()
    await t.svc.dial(id)
    expect(errStatus(() => t.svc.accept(id, 'Dr. Rao', '4821'))).toBe(409)
    expect(errStatus(() => t.svc.accept('A-none', 'Dr. Rao', '4821'))).toBe(404)
  })

  it('dial is safe for an at-least-once queue: provider errors reject for retry, repeats are no-ops', async () => {
    const t = setup({ '+911111': { kind: 'error' } }), id = t.ask()
    await expect(t.svc.dial(id)).rejects.toThrow(/down/)
    expect(t.svc.get(id)!.state).toBe('queued')
    t.sim.set('+911111', { kind: 'ring' })
    await Promise.all([t.svc.dial(id), t.svc.dial(id)])
    await t.svc.dial(id)
    expect(t.sim.calls.size).toBe(1)
    expect(t.svc.get(id)!.state).toBe('ringing')
  })

  it('giveUp (queue dead-letter or open circuit) goes straight to SMS', () => {
    const t = setup(), id = t.ask()
    t.svc.giveUp(id)
    expect(t.svc.get(id)!.state).toBe('failed')
    expect(t.sim.sms).toHaveLength(1)
  })

  it('release stops ringing and kills SMS links', async () => {
    const t = setup({ '+911111': { kind: 'ring' }, '+912221': { kind: 'ring' } }), a = t.ask('riverbank'), b = t.ask('city-heart')
    await t.svc.dial(a); await t.svc.dial(b); await t.tick(40_000)
    const tok = t.token()
    t.svc.release(a); t.svc.release(b)
    expect(t.svc.forRequest('R-1').map(x => x.state)).toEqual(['released', 'released'])
    expect(errStatus(() => t.svc.redeemSmsLink(tok))).toBe(404)
  })

  it('human fallback: when every route fails, numbers to dial plus 108, announced once', async () => {
    const t = setup({ '+911111': { kind: 'answer', digit: '2', afterMs: 1000 }, '+912221': { kind: 'busy', afterMs: 1000 }, '+913331': { kind: 'ring' } })
    const ids = ['riverbank', 'city-heart', 'harbour'].map(h => t.ask(h))
    for (const id of ids) await t.svc.dial(id)
    await t.tick(1000)
    expect(t.svc.fallbackFor('R-1').needed).toBe(false)
    await t.tick(40_000)
    const f = t.svc.fallbackFor('R-1')
    expect(f).toEqual({ needed: true, emergency: '108', dial: [{ hospital: 'city-heart', name: 'City Heart', phone: '+912221' }, { hospital: 'harbour', name: 'Harbour Hospital', phone: '+913331' }] })
    expect(t.changes.filter(c => c.type === 'fallback')).toHaveLength(1)
    expect(t.svc.fallbackFor('R-unknown')).toEqual({ needed: false, dial: [], emergency: '108' })
  })

  it('every state in the table only moves where the table says', () => {
    for (const s of ['refused', 'accepted', 'released'] as const) expect(MOVES[s]).toEqual({})
    expect(MOVES.silent.press1).toBeUndefined() // the late key press rule, as data
  })

  it('works on the real clock with the simulated provider by default', async () => {
    let svc: CallService | null = null
    const sim = new SimulatedProvider({ onEvent: e => svc!.handleWebhook(e), behaviour: { '+911111': { kind: 'answer', digit: '1', afterMs: 20 } } })
    svc = new CallService({ provider: sim, contacts: h => CONTACTS[h] })
    svc.add({ askId: 'A1', requestId: 'R', hospital: 'riverbank' })
    await svc.dial('A1')
    await new Promise(r => setTimeout(r, 60))
    expect(svc.get('A1')!.state).toBe('possible')
  })
})
