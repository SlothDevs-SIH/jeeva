import type { Age, Answer, CityPack, Conditions, Hospital, Need } from './types.ts'
import { P } from './params.ts'
import { NEEDS } from './needs.ts'
import { Reach, Roads, along, type Route } from './roads.ts'
import { rank, track, type Ranked } from './score.ts'

export type AskState = 'asked' | 'possible' | 'accepted' | 'no' | 'silent' | 'released' | 'notified'
export interface Ask { id: string; state: AskState; seen: boolean; at: number; answeredAt: number | null; reason: string | null; doctor: string | null; ready: boolean; person: boolean; refused?: boolean }
/** Tapped facts only. There is no free text, so a name cannot be typed in by accident. */
export interface Note { cause?: string; onset?: string; awake?: string; breathing?: string; pressure?: string; given?: string }
export const NOTE_OPTIONS: Record<keyof Note, { label: string; options: string[] }> = {
  cause: { label: 'Cause of injury', options: ['Road crash', 'Fall', 'Burn', 'Other'] },
  onset: { label: 'Started', options: ['Under 1 hour', '1 to 3 hours', 'Over 3 hours', 'Not known'] },
  awake: { label: 'Awake', options: ['Awake', 'Drowsy', 'Not awake'] },
  breathing: { label: 'Breathing', options: ['On their own', 'Oxygen', 'Ventilator'] },
  pressure: { label: 'Blood pressure', options: ['Low', 'Normal', 'High', 'Not measured'] },
  given: { label: 'Care given', options: ['None yet', 'Drip', 'Bleeding controlled', 'CPR'] },
}
export interface Case {
  code: string; family: string; kind: 'ambulance' | 'transfer'; need: Need; age: Age; place: string
  createdAt: number; expiresAt: number; round: number; asks: Ask[]; queue: string[]; tried: string[]
  confirmed: string | null; heading: string | null; route: Route | null; routeId: number; arcs: number[]; prefix: number; progress: number; node: number
  arrived: boolean; departed: boolean; chosen: string | null; lastResort: boolean; outcome: 'treated' | 'closed' | null; note: Note; events: { t: number; text: string; tone: 'info' | 'yes' | 'no' | 'wait' }[]
}
export interface LogLine { event: string; case: string; hospital?: string; need?: Need; answer?: Answer['answer']; minutes?: number | null; kept?: boolean | null; reason?: string | null }
export class Refused extends Error {}
const refuse = (m: string): never => { throw new Refused(m) }
const OPEN: AskState[] = ['asked', 'possible']
const RECENT_NO = 60

export interface Command {
  create: { kind: 'ambulance' | 'transfer'; need: Need; age: Age; place: string; stable?: boolean }
  confirm: { code: string; hospital: string }
  head: { code: string; hospital: string }
  note: { code: string; note: Note }
  outcome: { code: string; treated: boolean; hospital?: string; round?: number }
  cancel: { code: string }
  seen: { hospital: string }
  answer: { hospital: string; code: string; say: 'possible' | 'no' | 'accept' | 'withdraw'; reason?: string; doctor?: string }
  ready: { hospital: string; code: string }
  report: { hospital: string; beds: number; doctorOn: boolean }
  conditions: { hour?: number; rain?: boolean }
  staleReports: { minutes: number }
  reset: Record<string, never>
}
export type Name = keyof Command
export const REASONS = ['No bed free', 'Specialist not on duty', 'Equipment not working', 'Emergency room overloaded']

/** The whole product as one state machine. No clock, network or screen inside, so server, browser and tests run the same code. */
export class Network {
  readonly city: CityPack; readonly roads: Roads; readonly reach: Reach
  hospitals: Hospital[]; cases: Case[] = []; clock = 0; conditions: Conditions = { hour: 18, rain: false }
  private noAt = new Map<string, number>(); private present = new Set<string>(); private routeSeq = 1
  private random: () => number; private onLog: (l: LogLine) => void

  constructor(city: CityPack, roads: Roads, o: { random?: () => number; onLog?: (l: LogLine) => void; reach?: Reach } = {}) {
    this.city = city; this.roads = roads; this.reach = o.reach ?? new Reach(roads, city.hospitals)
    this.random = o.random ?? Math.random; this.onLog = o.onLog ?? (() => {}); this.hospitals = structuredClone(city.hospitals)
  }
  hospital(id: string) { return this.hospitals.find(h => h.id === id) ?? refuse('Unknown hospital') as never }
  case(code: string) { return this.cases.find(c => c.code === code) ?? refuse('This case has ended') as never }
  setPresent(ids: Iterable<string>) { this.present = new Set(ids) }
  isPresent(id: string) { return this.present.has(id) }
  get active() { return this.cases.some(c => !c.outcome) }

  private id(len: number) { const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; return Array.from({ length: len }, () => A[Math.floor(this.random() * A.length)]).join('') }
  private say(c: Case, text: string, tone: Case['events'][number]['tone'] = 'info') { c.events.push({ t: this.clock, text, tone }); if (c.events.length > 40) c.events.shift() }
  private inbound(except: Case) {
    const n: Record<string, number> = {}
    for (const c of this.cases) if (c !== except && !c.outcome && c.confirmed) n[c.confirmed] = (n[c.confirmed] ?? 0) + 1
    return n
  }
  ranking(c: Case): Ranked[] {
    const recentNo = new Set(this.hospitals.filter(h => { const t = this.noAt.get(h.id + c.need); return t !== undefined && this.clock - t < RECENT_NO }).map(h => h.id))
    return rank({ from: c.node, need: c.need, conditions: this.conditions, hospitals: this.hospitals, reach: this.reach, inbound: this.inbound(c), recentNo, accepted: new Set(c.asks.filter(a => a.state === 'accepted').map(a => a.id)), exclude: new Set(c.tried) })
  }
  /** The first yes is not always the best yes. Say when to take it and when to carry on. The crew still decides. */
  advice(c: Case, list = this.ranking(c)) {
    if (c.outcome || c.confirmed || c.arrived) return null
    const yes = list.filter(r => c.asks.some(a => a.id === r.id && a.state === 'accepted')).sort((a, b) => a.expected - b.expected)[0]; if (!yes) return null
    // Only a hospital that may still say yes is worth carrying on for.
    const waiting = c.asks.some(a => a.id === c.heading && [...OPEN, 'notified'].includes(a.state)), ahead = waiting ? list.find(r => r.id === c.heading) : undefined
    if (!ahead || ahead.id === yes.id || c.kind === 'transfer' && c.round === 1) return { id: yes.id, take: true, minutes: 0 }
    const gain = ahead.expected - yes.expected
    return { id: yes.id, take: gain > 0, minutes: Math.abs(gain) }
  }
  private steer(c: Case, id: string) {
    const start = c.node, tree = this.reach.trees(this.conditions)[id], left = c.route && !c.arrived && (c.progress > 0 || c.route.legs[0]?.to === c.node) ? this.leftOnLeg(c) : null
    const r = this.roads.route(start, tree, this.conditions)
    if (left) { r.legs.unshift(left); r.minutes += left.min }
    c.route = r; c.routeId = this.routeSeq++; c.heading = id; c.progress = 0; c.arrived = false
  }
  /** The rest of the road segment the ambulance is on: it cannot turn round in the middle. */
  private leftOnLeg(c: Case) {
    const at = along(c.route!, c.progress); if (at.leg < 0) return null
    const l = c.route!.legs[at.leg]; let before = 0; for (let i = 0; i < at.leg; i++) before += c.route!.legs[i].min
    const f = l.min ? Math.min(1, (c.progress - before) / l.min) : 1; if (f >= 0.999) return null
    const cut = Math.min(l.pts.length - 1, Math.max(1, Math.ceil(f * (l.pts.length - 1)) || 1))
    return { ...l, pts: [at.pos, ...l.pts.slice(cut)], min: l.min * (1 - f) }
  }
  private ask(c: Case, id: string, state: AskState = 'asked') {
    c.asks.push({ id, state, seen: false, at: this.clock, answeredAt: null, reason: null, doctor: null, ready: false, person: false })
    this.onLog({ event: state, case: c.code, hospital: id, need: c.need })
  }
  /** Nobody may drive to a hospital that does not know. One that refused is told the ambulance is coming anyway. */
  private tell(c: Case, id: string, state?: 'notified') {
    c.queue = c.queue.filter(q => q !== id); const a = c.asks.find(x => x.id === id); if (!a) return this.ask(c, id, state ?? 'asked')
    if (!state && [...OPEN, 'accepted', 'notified'].includes(a.state)) return
    const next = state ?? (a.state === 'released' ? 'asked' : 'notified'); Object.assign(a, { refused: a.refused || a.state === 'no' || a.state === 'silent', state: next, at: this.clock, answeredAt: null, reason: null, doctor: null, ready: false, seen: false, person: false }); this.onLog({ event: next, case: c.code, hospital: id, need: c.need })
  }
  /** After a confirmed hospital drops out: earlier yeses first, then everyone not asked yet. */
  private requeue(c: Case) {
    const order = this.ranking(c).map(r => r.id), again = c.asks.filter(x => x.state === 'released' && order.includes(x.id)).sort((x, y) => Number(!!y.doctor) - Number(!!x.doctor)).map(x => x.id)
    c.queue = [...again, ...order.filter(id => !c.asks.some(x => x.id === id))]
  }
  private live(c: Case) { c.expiresAt = Math.max(c.expiresAt, this.clock + P.caseLifeMin) }
  private fill(c: Case) {
    if (c.outcome || c.confirmed || c.asks.some(a => a.state === 'accepted')) return
    while (c.queue.length && c.asks.filter(a => OPEN.includes(a.state)).length < P.lines) {
      const id = c.queue.shift()!; const old = c.asks.find(a => a.id === id)
      if (old) { if (old.state === 'released') this.tell(c, id); continue }
      this.ask(c, id)
    }
  }
  /**
   * Where to drive while nobody has said yes: the best place that has not refused, but never far past the nearest on a guess.
   * If every place in reach has refused, the nearest one that can treat this. A closed door nearby beats a closed door far away.
   */
  private bestGuess(c: Case) {
    const list = this.ranking(c), refused = (id: string) => c.asks.some(a => a.id === id && ['no', 'silent'].includes(a.state))
    return list.find(r => !r.beyondCap && !refused(r.id)) ?? [...list].sort((a, b) => a.drive - b.drive)[0]
  }
  private redirect(c: Case, why: string) {
    // A crew that chose this door itself is warned, never turned round by the system.
    if (c.confirmed || c.arrived || !this.isMoving(c) || c.chosen === c.heading) return
    const to = this.bestGuess(c); if (to && to.id !== c.heading) { this.tell(c, to.id); this.steer(c, to.id); this.say(c, `${why}. Now going to ${to.name}`, 'no') }
  }
  isMoving(c: Case) { return !!c.route && (c.kind === 'ambulance' || !!c.confirmed || c.departed || c.round > 1 || c.asks.some(a => a.state === 'notified')) }
  /** Everybody has been asked and nobody can take the patient. */
  allRefused(c: Case) { return !c.confirmed && !c.queue.length && c.asks.length > 0 && c.asks.every(a => a.state === 'no' || a.state === 'silent' || (a.refused && a.state === 'notified')) }
  private startRound(c: Case, first: string[] = []) {
    c.round++; c.asks = []; c.confirmed = null; c.chosen = null; c.lastResort = false; this.live(c)
    const order = this.ranking(c).map(r => r.id); c.queue = [...first.filter(id => order.includes(id)), ...order.filter(id => !first.includes(id))]
    if (!c.queue.length) return refuse('No hospital in this city pack can treat this')
    if (c.kind === 'ambulance' || c.round > 1) this.steer(c, c.queue[0])
    this.fill(c); this.say(c, `Asked ${c.asks.map(a => this.hospital(a.id).name).join(', ')}`, 'wait')
  }
  private settle(c: Case, a: Ask, state: AskState, extra: Partial<Ask> = {}) {
    Object.assign(a, extra, { state, answeredAt: this.clock }); const name = this.hospital(a.id).name, min = this.clock - a.at
    this.onLog({ event: state, case: c.code, hospital: a.id, need: c.need, minutes: Math.round(min * 10) / 10, reason: a.reason })
    if (state === 'no') { this.noAt.set(a.id + c.need, this.clock); this.say(c, `${name} said no: ${a.reason}`, 'no') }
    if (state === 'silent') this.say(c, `${name} did not answer`, 'no')
    if (state === 'accepted') this.say(c, `${a.doctor} at ${name} accepted`, 'yes')
    // A refusal ahead means turning. Silence does not: that hospital may still be the best door.
    if (state === 'no' && c.heading === a.id) this.redirect(c, `${name} said no`)
  }
  /** Write this round into each hospital's record. A promise is judged only for the hospital the patient reached. */
  private remember(c: Case, reached: string | null, treated: boolean | null) {
    for (const a of c.asks) {
      const said: Answer['answer'] | null = a.doctor ? 'yes' : a.state === 'no' ? 'no' : a.state === 'silent' ? 'silent' : null
      const kept = said === 'yes' && a.id === reached ? treated : null
      const answer = said ?? (a.id === reached && treated === false ? 'no' : null); if (!answer) continue
      const minutes = answer === 'silent' || a.answeredAt === null ? null : Math.max(0, Math.round((a.answeredAt - a.at) * 10) / 10)
      this.learn(a.id, { daysAgo: 0, answer, minutes, kept }); this.onLog({ event: 'result', case: c.code, hospital: a.id, need: c.need, answer, minutes, kept })
    }
  }
  learn(id: string, a: Answer) { const h = this.hospitals.find(x => x.id === id); if (h) h.history = [a, ...h.history].slice(0, 200) }

  run<N extends Name>(name: N, arg: Command[N]): unknown { return (this.commands[name] as (a: Command[N]) => unknown)(arg) }
  private commands: { [N in Name]: (a: Command[N]) => unknown } = {
    create: a => {
      if (!Object.hasOwn(NEEDS, a.need)) refuse('Choose what the patient needs')
      if (!['Child', 'Adult', 'Older adult'].includes(a.age)) refuse('Choose an age group')
      if (!['ambulance', 'transfer'].includes(a.kind)) refuse('Choose ambulance or transfer')
      const place = this.city.places.find(p => p.id === a.place) ?? (refuse('Choose where the patient is') as never)
      if (a.kind === 'transfer' && a.stable !== true) refuse('Start stabilising care before asking for a transfer')
      if (this.cases.filter(c => !c.outcome).length >= 12) refuse('Too many open cases in this demo')
      const c: Case = { code: 'J-' + this.id(4), family: this.id(10), kind: a.kind, need: a.need, age: a.age, place: place.label, createdAt: this.clock, expiresAt: this.clock + P.caseLifeMin, round: 0, asks: [], queue: [], tried: [], confirmed: null, heading: null, route: null, routeId: 0, arcs: [], prefix: 0, progress: 0, node: this.roads.nearest(place.lat, place.lng), arrived: false, departed: false, chosen: null, lastResort: false, outcome: null, note: {}, events: [] }
      this.startRound(c); this.cases.unshift(c); return { code: c.code }
    },
    confirm: ({ code, hospital }) => {
      const c = this.case(code); this.mustBeOpen(c); if (c.confirmed) refuse('A hospital is already confirmed')
      const a = c.asks.find(x => x.id === hospital); if (!a || a.state !== 'accepted') return refuse('Only a hospital whose doctor accepted can be confirmed')
      c.confirmed = hospital; c.queue = []; c.chosen = null; this.live(c)
      for (const x of c.asks) if (x !== a && [...OPEN, 'accepted', 'notified'].includes(x.state)) { x.state = 'released'; this.onLog({ event: 'released', case: code, hospital: x.id }) }
      if (c.heading !== hospital) this.steer(c, hospital)
      this.onLog({ event: 'confirmed', case: code, hospital }); this.say(c, `${this.hospital(hospital).name} confirmed. The others were released`, 'yes')
    },
    head: ({ code, hospital }) => {
      const c = this.case(code); this.mustBeOpen(c); const h = this.hospital(hospital)
      if (!h.can.includes(c.need)) refuse('This hospital cannot treat this'); if (c.tried.includes(hospital)) refuse('The patient was already turned away there')
      const a = c.asks.find(x => x.id === hospital); if (a?.state === 'accepted') return this.commands.confirm({ code, hospital })
      if (c.confirmed && c.confirmed !== hospital) { const old = c.asks.find(x => x.id === c.confirmed); if (old) old.state = 'released'; const left = c.confirmed; c.confirmed = null; this.requeue(c); c.queue = c.queue.filter(id => id !== left) }
      if (c.confirmed !== hospital) this.tell(c, hospital, 'notified'); c.chosen = hospital; this.live(c); this.fill(c)
      if (c.heading !== hospital) this.steer(c, hospital); this.say(c, `Crew chose ${h.name}. It has been told you are coming`)
    },
    note: ({ code, note }) => {
      const c = this.case(code); this.mustBeOpen(c); if (!note || typeof note !== 'object') refuse('Nothing to send')
      const clean: Note = {}
      for (const k of Object.keys(NOTE_OPTIONS) as (keyof Note)[]) { const v = note[k]; if (v === undefined) continue; if (!NOTE_OPTIONS[k].options.includes(v)) refuse('Choose one of the listed facts'); clean[k] = v }
      c.note = clean; const a = c.asks.find(x => x.id === c.confirmed); if (a) a.ready = false
    },
    outcome: ({ code, treated, hospital, round }) => {
      const c = this.case(code); this.mustBeOpen(c); if (typeof treated !== 'boolean') refuse('Say treated or turned away'); if (!c.arrived || !c.heading) refuse('The ambulance has not arrived yet')
      // A message delayed by a tunnel must not be booked against the wrong door.
      if ((hospital !== undefined && hospital !== c.heading) || (round !== undefined && round !== c.round)) refuse('This was about an earlier hospital and was not recorded')
      const at = c.heading!, name = this.hospital(at).name, left = this.hospitals.filter(h => h.can.includes(c.need) && h.id !== at)
      if (!treated && !left.length) refuse('No other hospital in this city pack can treat this. Call 108')
      if (treated) { this.remember(c, at, true); const r = this.hospital(at).report; if (r && r.beds > 0) r.beds--; c.outcome = 'treated'; c.expiresAt = this.clock + P.afterOutcomeMin; this.say(c, `Treated at ${name}`, 'yes'); return }
      const standby = c.asks.filter(a => a.doctor && a.id !== at).map(a => a.id); this.remember(c, at, false); this.noAt.set(at + c.need, this.clock); c.tried.push(at); if (left.every(h => c.tried.includes(h.id))) { c.tried = [at]; this.say(c, 'Every hospital has turned the patient away. Asking all of them again', 'no') } c.node = this.reach.nodes[at]; c.progress = 0; c.route = null
      this.say(c, `Turned away at ${name}. Asking again now`, 'no'); this.startRound(c, standby)
    },
    cancel: ({ code }) => { const c = this.case(code); this.mustBeOpen(c); this.remember(c, null, null); c.outcome = 'closed'; c.expiresAt = this.clock + P.afterOutcomeMin; for (const a of c.asks) if ([...OPEN, 'accepted', 'notified'].includes(a.state)) a.state = 'released'; this.say(c, 'Case closed by the crew') },
    seen: ({ hospital }) => { this.hospital(hospital); for (const c of this.cases) if (!c.outcome) for (const a of c.asks) if (a.id === hospital) a.seen = true },
    answer: ({ hospital, code, say, reason, doctor }) => {
      const c = this.case(code); this.mustBeOpen(c); const a = c.asks.find(x => x.id === hospital)
      if (a && say === 'withdraw' && a.state === 'accepted') {
        // Said before arrival, a change of mind is an honest no, not a broken promise.
        if (!REASONS.includes(reason ?? '')) refuse('Choose a reason'); if (c.arrived && c.confirmed === hospital) refuse('The ambulance is already at your door')
        const was = c.confirmed === hospital; a.doctor = null; a.ready = false; if (was) c.confirmed = null
        c.lastResort = false; this.settle(c, a, 'no', { reason: reason! }); if (was) this.requeue(c); this.fill(c); return
      }
      // A mistaken "no" can be taken back while the crew is still choosing.
      if (a && say === 'possible' && a.state === 'no' && !c.confirmed && !c.arrived) { Object.assign(a, { state: 'possible', reason: null, answeredAt: null, at: this.clock, person: true }); this.noAt.delete(hospital + c.need); this.say(c, `${this.hospital(hospital).name} may be able to take the patient after all`, 'wait'); return }
      if (!a || ![...OPEN, 'notified'].includes(a.state)) return refuse('This request is closed'); a.seen = true; a.person = true
      if (say === 'possible') { if (a.state !== 'notified') a.state = 'possible' }
      else if (say === 'no') { if (!REASONS.includes(reason ?? '')) refuse('Choose a reason'); this.settle(c, a, 'no', { reason: reason! }) }
      else if (say === 'accept') {
        if (a.state === 'asked') refuse('Answer "Maybe, call the doctor" first'); const d = String(doctor ?? '').replace(/[^\p{L}\p{M}.' -]/gu, '').trim().slice(0, 40)
        if (d.length < 2) refuse('The duty doctor must give a name'); this.settle(c, a, 'accepted', { doctor: /^dr\b/i.test(d) ? d : 'Dr ' + d })
      } else refuse('Unknown answer')
      this.fill(c)
    },
    ready: ({ hospital, code }) => { const c = this.case(code); this.mustBeOpen(c); if (c.confirmed !== hospital) refuse('This case is not coming to you'); c.asks.find(a => a.id === hospital)!.ready = true; this.say(c, `${this.hospital(hospital).name}: team is ready`, 'yes') },
    report: ({ hospital, beds, doctorOn }) => { const h = this.hospital(hospital); if (!Number.isInteger(beds) || beds < 0 || beds > 50 || typeof doctorOn !== 'boolean') refuse('Beds must be a whole number from 0 to 50'); h.report = { beds, doctorOn, ageMin: 0 }; for (const k of [...this.noAt.keys()]) if (beds > 0 && doctorOn && k.startsWith(hospital)) this.noAt.delete(k); this.onLog({ event: 'report', case: '-', hospital }) },
    conditions: ({ hour, rain }) => {
      if (hour !== undefined && (!Number.isInteger(hour) || hour < 0 || hour > 23)) refuse('Hour must be 0 to 23'); if (rain !== undefined && typeof rain !== 'boolean') refuse('Rain is on or off')
      this.conditions = { hour: hour ?? this.conditions.hour, rain: rain ?? this.conditions.rain }
      for (const c of this.cases) if (!c.outcome && c.heading && !c.arrived) this.steer(c, c.heading)
    },
    staleReports: ({ minutes }) => { if (!Number.isFinite(minutes) || minutes < 0 || minutes > 600) refuse('Minutes must be 0 to 600'); for (const h of this.hospitals) if (h.report) h.report.ageMin += minutes },
    reset: () => { this.cases = []; this.clock = 0; this.noAt.clear(); this.hospitals = structuredClone(this.city.hospitals); this.conditions = { hour: 18, rain: false } },
  }
  private mustBeOpen(c: Case) { if (c.outcome) refuse('This case has ended') }
  /** Re-planning starts from the next junction ahead. */
  private advanceNode(c: Case) { if (!c.route || c.arrived) return; const at = along(c.route, c.progress); if (at.leg >= 0) c.node = c.route.legs[at.leg].to }

  tick(minutes: number) {
    if (!(minutes > 0)) return; this.clock += minutes
    for (const h of this.hospitals) if (h.report) h.report.ageMin += minutes
    for (const c of this.cases) {
      if (c.outcome) continue
      if (!c.arrived && c.route && this.isMoving(c)) {
        c.departed = true; c.progress = Math.min(c.route.minutes, c.progress + minutes); this.advanceNode(c)
        if (c.progress >= c.route.minutes - 1e-9) { c.arrived = true; c.node = this.reach.nodes[c.heading!]; this.say(c, `Arrived at ${this.hospital(c.heading!).name}`) }
      }
      for (const a of c.asks) {
        if (!OPEN.includes(a.state)) continue; const waited = this.clock - a.at
        if (this.present.has(a.id) || a.person) { if (waited >= P.answerMin * 3) this.settle(c, a, 'silent'); continue }
        const r = this.standIn(a.id, c); a.seen = r.answer !== 'silent'
        if (r.answer === 'yes') { if (waited >= r.minutes) this.settle(c, a, 'accepted', { doctor: 'Dr on duty (stand-in)' }); else if (waited >= r.minutes / 2) a.state = 'possible' }
        else if (r.answer === 'no' && waited >= r.minutes) this.settle(c, a, 'no', { reason: r.reason ?? 'No bed free' })
        else if (waited >= P.answerMin) this.settle(c, a, 'silent')
      }
      this.fill(c); if (this.allRefused(c) && !c.lastResort) { c.lastResort = true; this.redirect(c, 'Every hospital has refused or not answered') }
      const mine = c.asks.find(a => a.id === c.confirmed); if (mine && !mine.ready && !this.present.has(mine.id) && this.clock - (mine.answeredAt ?? 0) > 3) mine.ready = true
    }
    // Expired cases are dropped whole: age group, place and notes go with them.
    this.cases = this.cases.filter(c => this.clock < c.expiresAt)
  }
  /** Answers for a hospital when nobody is holding its phone. */
  private standIn(id: string, c: Case): Hospital['manner'] {
    const h = this.hospital(id), free = h.report ? h.report.beds - (this.inbound(c)[id] ?? 0) : 1
    if (h.manner.answer === 'yes' && free <= 0) return { ...h.manner, answer: 'no', reason: 'No bed free' }
    if (h.manner.answer === 'yes' && h.report && !h.report.doctorOn) return { ...h.manner, answer: 'no', reason: 'Specialist not on duty' }
    return h.manner
  }

  // ---- What each person may see ----
  private askView(c: Case, a: Ask) { const h = this.hospital(a.id); return { ...a, name: h.name, area: h.area, drive: this.reach.minutes(c.node, a.id, this.conditions), person: this.present.has(a.id), waited: (a.answeredAt ?? this.clock) - a.at } }
  eta(c: Case) { return c.route ? Math.max(0, c.route.minutes - c.progress) : c.heading ? this.reach.minutes(c.node, c.heading, this.conditions) : null }
  crewView(code: string) {
    const c = this.case(code), list = this.ranking(c), at = c.route ? along(c.route, c.progress) : null
    return { code: c.code, family: c.family, kind: c.kind, need: c.need, age: c.age, place: c.place, moving: this.isMoving(c), allRefused: this.allRefused(c), chosen: c.chosen, round: c.round, createdAt: c.createdAt, expiresAt: c.expiresAt, clock: this.clock, confirmed: c.confirmed, heading: c.heading, arrived: c.arrived, outcome: c.outcome, note: c.note, events: c.events, tried: c.tried,
      asks: c.asks.map(a => this.askView(c, a)), ranking: list, advice: this.advice(c, list), eta: this.eta(c), progress: c.progress, routeId: c.routeId, routeMin: c.route?.minutes ?? 0, km: c.route?.km ?? 0, tunnels: c.route?.tunnels ?? 0, flooded: c.route?.flooded ?? [],
      legs: c.route?.legs.map(({ pts, min, flooded, tunnel }) => ({ pts, min, flooded, tunnel })) ?? [], pos: at && at.leg >= 0 ? at.pos : [this.roads.lat[c.node], this.roads.lng[c.node]] as [number, number], conditions: this.conditions }
  }
  hospitalView(id: string) {
    const h = this.hospital(id), t = track(h.history)
    // Oldest first, so a new request never moves the buttons of the one being answered.
    const mine = this.cases.filter(c => c.asks.some(a => a.id === id)).reverse().map(c => {
      const a = c.asks.find(x => x.id === id)!, coming = c.confirmed === id || (c.heading === id && a.state === 'notified')
      // Before the crew confirms, a hospital sees need, age group and drive time. Facts about care follow only to the confirmed one.
      return { code: c.code, need: c.need, age: c.age, canUndo: a.state === 'no' && !c.confirmed && !c.arrived && !c.outcome, confirmed: c.confirmed === id, state: a.state, seen: a.seen, reason: a.reason, doctor: a.doctor, ready: a.ready, coming, ended: !!c.outcome, arrived: coming && c.arrived, waited: (a.answeredAt ?? this.clock) - a.at, drive: coming ? this.eta(c)! : this.reach.minutes(c.node, id, this.conditions), note: coming ? c.note : null, treated: coming && c.outcome === 'treated' }
    })
    return { id, name: h.name, area: h.area, can: h.can, report: h.report, record: t, inbound: mine.filter(m => m.coming && !m.ended).length, cases: mine, clock: this.clock }
  }
  /** For relatives: where and when. Nothing medical. */
  familyView(token: string) {
    const c = this.cases.find(x => x.family === token); if (!c) return null
    const h = c.confirmed ? this.hospital(c.confirmed) : null
    return { state: c.outcome === 'treated' ? 'in-care' : c.outcome === 'closed' ? 'closed' : c.arrived ? 'arrived' : h ? 'on-the-way' : 'finding', hospital: h?.name ?? null, area: h?.area ?? null, eta: h && !c.arrived ? this.eta(c) : null, changed: c.round > 1 }
  }
  controlView() {
    return { clock: this.clock, conditions: this.conditions, cases: this.cases.map(c => ({ code: c.code, need: c.need, kind: c.kind, confirmed: c.confirmed, heading: c.heading, eta: this.eta(c), outcome: c.outcome, arrived: c.arrived, asks: c.asks.map(a => ({ id: a.id, state: a.state })) })),
      hospitals: this.hospitals.map(h => { const t = track(h.history); return { id: h.id, name: h.name, area: h.area, lat: h.lat, lng: h.lng, can: h.can, report: h.report, person: this.present.has(h.id), asked: t.asked, yes: t.yes, kept: t.keptCount, arrivals: t.arrivals, avgMin: t.avgMin } }) }
  }
}
export type CrewView = ReturnType<Network['crewView']>
export type HospitalView = ReturnType<Network['hospitalView']>
export type FamilyView = NonNullable<ReturnType<Network['familyView']>>
export type ControlView = ReturnType<Network['controlView']>
