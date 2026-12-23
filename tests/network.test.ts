import { describe, expect, it } from 'vitest'
import { Refused } from '../src/engine/network.ts'
import { P } from '../src/engine/params.ts'
import { metres } from '../src/engine/roads.ts'
import { make, start, until } from './helpers.ts'
type Net = ReturnType<typeof make>['net']
const ask = (n: Net, code: string, id: string) => n.case(code).asks.find(a => a.id === id)!
const accept = (n: Net, code: string, id: string) => { n.run('answer', { hospital: id, code, say: 'possible' }); n.run('answer', { hospital: id, code, say: 'accept', doctor: 'Rao' }) }
const everyone = (n: Net) => n.setPresent(n.hospitals.map(h => h.id))

describe('asking', () => {
  it('asks three capable hospitals at once and the ambulance leaves at once', () => { const { net } = make(), c = start(net); expect(net.case(c).asks).toHaveLength(3); net.tick(1); expect(net.case(c).progress).toBeGreaterThan(0) })
  it('a no brings in the next hospital straight away', () => { const { net } = make(); everyone(net); const c = start(net), id = net.case(c).asks[1].id; net.run('answer', { hospital: id, code: c, say: 'no', reason: 'No bed free' }); expect(net.case(c).asks).toHaveLength(4); expect(net.case(c).asks.filter(a => a.state === 'asked')).toHaveLength(3) })
  it('silence times out and brings in the next hospital', () => { const { net } = make(), c = start(net, { need: 'trauma', place: 'dadar' }); expect(until(net, () => net.case(c).asks.some(a => a.state === 'silent'), 20)).toBe(true); expect(net.clock).toBeGreaterThanOrEqual(P.answerMin) })
  it('if the hospital ahead says no, the ambulance turns to the next best without a jump', () => {
    const { net } = make(); everyone(net); const c = start(net); net.tick(1.3); const before = net.crewView(c).pos, was = net.case(c).heading!
    net.run('answer', { hospital: was, code: c, say: 'no', reason: 'No bed free' }); expect(net.case(c).heading).not.toBe(was); expect(metres(before, net.crewView(c).pos)).toBeLessThan(2)
  })
  it('a transfer patient waits until a hospital is confirmed, and needs stabilising first', () => {
    const { net } = make(); expect(() => start(net, { kind: 'transfer' })).toThrow(Refused); const c = start(net, { kind: 'transfer', stable: true }); net.tick(1); expect(net.case(c).progress).toBe(0)
    until(net, () => net.case(c).asks.some(a => a.state === 'accepted')); net.run('confirm', { code: c, hospital: net.case(c).asks.find(a => a.state === 'accepted')!.id }); net.tick(1); expect(net.case(c).progress).toBeGreaterThan(0)
  })
})
describe('a yes takes two steps', () => {
  it('a keypress alone is not an acceptance, and a doctor must be named', () => {
    const { net } = make(); everyone(net); const c = start(net), id = net.case(c).asks[0].id
    expect(() => net.run('answer', { hospital: id, code: c, say: 'accept', doctor: 'Rao' })).toThrow(); net.run('answer', { hospital: id, code: c, say: 'possible' })
    expect(() => net.run('confirm', { code: c, hospital: id })).toThrow(); expect(() => net.run('answer', { hospital: id, code: c, say: 'accept', doctor: ' ' })).toThrow()
    net.run('answer', { hospital: id, code: c, say: 'accept', doctor: '<b>राव</b>' }); expect(ask(net, c, id).doctor).toBe('Dr bरावb')
  })
  it('confirming one releases the others, and only one can be confirmed', () => {
    const { net } = make(); everyone(net); const c = start(net), [a, b] = net.case(c).asks.map(x => x.id); accept(net, c, a); accept(net, c, b); net.run('confirm', { code: c, hospital: b })
    expect(ask(net, c, a).state).toBe('released'); expect(net.case(c).heading).toBe(b); expect(() => net.run('confirm', { code: c, hospital: a })).toThrow(); expect(() => net.run('answer', { hospital: a, code: c, say: 'no', reason: 'No bed free' })).toThrow()
  })
  it('the crew can go to any capable hospital without waiting', () => { const { net } = make(), c = start(net); net.run('head', { code: c, hospital: 'northmole' }); expect(net.case(c).heading).toBe('northmole'); expect(ask(net, c, 'northmole').state).toBe('notified'); expect(() => net.run('head', { code: c, hospital: 'brickline' })).toThrow() })
  it('no signal from hospitals never stops the ambulance', () => { const { net } = make(); everyone(net); const c = start(net); expect(until(net, () => net.case(c).arrived, 60)).toBe(true) })
})
describe('advice', () => {
  it('says carry on when the hospital just ahead is the better bet, and take it when that one refuses', () => {
    const { net } = make(); everyone(net); const c = start(net); expect(net.case(c).heading).toBe('tidewater')
    net.tick(3); accept(net, c, 'causeway'); expect(net.crewView(c).advice).toMatchObject({ id: 'causeway', take: false }); net.run('answer', { hospital: 'tidewater', code: c, say: 'no', reason: 'No bed free' }); expect(net.crewView(c).advice).toMatchObject({ id: 'causeway', take: true })
  })
  it('gives none before a yes or after confirming', () => { const { net } = make(); everyone(net); const c = start(net); expect(net.crewView(c).advice).toBeNull(); accept(net, c, 'causeway'); net.run('confirm', { code: c, hospital: 'causeway' }); expect(net.crewView(c).advice).toBeNull() })
})
describe('when things go badly', () => {
  it('everyone refuses: the ambulance ends up at the nearest capable door, not the farthest', () => {
    const { net } = make(); everyone(net); const c = start(net, { place: 'sion' }); for (let i = 0; i < 40 && net.case(c).asks.some(a => a.state === 'asked'); i++) { const a = net.case(c).asks.find(a => a.state === 'asked')!; net.run('answer', { hospital: a.id, code: c, say: 'no', reason: 'No bed free' }); net.tick(0.05) }
    const v = net.crewView(c); expect(v.allRefused).toBe(true); expect(v.heading).toBe([...v.ranking].sort((a, b) => a.drive - b.drive)[0].id); expect(until(net, () => net.case(c).arrived, 40)).toBe(true)
  })
  it('never drives far past the nearest on a guess', () => { const { net } = make(); everyone(net); const c = start(net, { place: 'sion' }); for (let i = 0; i < 4; i++) { const a = net.case(c).asks.find(a => a.state === 'asked')!; net.run('answer', { hospital: a.id, code: c, say: 'no', reason: 'No bed free' }); const v = net.crewView(c), h = v.ranking.find(r => r.id === v.heading)!; expect(h.beyondCap).toBe(false) } })
  it('a confirmed hospital that loses its bed can say so, and the others are asked again', () => {
    const { net } = make(); everyone(net); const c = start(net), [a, b] = net.case(c).asks.map(x => x.id); accept(net, c, a); accept(net, c, b); net.run('confirm', { code: c, hospital: a }); net.tick(1); const kept = net.hospitalView(a).record.arrivals
    net.run('answer', { hospital: a, code: c, say: 'withdraw', reason: 'No bed free' }); const k = net.case(c); expect(k.confirmed).toBeNull(); expect(k.heading).not.toBe(a); expect(ask(net, c, b).state).toBe('asked'); expect(k.asks.filter(x => x.state === 'asked').length).toBe(3); expect(net.hospitalView(a).record.arrivals).toBe(kept)
  })
  it('a mistaken no can be taken back until the crew has chosen', () => { const { net } = make(); everyone(net); const c = start(net), [a, b] = net.case(c).asks.map(x => x.id); net.run('answer', { hospital: a, code: c, say: 'no', reason: 'No bed free' }); expect(net.hospitalView(a).cases[0].canUndo).toBe(true); accept(net, c, a); expect(ask(net, c, a).state).toBe('accepted'); net.run('answer', { hospital: b, code: c, say: 'no', reason: 'No bed free' }); net.run('confirm', { code: c, hospital: a }); expect(() => net.run('answer', { hospital: b, code: c, say: 'possible' })).toThrow() })
  it('a hospital sees its oldest request first', () => { const { net } = make(); everyone(net); const c = start(net), d = start(net), id = net.case(c).asks[0].id; const codes = net.hospitalView(id).cases.map(x => x.code); expect(codes.indexOf(c)).toBeLessThan(codes.includes(d) ? codes.indexOf(d) : 99) })
})
describe('arrival', () => {
  const arrive = (net: Net) => { const c = start(net); until(net, () => net.case(c).asks.some(a => a.state === 'accepted')); net.run('confirm', { code: c, hospital: net.case(c).asks.find(a => a.state === 'accepted')!.id }); until(net, () => net.case(c).arrived); return c }
  it('a kept promise raises the record once, a broken one lowers it', () => {
    for (const treated of [true, false]) { const { net } = make(), c = arrive(net), id = net.case(c).confirmed!, before = net.hospitalView(id).record; net.run('outcome', { code: c, treated }); const after = net.hospitalView(id).record; expect(after.arrivals).toBe(before.arrivals + 1); expect(after.keptCount).toBe(before.keptCount + (treated ? 1 : 0)) }
  })
  it('turned away: asks again from that door and never sends the patient back', () => { const { net } = make(), c = arrive(net), id = net.case(c).confirmed!; net.run('outcome', { code: c, treated: false }); const k = net.case(c); expect(k.round).toBe(2); expect(k.asks.length).toBeGreaterThan(0); expect(k.asks.some(a => a.id === id)).toBe(false); expect(k.node).toBe(net.reach.nodes[id]); expect(() => net.run('head', { code: c, hospital: id })).toThrow(); expect(until(net, () => net.case(c).arrived)).toBe(true) })
  it('cannot record an outcome before arrival, or twice', () => { const { net } = make(), c = start(net); expect(() => net.run('outcome', { code: c, treated: true })).toThrow(); const d = arrive(net); net.run('outcome', { code: d, treated: true }); expect(() => net.run('outcome', { code: d, treated: true })).toThrow() })
})
describe('privacy', () => {
  it('a hospital sees only its own request, and care facts only once confirmed', () => {
    const { net } = make(); everyone(net); const c = start(net), [a, b] = net.case(c).asks.map(x => x.id); net.run('note', { code: c, note: { awake: 'Drowsy' } }); expect(net.hospitalView(a).cases[0].note).toBeNull()
    accept(net, c, a); net.run('confirm', { code: c, hospital: a }); expect(net.hospitalView(a).cases[0].note).toEqual({ awake: 'Drowsy' }); expect(net.hospitalView(b).cases[0].note).toBeNull()
    expect(JSON.stringify(net.hospitalView(b))).not.toContain(net.hospital(a).name); expect(net.hospitalView('tramway').cases).toHaveLength(0)
  })
  it('the family link shows place and time and nothing medical', () => { const { net } = make(), c = start(net), k = net.case(c); until(net, () => k.asks.some(a => a.state === 'accepted')); net.run('confirm', { code: c, hospital: k.asks.find(a => a.state === 'accepted')!.id }); const v = JSON.stringify(net.familyView(k.family)); for (const w of ['troke', 'Adult', 'Dr ', k.code]) expect(v).not.toContain(w); expect(net.familyView(k.code)).toBeNull() })
  it('the log never holds age, place or care facts', () => { const { net, log } = make(), c = start(net); net.run('note', { code: c, note: { given: 'CPR' } }); until(net, () => net.case(c).arrived); net.run('outcome', { code: c, treated: true }); const s = JSON.stringify(log); for (const w of ['Adult', 'Dadar', 'CPR', net.case(c).family]) expect(s).not.toContain(w); expect(log.some(l => l.event === 'result')).toBe(true) })
  it('free text cannot be sent in a note', () => { const { net } = make(), c = start(net); expect(() => net.run('note', { code: c, note: { awake: 'Mr Sharma' } })).toThrow() })
  it('an expired case is gone completely', () => { const { net } = make(); everyone(net); const c = start(net), f = net.case(c).family; net.tick(P.caseLifeMin + 1); expect(() => net.crewView(c)).toThrow(); expect(net.familyView(f)).toBeNull(); expect(JSON.stringify(net.cases)).not.toContain(c) })
})
describe('several ambulances', () => {
  it('a confirmed patient counts against the beds the next crew sees', () => { const { net } = make(); everyone(net); const c = start(net); accept(net, c, 'causeway'); net.run('confirm', { code: c, hospital: 'causeway' }); const d = start(net); expect(net.crewView(d).ranking.find(r => r.id === 'causeway')!.inbound).toBe(1); expect(net.crewView(c).ranking.find(r => r.id === 'causeway')!.inbound).toBe(0) })
})
