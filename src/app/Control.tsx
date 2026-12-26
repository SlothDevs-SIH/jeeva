import { useEffect, useState } from 'react'
import type { Act, Kpis, Control as View } from '../lib/link.ts'
import { NEEDS } from '../engine/needs.ts'
import { Btn, cx, mins, Note, Sheet } from './ui.tsx'
const time = (h: number) => `${h % 12 || 12} ${h < 12 ? 'am' : 'pm'}`
const sec = (s: number | null) => (s === null ? 'None yet' : s < 90 ? `${s} s` : `${Math.round(s / 6) / 10} min`)
const Tag = ({ children }: { children: string }) => <span className="ml-2 inline-block rounded-lg border-2 border-wait px-2 align-middle text-sm font-semibold uppercase tracking-wide text-wait">{children}</span>
/** Control-only reports from the server. Plain fetch: on this computer the server already treats the page as the control screen. */
async function getJson<T>(url: string): Promise<T> { const r = await fetch(url, { headers: { Accept: 'application/json' } }), j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error ?? 'The server did not answer'); return j as T }

interface Brief { n: number; brier: number; auc: number }
interface ModelReport { data: 'invented' | 'observed'; note: string; records: number; observedRecords: number; chosen: { version: string; kind: string; model: Brief; baseline: Brief }; promotion: { ok: boolean; reason: string }; live: { version: string; kind: string } | null; decisions: string }
/** The acceptance model's report card. Every number says where its data came from: until 200 real answers are recorded it is invented. */
function ModelPanel() {
  const [m, setM] = useState<ModelReport | null>(null), [err, setErr] = useState('')
  useEffect(() => { let on = true; getJson<ModelReport>('./api/model').then(x => on && setM(x), e => on && setErr((e as Error).message)); return () => { on = false } }, [])
  const f = (x: number) => x.toFixed(3), invented = m?.data !== 'observed'
  return <section className="rounded-3xl border-2 border-line p-5" aria-label="Model"><h2 className="text-xl font-semibold">Model{m && <Tag>{invented ? 'Invented data' : 'Recorded answers'}</Tag>}</h2>
    {err ? <p className="mt-1 text-lg text-no">{err}</p> : !m ? <p className="mt-1 text-lg text-tide" role="status">Training the model</p> : <>
      <p className="mt-1 text-tide">{m.note}</p>
      <div className="mt-3 overflow-x-auto" tabIndex={0} role="region" aria-label="Model scores"><table className="w-full min-w-[26rem] text-left"><thead><tr className="border-b-2 border-ink">{['', 'Brier (lower is better)', 'AUC (higher is better)'].map((x, i) => <th key={i} scope="col" className="py-2 pr-4 font-semibold">{x}</th>)}</tr></thead><tbody>
        <tr className="border-b border-line"><th scope="row" className="py-2 pr-4 font-semibold">Model {m.chosen.version} ({m.chosen.kind})</th><td className="num pr-4">{f(m.chosen.model.brier)}</td><td className="num pr-4">{f(m.chosen.model.auc)}</td></tr>
        <tr className="border-b border-line"><th scope="row" className="py-2 pr-4 font-semibold">The rule in use now</th><td className="num pr-4">{f(m.chosen.baseline.brier)}</td><td className="num pr-4">{f(m.chosen.baseline.auc)}</td></tr>
      </tbody></table></div>
      <p className="mt-2 text-tide">Scored on {m.chosen.model.n} held-back asks out of {m.records} {invented ? 'invented' : 'recorded'} ones ({m.observedRecords} real answers recorded so far).</p>
      <p className="mt-2 text-lg"><b>{m.live ? `Shadow: model ${m.live.version} beat the rule on this data, but only runs alongside it.` : `Not promoted: ${m.promotion.reason}.`}</b> {m.decisions}</p>
    </>}</section>
}

interface Spread { mean: number; lo: number; hi: number }
interface TwinReport { note: string; runs: number; hours: number; rows: { name: string; label: string; meanMinutes: Spread; p90Minutes: Spread; savingVsFirst: Spread }[] }
/** The digital twin on demand: it simulates whole days, so it runs only when asked. */
function TwinPanel() {
  const [t, setT] = useState<TwinReport | null>(null), [busy, setBusy] = useState(false), [err, setErr] = useState('')
  const go = () => { setBusy(true); setErr(''); getJson<TwinReport>('./api/twin?runs=10').then(setT, e => setErr((e as Error).message)).finally(() => setBusy(false)) }
  const m = (s: Spread) => s.mean.toFixed(1)
  return <section className="rounded-3xl border-2 border-line p-5" aria-label="Digital twin"><h2 className="text-xl font-semibold">Digital twin<Tag>Simulated</Tag></h2>
    <p className="mt-1 text-tide">Replays made-up days of patients on the real roads with the invented hospitals, once per scenario, 10 times over.</p>
    <div className="mt-3"><Btn look="line" disabled={busy} onClick={go}>{busy ? 'Running' : t ? 'Run again' : 'Run the twin'}</Btn></div>
    {err && <p className="mt-2 text-lg text-no">{err}</p>}
    {t && <><p className="mt-3 text-tide">{t.note} {t.runs} runs of {t.hours} hours each. Minutes from the call to the hospital that takes the patient; the range is the lowest to highest run.</p>
      <div className="mt-2 overflow-x-auto" tabIndex={0} role="region" aria-label="Twin scenarios"><table className="w-full min-w-[40rem] text-left"><thead><tr className="border-b-2 border-ink">{['Scenario', 'Mean minutes', 'Slowest 1 in 10 (p90)', 'Minutes saved vs nearest, normal weather'].map(x => <th key={x} scope="col" className="py-2 pr-4 font-semibold">{x}</th>)}</tr></thead><tbody>{t.rows.map(r => <tr key={r.name} className="border-b border-line"><th scope="row" className="py-2 pr-4 font-semibold">{r.label}</th><td className="num pr-4">{m(r.meanMinutes)}</td><td className="num pr-4">{m(r.p90Minutes)}</td><td className="num pr-4">{r.name === 'nearest' ? 'Baseline' : `${r.savingVsFirst.mean > 0 ? '+' : ''}${m(r.savingVsFirst)} (${r.savingVsFirst.lo.toFixed(1)} to ${r.savingVsFirst.hi.toFixed(1)})`}</td></tr>)}</tbody></table></div></>}
  </section>
}

/** The numbers the guide says to watch, from the server's own store. */
function KpiPanel({ k }: { k: Kpis }) {
  const items: [string, string, string][] = [
    ['Time to first answer', sec(k.firstAnswerSec), `average over ${k.firstAnswerN} API requests`],
    ['Time to yes', sec(k.toYesSec), `average over ${k.toYesN} API requests`],
    ['Silent share', k.silentShare === null ? 'None yet' : `${Math.round(k.silentShare * 100)}%`, `of ${k.asked} recorded asks`],
    ['Broken promises', String(k.broken), `turned away after a yes, of ${k.arrivals} arrivals`],
  ]
  return <section className="rounded-3xl border-2 border-line p-5" aria-label="Operational numbers"><h2 className="text-xl font-semibold">Operational numbers<Tag>Invented hospitals</Tag></h2>
    <p className="mt-1 text-tide">Counted by this server from its own records, the same as /metrics. The hospitals and their answers are simulated, so these show that the measuring works, not how a real city would do.</p>
    <dl className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">{items.map(([a, b, c]) => <div key={a}><dt className="font-semibold">{a}</dt><dd className="show num text-3xl">{b}</dd><dd className="text-tide">{c}</dd></div>)}</dl></section>
}

export default function Control({ view: v, act, setPace, live }: { view: View; act: Act; setPace: (p: number) => Promise<void>; live: boolean }) {
  const [err, setErr] = useState(''), [ask, setAsk] = useState(false), [hour, setHour] = useState<number | null>(null)
  const run = async (f: () => Promise<unknown>) => { setErr(''); try { await f() } catch (e) { setErr((e as Error).message) } }
  const h = hour ?? v.conditions.hour, commit = () => { if (hour !== null) { void run(() => act('conditions', { hour })); setHour(null) } }
  return <main className="mx-auto grid max-w-6xl gap-8 [&>*]:min-w-0 px-4 pb-16 pt-5">
    <div><h1 className="show text-4xl">Control screen</h1><p className="mt-2 max-w-2xl text-lg text-tide">Change the city and watch the crew screen react. Everything here is a simulation: beds, doctors, answers and traffic levels.</p></div>
    {err && <Note tone="no">{err}</Note>}
    <section className="grid gap-6 md:grid-cols-3" aria-label="Conditions">
      <label className="grid content-start font-semibold"><span className="flex justify-between">Time of day<output className="num">{time(h)}</output></span><input type="range" min={0} max={23} value={h} aria-label="Time of day" style={{ '--fill': `${(h / 23) * 100}%` } as never} onChange={e => setHour(+e.target.value)} onPointerUp={commit} onKeyUp={commit} onBlur={commit} aria-valuetext={time(h)} /></label>
      <div className="grid content-start gap-2"><span className="font-semibold">Weather and reports</span><div className="flex flex-wrap gap-2"><Btn look={v.conditions.rain ? 'ink' : 'line'} aria-pressed={v.conditions.rain} onClick={() => run(() => act('conditions', { rain: !v.conditions.rain }))}>{v.conditions.rain ? 'Monsoon rain on' : 'Monsoon rain off'}</Btn><Btn look="line" onClick={() => run(() => act('staleReports', { minutes: 30 }))}>Age reports 30 min</Btn></div></div>
      <fieldset className="grid content-start gap-2"><legend className="mb-2 font-semibold">One real second is</legend><div className="flex flex-wrap gap-2">{([[1 / 60, 'Real time'], [0.25, '15 s'], [0.5, '30 s'], [1, '1 min']] as const).map(([p, l]) => <Btn key={l} look={Math.abs(v.pace - p) < 0.001 ? 'ink' : 'line'} aria-pressed={Math.abs(v.pace - p) < 0.001} onClick={() => run(() => setPace(p))}>{l}</Btn>)}</div></fieldset>
    </section>
    {live && <section className="rounded-3xl border-2 border-line p-5"><h2 className="text-xl font-semibold">Join from a phone</h2>{v.addresses.length ? <><p className="mt-1 text-lg">On the same Wi-Fi, open <b className="select-all">{v.addresses.join(' or ')}</b> and type a code. The crew code is <b className="num select-all">{v.codes.crew}</b>. Hospital codes are in the table.</p></> : <p className="mt-1 text-lg text-tide">Phones cannot connect yet. Stop the server and start it with <b className="text-ink">npm start -- --lan</b>. On this computer you can open every screen without a code.</p>}</section>}
    <section><h2 className="text-xl font-semibold">Open cases</h2>{v.cases.length ? <ul className="mt-2 divide-y-2 divide-line border-y-2 border-line">{v.cases.map(c => <li key={c.code} className="flex flex-wrap items-center gap-x-6 gap-y-1 py-3"><b className="num">{c.code}</b><span>{NEEDS[c.need].label}</span><span className="flex-1 text-tide">{c.outcome ? (c.outcome === 'treated' ? 'Taken in' : 'Closed') : c.arrived ? 'At the door' : `${c.confirmed ? 'Confirmed' : 'Not confirmed'}, ${v.hospitals.find(h => h.id === (c.confirmed ?? c.heading))?.name ?? 'waiting'}${c.eta !== null ? `, ${mins(c.eta)} min` : ''}`}</span><a href={'#/crew/' + c.code} className="min-h-12 content-center font-semibold underline underline-offset-4">Open crew screen</a></li>)}</ul> : <p className="mt-2 text-lg text-tide">None. <a href="#/crew" className="font-semibold text-ink underline underline-offset-4">Start one from the crew screen</a>.</p>}</section>
    <section><h2 className="text-xl font-semibold">Hospitals, all invented</h2><div className="mt-2 overflow-x-auto" tabIndex={0} role="region" aria-label="Hospital table"><table className="w-full min-w-[52rem] text-left"><thead><tr className="border-b-2 border-ink">{['Hospital', 'Last report', 'Chance of yes', 'Promises kept', 'Answers in', ...(live ? ['Phone code', 'Doctor PIN'] : []), 'Screen', ''].map((x, i) => <th key={i} scope="col" className="py-2 pr-4 font-semibold">{x}</th>)}</tr></thead><tbody>{v.hospitals.map(h => <tr key={h.id} className="border-b border-line"><th scope="row" className="py-2 pr-4 font-semibold">{h.name}<span className="block font-normal text-tide">{h.area}</span></th><td className="num pr-4">{h.report ? `${h.report.beds} ${h.report.beds === 1 ? 'bed' : 'beds'}${h.report.doctorOn ? '' : ', no specialist'}, ${Math.round(h.report.ageMin)} min ago` : 'Never'}</td><td className="num pr-4">{Math.round(h.yes * 100)}%</td><td className="num pr-4">{h.arrivals ? `${h.kept} of ${h.arrivals}` : 'Untested'}</td><td className="num pr-4">{h.avgMin === null ? 'Unknown' : `${Math.max(1, Math.round(h.avgMin))} min`}</td>{live && <><td className="num pr-4 font-semibold">{v.codes[h.id]}</td><td className="num pr-4">{v.pins?.[h.id] ?? 'None'}</td></>}<td className="pr-4"><a className="inline-block min-h-11 content-center underline underline-offset-4" href={'#/hospital/' + h.id}>{h.person ? 'Person answering' : 'Open'}</a></td><td><button className={cx('min-h-11 whitespace-nowrap rounded-xl border-2 border-line px-3 font-semibold hover:border-ink')} onClick={() => run(() => act('report', { hospital: h.id, beds: h.report?.beds ? 0 : 3, doctorOn: true }))}>{h.report?.beds ? 'Make full' : 'Free 3 beds'}</button></td></tr>)}</tbody></table></div></section>
    {live && <p className="-mt-6 text-tide">The doctor PIN is new each start. With it the duty doctor accepts by name, on the hospital screen or through the API. Keep it off shared screens.</p>}
    {live && v.kpis && <KpiPanel k={v.kpis} />}
    {live ? <div className="grid gap-6 lg:grid-cols-2 [&>*]:min-w-0"><ModelPanel /><TwinPanel /></div> : <p className="text-lg text-tide">The model report, the digital twin and the operational numbers need the Jeeva server. Run <b className="text-ink">npm start</b> and open this screen there.</p>}
    <div><Btn look="line" onClick={() => setAsk(true)}>Reset the demo</Btn></div>
    {ask && <Sheet title="Reset the demo?" onClose={() => setAsk(false)}><p className="mb-5 text-lg">This ends all open cases and puts every hospital back to its starting record. The log file is kept.</p><div className="grid gap-2"><Btn big look="no" onClick={() => { void run(() => act('reset', {})); setAsk(false) }}>Reset the demo</Btn><Btn look="line" onClick={() => setAsk(false)}>Keep going</Btn></div></Sheet>}
  </main>
}
