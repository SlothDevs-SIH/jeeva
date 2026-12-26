import type { Answer, Hospital, Need } from './types.ts'
import { P } from './params.ts'
import { track } from './score.ts'
import { NEED_IDS } from './needs.ts'

/**
 * Acceptance prediction: will this hospital say yes to this ask? Pure TS, no clock, randomness injected.
 * It only ever estimates a chance that feeds the same expected-minutes formula; it never diagnoses and never picks the hospital.
 * The rule in score.ts stays the fallback, and a model is used only if it beats the rule on later, unseen data.
 */

/** One past ask, as the server's append-only log would hold it. `at` is ms since epoch, supplied by the caller. */
export interface AskRecord {
  at: number; hospital: string; need: Need; hour: number; weekday: number
  answer: 'yes' | 'no' | 'silent'; kept: boolean | null; answerMin: number | null; openAsks: number; driveMin: number
}
/** What is known at the moment of asking: the record minus its outcome. */
export type AskContext = Pick<AskRecord, 'at' | 'hospital' | 'need' | 'hour' | 'weekday' | 'openAsks' | 'driveMin'>

const DAY = 86_400_000, MIN = 60_000
const SINCE_NO_CAP = 7 * 24 * 60 // a refusal a week ago says nothing more than one a month ago
export const FEATURES = [...NEED_IDS.map(n => `need_${n}`), 'night', 'hour_sin', 'hour_cos', 'weekend', 'yes_7d', 'yes_30d', 'log_asks_30d', 'answer_min', 'log_min_since_no', 'open_asks', 'drive_min'] as const

/** Same prior as the rule (0.8 yes in 2 asks), so a hospital with no past starts where the rule starts. */
const rate = (yes: number, n: number) => (P.priorYes * P.priorN + yes) / (P.priorN + n)
const median = (a: number[]) => { if (!a.length) return P.answerMedian; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }

/**
 * Feature row for one ask, using ONLY records strictly earlier than the ask, at the same hospital.
 * Hospital identity is not one-hot coded: its own recent rates stand for it, so a new hospital needs no retraining.
 */
export function featureRow(past: AskRecord[], ask: AskContext): number[] {
  let y7 = 0, n7 = 0, y30 = 0, n30 = 0, lastNo = -Infinity; const mins: number[] = []
  for (const r of past) {
    if (r.hospital !== ask.hospital || r.at >= ask.at) continue // the leakage guard: the future and the present are invisible
    const age = ask.at - r.at
    if (r.answer === 'no' && r.at > lastNo) lastNo = r.at
    if (age > 30 * DAY) continue
    n30++; if (r.answer === 'yes') y30++
    if (age <= 7 * DAY) { n7++; if (r.answer === 'yes') y7++ }
    if (r.answer !== 'silent' && r.answerMin !== null) mins.push(r.answerMin)
  }
  const since = Math.min(SINCE_NO_CAP, lastNo === -Infinity ? SINCE_NO_CAP : (ask.at - lastNo) / MIN), a = (ask.hour / 24) * 2 * Math.PI
  return [...NEED_IDS.map(n => +(n === ask.need)), +(ask.hour >= 22 || ask.hour < 6), Math.sin(a), Math.cos(a), +(ask.weekday === 0 || ask.weekday === 6),
    rate(y7, n7), rate(y30, n30), Math.log1p(n30), median(mins), Math.log1p(since), ask.openAsks, ask.driveMin]
}

/** Point-in-time features for every record, in the given order. Each hospital's records are scanned only backwards in time. */
export function featurize(records: AskRecord[]): number[][] {
  const by = new Map<string, AskRecord[]>()
  for (const r of records) { let l = by.get(r.hospital); if (!l) by.set(r.hospital, (l = [])); l.push(r) }
  for (const l of by.values()) l.sort((a, b) => a.at - b.at)
  return records.map(r => { const l = by.get(r.hospital)!; let hi = 0, top = l.length; while (hi < top) { const m = (hi + top) >> 1; if (l[m].at < r.at) hi = m + 1; else top = m } let lo = hi; while (lo > 0 && r.at - l[lo - 1].at <= 60 * DAY) lo--; return featureRow(l.slice(lo, hi).concat(lastNoBefore(l, lo)), r) })
}
// minutes-since-refusal looks further back than the 30-day window, so carry the last earlier refusal along
const lastNoBefore = (l: AskRecord[], lo: number) => { for (let i = lo - 1; i >= 0; i--) if (l[i].answer === 'no') return [l[i]]; return [] }
export const label = (r: AskRecord) => +(r.answer === 'yes')

/** The rule's chance of yes (score.ts track(), reused), from the same point-in-time past. This is the baseline to beat. */
export function ruleP(past: AskRecord[], ask: AskContext): number {
  const history: Answer[] = []
  for (const r of past) if (r.hospital === ask.hospital && r.at < ask.at) history.push({ daysAgo: (ask.at - r.at) / DAY, answer: r.answer, minutes: r.answerMin, kept: r.kept })
  return track(history).yes
}
export function ruleAll(records: AskRecord[]): number[] {
  const by = new Map<string, AskRecord[]>(); for (const r of records) { let l = by.get(r.hospital); if (!l) by.set(r.hospital, (l = [])); l.push(r) }
  return records.map(r => ruleP(by.get(r.hospital)!, r))
}

// ---------- models ----------
export interface LogisticModel { kind: 'logistic'; features: string[]; mean: number[]; sd: number[]; w: number[]; b: number }
export interface Stump { f: number; thr: number; left: number; right: number }
export interface StumpsModel { kind: 'stumps'; features: string[]; base: number; stumps: Stump[] }
export type Model = LogisticModel | StumpsModel
const sig = (z: number) => 1 / (1 + Math.exp(-z))
const logit = (p: number) => Math.log(p / (1 - p))

/** Full-batch gradient descent with L2 on the weights (not the bias). No randomness, so the same data gives the same model. */
export function trainLogistic(X: number[][], y: number[], o: { l2?: number; lr?: number; epochs?: number } = {}): LogisticModel {
  const { l2 = 1e-3, lr = 0.5, epochs = 500 } = o, n = X.length, k = X[0]?.length ?? 0
  const mean = Array.from({ length: k }, (_, j) => X.reduce((s, x) => s + x[j], 0) / n)
  const sd = mean.map((m, j) => Math.sqrt(X.reduce((s, x) => s + (x[j] - m) ** 2, 0) / n) || 1)
  const Z = X.map(x => x.map((v, j) => (v - mean[j]) / sd[j]))
  const w = Array(k).fill(0), base = y.reduce((a, b) => a + b, 0) / n; let b = logit(Math.min(0.99, Math.max(0.01, base)))
  const g = Array(k).fill(0)
  for (let e = 0; e < epochs; e++) {
    g.fill(0); let gb = 0
    for (let i = 0; i < n; i++) { let z = b; const zi = Z[i]; for (let j = 0; j < k; j++) z += w[j] * zi[j]; const d = sig(z) - y[i]; gb += d; for (let j = 0; j < k; j++) g[j] += d * zi[j] }
    for (let j = 0; j < k; j++) w[j] -= lr * (g[j] / n + l2 * w[j])
    b -= lr * gb / n
  }
  return { kind: 'logistic', features: [...FEATURES], mean, sd, w, b }
}

/**
 * "LightGBM-style": boosted depth-1 trees on log-loss with Newton leaf values. Each stump fits what the earlier ones got wrong.
 * Cut points are feature quantiles, like LightGBM's histogram bins. Deterministic.
 */
export function trainStumps(X: number[][], y: number[], o: { rounds?: number; lr?: number; bins?: number; lambda?: number } = {}): StumpsModel {
  const { rounds = 120, lr = 0.1, bins = 16, lambda = 1 } = o, n = X.length, k = X[0]?.length ?? 0
  const cuts = Array.from({ length: k }, (_, j) => { const s = X.map(x => x[j]).sort((a, b) => a - b); return [...new Set(Array.from({ length: bins - 1 }, (_, q) => s[Math.floor(((q + 1) / bins) * (n - 1))]))] })
  const bin = X.map(x => x.map((v, j) => { let b = 0; while (b < cuts[j].length && v > cuts[j][b]) b++; return b })) // bin b means cuts[b-1] < v <= cuts[b]
  const p0 = Math.min(0.99, Math.max(0.01, y.reduce((a, b) => a + b, 0) / n)), base = logit(p0), F = Array(n).fill(base), stumps: Stump[] = []
  for (let r = 0; r < rounds; r++) {
    const g = F.map((f, i) => sig(f) - y[i]), h = F.map(f => { const p = sig(f); return Math.max(1e-6, p * (1 - p)) })
    const G = g.reduce((a, b) => a + b, 0), H = h.reduce((a, b) => a + b, 0)
    let best: Stump | null = null, gain = 1e-9
    for (let j = 0; j < k; j++) {
      const c = cuts[j], gs = Array(c.length + 1).fill(0), hs = Array(c.length + 1).fill(0)
      for (let i = 0; i < n; i++) { gs[bin[i][j]] += g[i]; hs[bin[i][j]] += h[i] }
      let gl = 0, hl = 0
      for (let b = 0; b < c.length; b++) {
        gl += gs[b]; hl += hs[b]; const gr = G - gl, hr = H - hl
        const v = gl * gl / (hl + lambda) + gr * gr / (hr + lambda) - G * G / (H + lambda)
        if (v > gain) { gain = v; best = { f: j, thr: c[b], left: -lr * gl / (hl + lambda), right: -lr * gr / (hr + lambda) } }
      }
    }
    if (!best) break
    stumps.push(best); for (let i = 0; i < n; i++) F[i] += X[i][best.f] <= best.thr ? best.left : best.right
  }
  return { kind: 'stumps', features: [...FEATURES], base, stumps }
}

export function score(m: Model, x: number[]): number {
  if (m.kind === 'logistic') { let z = m.b; for (let j = 0; j < m.w.length; j++) z += m.w[j] * (x[j] - m.mean[j]) / m.sd[j]; return z }
  let z = m.base; for (const s of m.stumps) z += x[s.f] <= s.thr ? s.left : s.right; return z
}
export const predict = (m: Model, x: number[]) => sig(score(m, x))

/**
 * Which inputs moved this prediction, in log-odds. For logistic regression, weight x standardised value is exactly the SHAP value
 * (against the training mean). For stumps the model is additive per feature, so each feature's summed leaves are exact too.
 * bias + sum of contributions = logit of the prediction.
 */
export function explain(m: Model, x: number[]): { bias: number; logit: number; p: number; parts: { feature: string; value: number; contribution: number }[] } {
  const c = Array(m.features.length).fill(0); let bias: number
  if (m.kind === 'logistic') { bias = m.b; for (let j = 0; j < m.w.length; j++) c[j] = m.w[j] * (x[j] - m.mean[j]) / m.sd[j] } else { bias = m.base; for (const s of m.stumps) c[s.f] += x[s.f] <= s.thr ? s.left : s.right }
  const z = score(m, x)
  return { bias, logit: z, p: sig(z), parts: m.features.map((f, j) => ({ feature: f, value: x[j], contribution: c[j] })).sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution)) }
}

// ---------- metrics ----------
const clip = (p: number) => Math.min(1 - 1e-12, Math.max(1e-12, p))
export const brier = (p: number[], y: number[]) => p.reduce((s, v, i) => s + (v - y[i]) ** 2, 0) / p.length
export const logLoss = (p: number[], y: number[]) => -p.reduce((s, v, i) => s + (y[i] ? Math.log(clip(v)) : Math.log(1 - clip(v))), 0) / p.length
/** Chance a random yes is scored above a random no (ties count half), via average ranks. */
export function auc(p: number[], y: number[]): number {
  const o = p.map((v, i) => [v, y[i]]).sort((a, b) => a[0] - b[0]); let pos = 0, sum = 0
  for (let i = 0; i < o.length;) { let j = i; while (j < o.length && o[j][0] === o[i][0]) j++; const r = (i + j + 1) / 2; for (let t = i; t < j; t++) if (o[t][1]) { pos++; sum += r } i = j }
  const neg = o.length - pos; return pos && neg ? (sum - pos * (pos + 1) / 2) / (pos * neg) : 0.5
}
export interface Bin { lo: number; hi: number; n: number; meanP: number; rate: number }
/** Of all predictions near 70%, did about 70% happen? Equal-width bins; empty bins are kept so the chart has every slot. */
export function calibration(p: number[], y: number[], bins = 10): Bin[] {
  const out = Array.from({ length: bins }, (_, b) => ({ lo: b / bins, hi: (b + 1) / bins, n: 0, meanP: 0, rate: 0 }))
  p.forEach((v, i) => { const b = out[Math.min(bins - 1, Math.floor(v * bins))]; b.n++; b.meanP += v; b.rate += y[i] })
  for (const b of out) if (b.n) { b.meanP /= b.n; b.rate /= b.n }
  return out
}
export interface Metrics { n: number; brier: number; logLoss: number; auc: number; calibration: Bin[] }
export const metrics = (p: number[], y: number[]): Metrics => ({ n: p.length, brier: brier(p, y), logLoss: logLoss(p, y), auc: auc(p, y), calibration: calibration(p, y) })

// ---------- evaluation ----------
export interface EvalReport { kind: Model['kind']; trainN: number; testN: number; splitAt: number; model: Metrics; baseline: Metrics; beatsBaseline: boolean; trained: Model }
export function fit(kind: Model['kind'], X: number[][], y: number[]): Model { return kind === 'logistic' ? trainLogistic(X, y) : trainStumps(X, y) }
/**
 * Time-based split: train on the earliest share, test on everything later. Features are point-in-time throughout,
 * so a test row may use earlier test rows as history, exactly as it would live, but never its own outcome.
 */
export function evaluate(records: AskRecord[], o: { kind?: Model['kind']; trainShare?: number } = {}): EvalReport {
  const { kind = 'logistic', trainShare = 0.7 } = o, rs = [...records].sort((a, b) => a.at - b.at)
  const X = featurize(rs), y = rs.map(label), rule = ruleAll(rs)
  let cut = Math.floor(rs.length * trainShare); while (cut < rs.length && cut > 0 && rs[cut].at === rs[cut - 1].at) cut++ // never split one moment in two
  const trained = fit(kind, X.slice(0, cut), y.slice(0, cut)), tx = X.slice(cut), ty = y.slice(cut)
  const model = metrics(tx.map(x => predict(trained, x)), ty), baseline = metrics(rule.slice(cut), ty)
  return { kind, trainN: cut, testN: rs.length - cut, splitAt: rs[cut]?.at ?? Infinity, model, baseline, beatsBaseline: model.brier < baseline.brier, trained }
}

// ---------- registry, guard, shadow ----------
export interface ModelCard { version: string; trainedAt: number; kind: Model['kind']; metrics: { model: Metrics; baseline: Metrics; testN: number }; model: Model }
/** Plain JSON so it can sit in a file next to the log. `live` is a stack: rollback pops back to the version before. */
export interface Registry { cards: ModelCard[]; live: string[] }
export const emptyRegistry = (): Registry => ({ cards: [], live: [] })
export const card = (version: string, trainedAt: number, r: EvalReport): ModelCard => ({ version, trainedAt, kind: r.kind, metrics: { model: r.model, baseline: r.baseline, testN: r.testN }, model: r.trained })
export function register(reg: Registry, c: ModelCard): Registry {
  if (reg.cards.some(x => x.version === c.version)) throw new Error(`version ${c.version} already registered`)
  return { ...reg, cards: [...reg.cards, c] }
}
/** The guard: a model goes live only if it beat the rule's Brier score on held-out later data. */
export const beats = (c: ModelCard) => c.metrics.testN > 0 && c.metrics.model.brier < c.metrics.baseline.brier
export function promote(reg: Registry, version: string): { reg: Registry; ok: boolean; reason: string } {
  const c = reg.cards.find(x => x.version === version)
  if (!c) return { reg, ok: false, reason: 'no such version' }
  if (!beats(c)) return { reg, ok: false, reason: `Brier ${c.metrics.model.brier.toFixed(4)} does not beat the rule's ${c.metrics.baseline.brier.toFixed(4)}` }
  return { reg: { ...reg, live: [...reg.live.filter(v => v !== version), version] }, ok: true, reason: 'live' }
}
export const rollback = (reg: Registry): Registry => ({ ...reg, live: reg.live.slice(0, -1) })
export const liveCard = (reg: Registry) => reg.cards.find(c => c.version === reg.live.at(-1)) ?? null
export const toJSON = (reg: Registry) => JSON.stringify(reg)
export function fromJSON(s: string): Registry {
  const r = JSON.parse(s) as Registry
  if (!Array.isArray(r.cards) || !Array.isArray(r.live)) throw new Error('not a registry')
  for (const c of r.cards) if (c.model?.kind !== 'logistic' && c.model?.kind !== 'stumps') throw new Error(`bad model in ${c.version}`)
  return r
}
/** The chance actually used: the live model if one passed the guard, otherwise the rule. Always says which. */
export function chanceOfYes(reg: Registry, past: AskRecord[], ask: AskContext): { p: number; source: 'model' | 'rule'; version: string | null } {
  const c = liveCard(reg)
  if (!c || !beats(c)) return { p: ruleP(past, ask), source: 'rule', version: null }
  return { p: predict(c.model, featureRow(past, ask)), source: 'model', version: c.version }
}

export interface ShadowRow { at: number; hospital: string; rule: number; model: number; actual: number }
/**
 * Shadow mode: score every ask both ways and log it. Decisions keep using the rule; the model's number is only recorded,
 * so the comparison is on live traffic without risk. Point-in-time throughout.
 */
export function shadowCompare(records: AskRecord[], model: Model, rule: (past: AskRecord[], ask: AskContext) => number = ruleP) {
  const rs = [...records].sort((a, b) => a.at - b.at), X = featurize(rs)
  const by = new Map<string, AskRecord[]>(); for (const r of rs) { let l = by.get(r.hospital); if (!l) by.set(r.hospital, (l = [])); l.push(r) }
  const rows: ShadowRow[] = rs.map((r, i) => ({ at: r.at, hospital: r.hospital, rule: rule(by.get(r.hospital)!, r), model: predict(model, X[i]), actual: label(r) }))
  const y = rows.map(r => r.actual)
  return { rows, rule: metrics(rows.map(r => r.rule), y), model: metrics(rows.map(r => r.model), y), decisionsUsed: 'rule' as const, meanAbsGap: rows.reduce((s, r) => s + Math.abs(r.rule - r.model), 0) / (rows.length || 1) }
}

// ---------- exploration: Thompson sampling ----------
/**
 * OFF BY DEFAULT. Exploring means sometimes asking a less-proven hospital; for a patient that needs medical and ethical
 * approval before any real use. Only the third line ever explores, and capability and the bypass cap are applied before this.
 */
export const THOMPSON_APPROVED = false
const normal = (random: () => number) => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random())
/** Marsaglia and Tsang (2000). Shape < 1 uses the boost Gamma(a) = Gamma(a + 1) x U^(1/a). */
export function gamma(shape: number, random: () => number): number {
  if (shape < 1) return gamma(shape + 1, random) * (1 - random()) ** (1 / shape)
  const d = shape - 1 / 3, c = 1 / Math.sqrt(9 * d)
  for (;;) {
    let x: number, v: number
    do { x = normal(random); v = 1 + c * x } while (v <= 0)
    v = v * v * v; const u = 1 - random()
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v
  }
}
export function beta(a: number, b: number, random: () => number) { const x = gamma(a, random), y = gamma(b, random); return x / (x + y) }
/** Belief about a hospital's yes rate: Beta(0.8 + yeses, 1.2 + noes), the same 0.4-in-2 prior as the rule. */
export const posterior = (yes: number, no: number): [number, number] => [P.priorYes * P.priorN + yes, (1 - P.priorYes) * P.priorN + no]
export interface Arm { id: string; yes: number; no: number }
/** `candidates` arrive in the rule's order. Lines one and two stay the rule's; the third is the highest Beta draw among the rest. */
export function pickThirdLine(candidates: Arm[], random: () => number, o: { enabled?: boolean } = {}): { ids: string[]; explored: boolean; draws: Record<string, number> } {
  const rule = candidates.slice(0, 3).map(c => c.id)
  if (!(o.enabled ?? THOMPSON_APPROVED) || candidates.length <= 3) return { ids: rule, explored: false, draws: {} }
  const draws: Record<string, number> = {}; let best = candidates[2]
  for (const c of candidates.slice(2)) { draws[c.id] = beta(...posterior(c.yes, c.no), random); if (draws[c.id] > draws[best.id]) best = c }
  return { ids: [candidates[0].id, candidates[1].id, best.id], explored: best.id !== candidates[2].id, draws }
}

// ---------- invented history ----------
/**
 * INVENTED DATA for the demo and tests. Nothing here was observed. Each hospital's tendency comes from its `manner` in the city pack;
 * a hidden full/free state that lasts hours makes refusals cluster (why recent rates and time since a refusal carry signal);
 * nights and many open asks lower the chance. Drive time is drawn but has no effect, an honest null feature.
 */
export function syntheticHistory(hospitals: Pick<Hospital, 'id' | 'can' | 'manner'>[], days: number, random: () => number, o: { start?: number; asksPerDay?: number } = {}): AskRecord[] {
  const { start = Date.UTC(2026, 0, 1), asksPerDay = 6 } = o, out: AskRecord[] = []
  for (const h of hospitals) {
    const lean = h.manner.answer === 'yes' ? 1.2 : h.manner.answer === 'no' ? -0.6 : 0.3, quiet = h.manner.answer === 'silent' ? 0.35 : 0.06, keep = h.manner.keeps ? 0.93 : 0.65
    let t = start + random() * DAY / asksPerDay, full = random() < 0.3, flip = t
    while (t < start + days * DAY) {
      while (flip < t) { full = random() < (full ? 0.55 : 0.25); flip += (2 + random() * 10) * 3_600_000 } // state holds for 2 to 12 hours
      const d = new Date(t), hour = d.getUTCHours(), weekday = d.getUTCDay(), need = h.can[Math.floor(random() * h.can.length)]
      const openAsks = Math.floor(-Math.log(1 - random()) * 1.2), driveMin = 4 + random() * 36, night = hour >= 22 || hour < 6
      const z = lean - (full ? 2.2 : 0) - (night ? 0.7 : 0) - 0.35 * openAsks + (need === 'general' ? 0.4 : 0) + (weekday === 0 ? -0.2 : 0)
      const silent = random() < quiet, yes = !silent && random() < sig(z), answerMin = silent ? null : Math.max(0.5, P.answerMedian * Math.exp(0.5 * normal(random)) * (night ? 1.3 : 1))
      out.push({ at: Math.round(t), hospital: h.id, need, hour, weekday, answer: silent ? 'silent' : yes ? 'yes' : 'no', kept: yes ? random() < keep : null, answerMin: answerMin === null ? null : Math.round(answerMin * 10) / 10, openAsks, driveMin: Math.round(driveMin * 10) / 10 })
      t += -Math.log(1 - random()) * DAY / asksPerDay
    }
  }
  return out.sort((a, b) => a.at - b.at || (a.hospital < b.hospital ? -1 : 1))
}
