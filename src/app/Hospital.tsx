import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Bell, BellOff, Undo2, Check, Minus, PhoneCall, Plus, X } from 'lucide-react'
import { NOTE_OPTIONS, REASONS, type HospitalView, type Note as CareNote } from '../engine/network.ts'
import type { Act, Signal } from '../lib/link.ts'
import { Btn, cx, mins, Note, useSteady } from './ui.tsx'
import { useWords } from './words.ts'

/** A short two-tone ring. It sounds only for a new request, never for updates, to avoid alarm fatigue. */
function useRing(active: number, on: boolean) {
  const ctx = useRef<AudioContext | null>(null), last = useRef(0)
  // Browsers allow sound only after a tap, so a remembered "on" waits for the first touch of the page.
  useEffect(() => { if (!on) return; const wake = () => { ctx.current ??= new AudioContext(); void ctx.current.resume() }; wake(); addEventListener('pointerdown', wake); return () => removeEventListener('pointerdown', wake) }, [on])
  useEffect(() => { if (active > last.current && on) { navigator.vibrate?.([300, 120, 300]); const c = ctx.current; if (c) { void c.resume(); [0, 0.28, 0.9, 1.18].forEach((d, i) => { const o = c.createOscillator(), g = c.createGain(); o.frequency.value = i % 2 ? 660 : 880; g.gain.setValueAtTime(0.0001, c.currentTime + d); g.gain.exponentialRampToValueAtTime(0.25, c.currentTime + d + 0.03); g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + d + 0.24); o.connect(g).connect(c.destination); o.start(c.currentTime + d); o.stop(c.currentTime + d + 0.26) }) } } last.current = active }, [active, on])
  useEffect(() => () => { void ctx.current?.close() }, [])
}

type Call = HospitalView['cases'][number]
function Reasons({ onPick, onBack }: { onPick: (r: string) => void; onBack: () => void }) {
  const t = useWords(), steady = useSteady('open'), first = useRef<HTMLHeadingElement>(null), born = useRef(Date.now()); useEffect(() => first.current?.focus({ preventScroll: true }), [])
  // The first moments ignore taps: a double tap on "We cannot" must not choose a reason.
  const safe = (f: () => void) => steady(() => { if (Date.now() - born.current > 600) f() })
  return <div className="mt-4 grid gap-2"><h3 ref={first} tabIndex={-1} className="font-semibold outline-none">{t('whyNot')}</h3>{REASONS.map(x => <Btn key={x} look="line" className="min-h-15 justify-start" onClick={safe(() => onPick(x))}>{t(x)}</Btn>)}<Btn look="plain" onClick={onBack}>{t('back')}</Btn></div>
}
/** One request. It keeps its own name field and reasons, so two calls never mix. */
function CallCard({ c, id, run, embed }: { c: Call; id: string; run: Act; embed?: boolean }) {
  const t = useWords(), [refusing, setRefusing] = useState(false), [doctor, setDoctor] = useState(''), field = useRef<HTMLInputElement>(null), steady = useSteady(`${c.state}|${refusing}`), was = useRef(c.state)
  useEffect(() => { if (was.current === 'asked' && c.state === 'possible') field.current?.focus({ preventScroll: true }); was.current = c.state }, [c.state])
  const say = (x: 'possible' | 'no' | 'accept', more = {}) => void run('answer', { hospital: id, code: c.code, say: x, ...more })
  return <section className="stamp rounded-3xl border-3 border-wait bg-paper p-5" aria-label={`Request ${c.code}`}>
    <div className="flex items-start gap-4"><span className={cx('mt-1 grid size-12 shrink-0 place-items-center rounded-full bg-wait text-[#08282e]', c.state === 'asked' && 'ringing')}><PhoneCall aria-hidden="true" /></span><div className="min-w-0"><h2 className={cx('show', embed ? 'text-2xl' : 'text-3xl')}>{c.state === 'notified' ? t('coming') : t('canYouTake')}</h2><p className="mt-2 text-xl font-semibold">{t(c.need)}, {t(c.age)}</p><p className="text-lg">{mins(c.drive)} {t('away')}. {t('r_' + c.need)}.</p></div></div>
    {refusing ? <Reasons onBack={() => setRefusing(false)} onPick={reason => { say('no', { reason }); setRefusing(false) }} />
      : c.state === 'asked' ? <div className="mt-4 grid gap-4"><Btn big className={embed ? 'min-h-19 text-xl' : ''} onClick={steady(() => say('possible'))}><PhoneCall aria-hidden="true" />{t('maybe')}</Btn><Btn look="line" className="min-h-16" onClick={steady(() => setRefusing(true))}><X aria-hidden="true" />{t('cannot')}</Btn></div>
        : <form className="mt-4 grid gap-4" onSubmit={e => { e.preventDefault(); say('accept', { doctor }) }}><label className="grid gap-1 font-semibold">{t('doctorName')}<input ref={field} value={doctor} onChange={e => setDoctor(e.target.value)} maxLength={40} autoComplete="off" required minLength={2} className="min-h-14 w-full rounded-2xl border-2 border-line bg-haze px-4 text-lg font-normal focus:border-ink" /></label><Btn big look="yes" type="submit" className={embed ? 'min-h-19 text-xl' : ''}><Check aria-hidden="true" />{t('accept')}</Btn><Btn look="line" className="min-h-16" onClick={steady(() => setRefusing(true))}><X aria-hidden="true" />{t('cannot')}</Btn></form>}
  </section>
}
function AfterCard({ c, id, run, embed }: { c: Call; id: string; run: Act; embed?: boolean }) {
  const t = useWords(), [leaving, setLeaving] = useState(false), frame = (tone: string, kids: ReactNode) => <section className={cx('rounded-3xl border-2 p-5', tone)}>{kids}</section>
  const drop = c.state === 'accepted' && !c.ended && !(c.coming && c.arrived) && (leaving ? <Reasons onBack={() => setLeaving(false)} onPick={reason => { void run('answer', { hospital: id, code: c.code, say: 'withdraw', reason }); setLeaving(false) }} /> : <Btn look="line" className="mt-4 min-h-14 w-full" onClick={() => setLeaving(true)}>{t('cannotNow')}</Btn>)
  if (c.state === 'no') return frame('border-line', <><p className="text-lg font-semibold">{t('youSaidNo')}: {t(c.need)}, {t(c.reason ?? '')}</p><Btn look="line" className="mt-3 min-h-14 w-full" onClick={() => run('answer', { hospital: id, code: c.code, say: 'possible' })}><Undo2 aria-hidden="true" />{t('undoNo')}</Btn></>)
  if (!c.coming) return frame('border-line', <><p className="text-lg">{t(c.need)}. {c.state === 'accepted' && !c.ended ? t('waitCrew') : t('freed')}</p>{drop}</>)
  if (c.ended) return frame('border-line', <h2 className="show text-2xl">{c.treated ? 'Patient taken in. Promise kept.' : 'Case closed'}</h2>)
  return frame('border-yes', <><h2 className="show text-2xl">{c.arrived ? t('atDoor') : t('coming')}</h2><p className="mt-1 text-xl font-semibold">{t(c.need)}, {t(c.age)}</p>{!c.arrived && <p><span className="show num text-6xl">{mins(c.drive)}</span> {t('away')}</p>}
    {c.note && Object.keys(c.note).length > 0 && <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 border-t-2 border-line pt-3">{(Object.keys(c.note) as (keyof CareNote)[]).map(k => <div key={k}><dt className="text-tide">{NOTE_OPTIONS[k].label}</dt><dd className="font-semibold">{c.note![k]}</dd></div>)}</dl>}
    {c.ready ? <p className="mt-3 flex items-center gap-2 text-lg font-semibold text-yes"><Check aria-hidden="true" />{t('teamIsReady')}</p> : c.confirmed && !leaving && <Btn big look="yes" className={cx('mt-4', embed && 'min-h-19 text-xl')} onClick={() => run('ready', { hospital: id, code: c.code })}>{t('teamIsReady')}</Btn>}{drop}</>)
}

const SOUND = 'jeeva-ring', soundWas = () => { try { return localStorage.getItem(SOUND) === '1' } catch { return false } }
export default function HospitalDesk({ view: h, act, signal, embed }: { view: HospitalView; act: Act; signal: Signal; embed?: boolean }) {
  const t = useWords(), [sound, setSound] = useState(() => !embed && soundWas()), [err, setErr] = useState('')
  const calls = h.cases.filter(c => !c.ended && ['asked', 'possible', 'notified'].includes(c.state)), rest = h.cases.filter(c => !calls.includes(c) && (c.state === 'accepted' || c.state === 'released' || c.coming || c.canUndo)), unseen = calls.some(c => !c.seen)
  useRing(calls.length, sound); useEffect(() => { if (unseen) void act('seen', { hospital: h.id }).catch(() => {}) }, [unseen, h.id, act])
  // Shows in the browser tab, for a desk that is working in another window.
  useEffect(() => { if (embed) return; const old = document.title; if (calls.length) document.title = `(${calls.length}) Can you take a patient?`; return () => { document.title = old } }, [calls.length, embed])
  const run: Act = async (n, a) => { setErr(''); try { return await act(n, a) } catch (e) { setErr((e as Error).message); return {} } }
  const beds = h.report?.beds ?? 0, on = h.report?.doctorOn ?? false, r = h.record
  return <main className={cx('mx-auto grid max-w-xl content-start gap-5 p-4 [&>*]:min-w-0', embed ? 'pb-4' : 'pb-16')}>
    <h1 className={cx('show', embed ? 'text-2xl' : 'text-2xl md:text-3xl')}>{h.name}</h1>
    {!embed && <Btn look="line" aria-pressed={sound} className={cx('min-h-14 justify-start', !sound && '!border-wait')} onClick={() => { setSound(!sound); try { localStorage.setItem(SOUND, sound ? '0' : '1') } catch { /* private mode */ } }}>{sound ? <Bell aria-hidden="true" /> : <BellOff aria-hidden="true" />}{t(sound ? 'ringOn' : 'ringOff')}</Btn>}
    {!signal.online && <Note tone="no"><b>{t('noSignal')}.</b> New requests cannot reach this screen. Keep the phone line free.</Note>}
    {err && <Note tone="no">{err}</Note>}
    <p className="sr-only" aria-live="assertive">{calls.length ? `${calls.length} ${calls.length === 1 ? 'request is' : 'requests are'} waiting` : ''}</p>
    {calls.length > 0 && <div className="grid gap-4">{calls.map(c => <CallCard key={c.code} c={c} id={h.id} run={run} embed={embed} />)}</div>}
    {rest.map(c => <AfterCard key={c.code} c={c} id={h.id} run={run} embed={embed} />)}
    {!calls.length && !rest.length && <div className="rounded-3xl border-2 border-dashed border-line p-8 text-center"><p className="text-xl font-semibold">{t('nobody')}</p><p className="mt-1 text-tide">Keep this screen open. A request appears here by itself.</p></div>}
    <section className="grid gap-3 border-t-2 border-line pt-5"><div><h2 className="text-xl font-semibold">{t('crewsSee')}</h2><p className="text-tide">{h.report ? `Updated ${h.report.ageMin < 1 ? 'just now' : `${Math.round(h.report.ageMin)} min ago`}. Older numbers count for less.` : 'You have not reported yet.'}</p></div>
      <div className="flex flex-wrap items-center justify-between gap-3"><span className="text-lg">{t('bedsFree')}</span><span className="flex items-center gap-2"><button aria-label="One bed fewer" disabled={beds <= 0} onClick={() => run('report', { hospital: h.id, beds: beds - 1, doctorOn: on })} className="grid size-14 place-items-center rounded-2xl border-2 border-line disabled:text-line"><Minus aria-hidden="true" /></button><output className="show num w-14 text-center text-4xl">{beds}</output><button aria-label="One bed more" disabled={beds >= 50} onClick={() => run('report', { hospital: h.id, beds: beds + 1, doctorOn: on })} className="grid size-14 place-items-center rounded-2xl border-2 border-line disabled:text-line"><Plus aria-hidden="true" /></button></span></div>
      <label className="flex min-h-14 cursor-pointer items-center justify-between gap-3 text-lg">{t('specialist')}<input type="checkbox" checked={on} onChange={e => run('report', { hospital: h.id, beds, doctorOn: e.target.checked })} className="size-8 accent-[var(--color-ink)]" /></label></section>
    <section className="border-t-2 border-line pt-5"><h2 className="text-xl font-semibold">{t('yourRecord')}</h2><p className="mt-1 text-lg">{r.arrivals ? `You kept ${r.keptCount} of ${r.arrivals} promises that were tested on arrival.` : 'No promise has been tested on arrival yet.'} {r.avgMin !== null && `You answer in about ${Math.max(1, Math.round(r.avgMin))} minutes.`}</p><p className="mt-1 text-tide">You, the crews who ask and the control screen can see this. It is never a public ranking.</p></section>
  </main>
}
