import { describe, expect, it } from 'vitest'
import { auc, beta, brier, calibration, card, chanceOfYes, emptyRegistry, evaluate, explain, featureRow, featurize, FEATURES, fromJSON, gamma, label, liveCard, logLoss, pickThirdLine, posterior, predict, promote, register, rollback, ruleAll, ruleP, shadowCompare, syntheticHistory, toJSON, trainLogistic, trainStumps, type AskRecord, type ModelCard } from '../src/engine/ml.ts'
import { track } from '../src/engine/score.ts'
import { rng } from '../src/engine/sim.ts'
import { MUMBAI } from '../src/engine/mumbai.ts'

const DAY = 86_400_000
const history = syntheticHistory(MUMBAI.hospitals, 60, rng(3))
const rec = (at: number, answer: AskRecord['answer'], o: Partial<AskRecord> = {}): AskRecord => ({ at, hospital: 'h', need: 'stroke', hour: 12, weekday: 2, answer, kept: answer === 'yes' ? true : null, answerMin: answer === 'silent' ? null : 3, openAsks: 0, driveMin: 10, ...o })

describe('features', () => {
  it('a row has one value per named feature', () => expect(featurize(history.slice(0, 50)).every(r => r.length === FEATURES.length)).toBe(true))
  it('no leakage: changing or dropping every later record leaves earlier rows unchanged', () => {
    const rs = history.slice(0, 600), full = featurize(rs), i = 400
    const tampered = rs.map((r, k) => (k > i ? { ...r, answer: 'no' as const, at: r.at + 1 } : r))
    expect(featurize(tampered)[i]).toEqual(full[i])
    expect(featurize(rs.slice(0, i + 1))[i]).toEqual(full[i])
  })
  it('records at the very same moment are not visible either', () => {
    const t = 10 * DAY, a = featureRow([rec(t, 'no'), rec(t, 'yes')], rec(t, 'yes')), b = featureRow([], rec(t, 'yes'))
    expect(a).toEqual(b)
  })
  it('recent rates and time since a refusal follow the past', () => {
    const t = 40 * DAY, past = [rec(t - 20 * DAY, 'yes'), rec(t - 2 * DAY, 'yes'), rec(t - DAY, 'no'), rec(t - 31 * DAY, 'yes')]
    const x = featureRow(past, rec(t, 'yes')), f = (n: string) => x[FEATURES.indexOf(n as never)]
    expect(f('yes_7d')).toBeCloseTo((0.8 + 1) / (2 + 2)); expect(f('yes_30d')).toBeCloseTo((0.8 + 2) / (2 + 3)); expect(f('log_min_since_no')).toBeCloseTo(Math.log1p(1440))
  })
  it('the rule baseline is score.ts track() on the same past', () => {
    const t = 30 * DAY, past = [rec(t - DAY, 'yes'), rec(t - 3 * DAY, 'no'), rec(t - 5 * DAY, 'silent')]
    expect(ruleP(past, rec(t, 'yes'))).toBeCloseTo(track([{ daysAgo: 1, answer: 'yes', minutes: 3, kept: true }, { daysAgo: 3, answer: 'no', minutes: 3, kept: null }, { daysAgo: 5, answer: 'silent', minutes: null, kept: null }]).yes)
    expect(ruleP([], rec(t, 'yes'))).toBeCloseTo(0.4)
  })
})

describe('models', () => {
  const r = rng(5), X = Array.from({ length: 400 }, () => [r() * 2 - 1, r() * 2 - 1]), y = X.map(x => +(x[0] > 0))
  it('logistic regression learns a separable signal and ignores noise', () => {
    const m = trainLogistic(X, y, { epochs: 800 }), p = X.map(x => predict(m, x))
    expect(auc(p, y)).toBeGreaterThan(0.99); expect(m.w[0]).toBeGreaterThan(2); expect(Math.abs(m.w[1])).toBeLessThan(0.5)
  })
  it('training is deterministic', () => expect(trainLogistic(X, y)).toEqual(trainLogistic(X, y)))
  it('boosted stumps learn it too', () => { const m = trainStumps(X, y); expect(auc(X.map(x => predict(m, x)), y)).toBeGreaterThan(0.99) })
  it('contributions plus bias add up to the logit, for both kinds', () => {
    const xs = featurize(history.slice(0, 400)), ys = history.slice(0, 400).map(label)
    for (const m of [trainLogistic(xs, ys, { epochs: 100 }), trainStumps(xs, ys, { rounds: 30 })]) for (const x of xs.slice(0, 20)) {
      const e = explain(m, x); expect(e.bias + e.parts.reduce((s, p) => s + p.contribution, 0)).toBeCloseTo(e.logit, 9); expect(e.p).toBeCloseTo(predict(m, x), 12)
    }
  })
})

describe('metrics', () => {
  it('Brier, log loss and AUC on hand examples', () => {
    expect(brier([0.9, 0.2], [1, 0])).toBeCloseTo(0.025)
    expect(logLoss([0.5, 0.5], [1, 0])).toBeCloseTo(Math.LN2)
    expect(auc([0.1, 0.4, 0.35, 0.8], [0, 0, 1, 1])).toBeCloseTo(0.75)
    expect(auc([0.5, 0.5], [1, 0])).toBeCloseTo(0.5)
    expect(auc([0.2, 0.9], [0, 1])).toBe(1)
  })
  it('calibration bins hold every prediction once, each inside its bin', () => {
    const r = rng(9), p = Array.from({ length: 500 }, () => r()), y = p.map(v => +(r() < v)), b = calibration(p, y)
    expect(b.reduce((s, x) => s + x.n, 0)).toBe(500); for (const x of b) if (x.n) { expect(x.meanP).toBeGreaterThanOrEqual(x.lo); expect(x.meanP).toBeLessThanOrEqual(x.hi) }
    expect(calibration([1, 0], [1, 0])[9].n).toBe(1)
  })
})

describe('evaluation, registry, guard, shadow', () => {
  const report = evaluate(history)
  it('splits by time: train strictly before test', () => {
    const sorted = [...history].sort((a, b) => a.at - b.at)
    expect(report.trainN + report.testN).toBe(history.length); expect(sorted[report.trainN - 1].at).toBeLessThan(report.splitAt)
  })
  it('on the invented history the model beats the rule on later data', () => { expect(report.beatsBaseline).toBe(true); expect(report.model.auc).toBeGreaterThan(report.baseline.auc) })
  it('the stumps option evaluates too', () => { const s = evaluate(history, { kind: 'stumps' }); expect(s.model.brier).toBeLessThan(0.25); expect(s.trained.kind).toBe('stumps') })
  it('registry survives JSON, promotes, and rolls back', () => {
    let reg = register(emptyRegistry(), card('v1', 1000, report)); reg = register(reg, card('v2', 2000, report))
    reg = promote(reg, 'v1').reg; reg = promote(reg, 'v2').reg
    const back = fromJSON(toJSON(reg)); expect(back).toEqual(reg); expect(liveCard(back)!.version).toBe('v2')
    expect(liveCard(rollback(back))!.version).toBe('v1'); expect(liveCard(rollback(rollback(back)))).toBeNull()
    expect(() => register(reg, card('v1', 3000, report))).toThrow(); expect(() => fromJSON('{"cards":[{"model":{}}],"live":[]}')).toThrow()
  })
  it('a model worse than the rule is refused and the rule is used', () => {
    const bad: ModelCard = { ...card('bad', 1, report), metrics: { ...card('bad', 1, report).metrics, model: { ...report.model, brier: report.baseline.brier + 0.01 } } }
    const reg = register(emptyRegistry(), bad), res = promote(reg, 'bad'); expect(res.ok).toBe(false)
    const forced = { ...reg, live: ['bad'] }, past = history.slice(0, 300), ask = history[300], got = chanceOfYes(forced, past, ask)
    expect(got.source).toBe('rule'); expect(got.p).toBe(ruleP(past, ask))
  })
  it('a live model that passed the guard is used', () => {
    const reg = promote(register(emptyRegistry(), card('v1', 1, report)), 'v1').reg, got = chanceOfYes(reg, history.slice(0, 300), history[300])
    expect(got).toMatchObject({ source: 'model', version: 'v1' }); expect(got.p).toBeCloseTo(predict(report.trained, featureRow(history.slice(0, 300), history[300])))
  })
  it('shadow mode logs both numbers and keeps the rule deciding', () => {
    const rs = history.slice(-500), sh = shadowCompare(rs, report.trained)
    expect(sh.decisionsUsed).toBe('rule'); expect(sh.rows).toHaveLength(500); expect(sh.rows.map(r => r.rule)).toEqual(ruleAll([...rs].sort((a, b) => a.at - b.at)))
  })
})

describe('Thompson sampling and invented data', () => {
  it('Gamma and Beta draws have the right means', () => {
    const r = rng(11), N = 20000, m = (f: () => number) => { let s = 0; for (let i = 0; i < N; i++) s += f(); return s / N }
    expect(m(() => gamma(0.8, r))).toBeCloseTo(0.8, 1); expect(m(() => gamma(4, r))).toBeCloseTo(4, 1)
    for (const [a, b] of [posterior(0, 0), [5, 2], [0.5, 3]]) expect(m(() => beta(a, b, r))).toBeCloseTo(a / (a + b), 2)
  })
  it('off by default: the rule keeps all three lines', () => {
    const c = [{ id: 'a', yes: 9, no: 1 }, { id: 'b', yes: 8, no: 2 }, { id: 'c', yes: 5, no: 5 }, { id: 'd', yes: 0, no: 0 }]
    expect(pickThirdLine(c, rng(1))).toEqual({ ids: ['a', 'b', 'c'], explored: false, draws: {} })
  })
  it('when enabled, lines one and two stay and the third sometimes explores', () => {
    const c = [{ id: 'a', yes: 9, no: 1 }, { id: 'b', yes: 8, no: 2 }, { id: 'c', yes: 5, no: 5 }, { id: 'd', yes: 0, no: 0 }], r = rng(2)
    const picks = Array.from({ length: 400 }, () => pickThirdLine(c, r, { enabled: true }))
    expect(picks.every(p => p.ids[0] === 'a' && p.ids[1] === 'b')).toBe(true)
    const d = picks.filter(p => p.ids[2] === 'd').length; expect(d).toBeGreaterThan(40); expect(d).toBeLessThan(360)
  })
  it('invented history is deterministic and only asks for what a hospital can do', () => {
    expect(syntheticHistory(MUMBAI.hospitals, 5, rng(4))).toEqual(syntheticHistory(MUMBAI.hospitals, 5, rng(4)))
    const can = new Map(MUMBAI.hospitals.map(h => [h.id, h.can])); expect(history.every(r => can.get(r.hospital)!.includes(r.need))).toBe(true)
    const rate = (id: string) => { const l = history.filter(r => r.hospital === id); return l.filter(r => r.answer === 'yes').length / l.length }
    expect(rate('lighthouse')).toBeGreaterThan(rate('saltpan')) // manner yes vs manner no
  })
})
