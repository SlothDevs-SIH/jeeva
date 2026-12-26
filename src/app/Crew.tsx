import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { Baby, Bone, Brain, Check, ChevronRight, HeartPulse, LocateFixed, Navigation, Phone as PhoneIcon, Share2, Siren, WifiOff, X } from 'lucide-react'
import { CITY } from '../engine/city.ts'
import { NEEDS, NEED_IDS } from '../engine/needs.ts'
import { NOTE_OPTIONS, type Note as CareNote } from '../engine/network.ts'
import { P } from '../engine/params.ts'
import { stableRange, type Ranked } from '../engine/score.ts'
import type { Age, Need } from '../engine/types.ts'
import { Problem, type Act, type Crew, type Signal } from '../lib/link.ts'
import { loadRoads } from '../lib/roads.ts'
import { locate } from '../lib/geo.ts'
import { EMERGENCY, phones, type Phone } from '../lib/offline.ts'
import { Btn, Choice, cx, mins, Note, Sheet, State, useNow, useSteady } from './ui.tsx'
import { useWords } from './words.ts'
const CityMap = lazy(() => import('./CityMap.tsx'))
const ICON: Record<Need, typeof Brain> = { stroke: Brain, stemi: HeartPulse, trauma: Bone, obstetric: Baby, general: Siren }

const OPEN = 'jeeva-open-case', recall = () => { try { return sessionStorage.getItem(OPEN) } catch { return null } }, remember = (c: string | null) => { try { c ? sessionStorage.setItem(OPEN, c) : sessionStorage.removeItem(OPEN) } catch { /* private mode */ } }

export function CrewStart({ act, onCase }: { act: Act; onCase: (code: string) => void }) {
  const t = useWords(), [kind, setKind] = useState<'ambulance' | 'transfer'>('ambulance'), [need, setNeed] = useState<Need | null>(null), [age, setAge] = useState<Age>('Adult'), [place, setPlace] = useState<string | null>(null), [stable, setStable] = useState(false), [err, setErr] = useState(''), [busy, setBusy] = useState(false), [near, setNear] = useState(''), [geo, setGeo] = useState(''), [finding, setFinding] = useState(false), open = recall()
  // The fix only fills in the place; the crew can still change it, and a refusal just says so.
  const findMe = async () => { setFinding(true); setGeo(''); const f = await locate(); setFinding(false); if (!f.ok) return setGeo(f.message); setPlace(f.place.id); setGeo(`${f.far ? 'Nearest listed place' : 'Nearest pick-up place'}: ${f.place.label}, ${f.km < 1 ? `${Math.round(f.km * 1000)} m` : `${f.km.toFixed(1)} km`} away. Change it below if that is wrong.`) }
  const send = async () => {
    setBusy(true); setErr(''); setNear('')
    try { const r = await act('create', { kind, need: need!, age, place: place!, stable }); if (r.code) onCase(r.code) }
    catch (e) {
      if (e instanceof Problem && e.offline) { // nobody can be asked, but the roads are on this device
        const { roads, reach } = await loadRoads(), p = CITY.places.find(x => x.id === place)!, from = roads.nearest(p.lat, p.lng), c = { hour: new Date().getHours(), rain: false }
        const h = CITY.hospitals.filter(h => h.can.includes(need!)).sort((a, b) => reach.minutes(from, a.id, c) - reach.minutes(from, b.id, c))[0]; setNear(`${h.name}, ${h.area}, about ${mins(reach.minutes(from, h.id, c))} minutes`); setErr('No signal, so no hospital can be asked. Drive now and phone ahead.')
      } else setErr((e as Error).message)
    } finally { setBusy(false) }
  }
  const where = CITY.places.find(p => p.id === place)?.label, missing = !need || !place ? t('chooseNeedPlace') : kind === 'transfer' && !stable ? t('tickStable') : ''
  return <main className="mx-auto grid max-w-2xl gap-6 px-4 pb-64 pt-5">
    {open && <a href={'#/crew/' + open} className="flex min-h-16 items-center justify-between gap-3 rounded-2xl border-2 border-wait px-5 text-lg font-semibold">{t('openCase')}<ChevronRight aria-hidden="true" /></a>}
    <h1 className="show text-4xl">{t('whatNeed')}</h1>
    <Choice label={t('whatNeed')} hideLabel big value={need} onPick={setNeed} items={NEED_IDS.map(n => ({ id: n, label: t(n), icon: ICON[n] }))} />
    <div className="grid gap-2"><Btn look="line" disabled={finding} onClick={() => void findMe()}><LocateFixed size={20} aria-hidden="true" />{finding ? 'Finding your location' : 'Use my location'}</Btn>{geo && <p role="status" className="text-tide">{geo}</p>}</div>
    <Choice label={t('where')} cols="grid-cols-2" value={place} onPick={setPlace} items={CITY.places.map(p => ({ id: p.id, label: p.label }))} />
    <Choice label={t('ageGroup')} cols="grid-cols-3" value={age} onPick={setAge} items={(['Child', 'Adult', 'Older adult'] as Age[]).map(a => ({ id: a, label: t(a) }))} />
    <Choice label={t('start')} cols="grid-cols-2" value={kind} onPick={setKind} items={[{ id: 'ambulance', label: t('pickup') }, { id: 'transfer', label: t('transfer') }]} />
    <div className="fixed inset-x-0 bottom-0 z-10 border-t-2 border-line bg-haze px-4 pb-5 pt-3"><div className="mx-auto grid max-w-2xl gap-3">
      {err && <Note tone="no"><b>{err}</b>{near && <span className="block">Nearest that can treat this: {near}</span>}</Note>}
      {near && <Lifeline />}
      {kind === 'transfer' && <label className="flex min-h-14 cursor-pointer items-center gap-4 rounded-2xl border-2 border-wait px-4 font-semibold leading-tight"><input type="checkbox" checked={stable} onChange={e => setStable(e.target.checked)} className="size-7 shrink-0 accent-[var(--color-ink)]" />{t('stable')}</label>}
      <p id="summary" role="status" className="font-semibold">{missing || `${t(need!)}, ${t(age)}, ${where}`}</p>
      <Btn big look="yes" className="min-h-20" aria-describedby="summary" disabled={!!missing || busy} onClick={send}>{t('askThree')}</Btn></div></div>
  </main>
}

export function Why({ list, handover = P.handoverMin }: { list: Ranked[]; handover?: number }) {
  const [lo, hi] = stableRange(list, handover); if (list.length < 2) return null
  return <p className="text-tide">{list[0].name} stays first if a refused visit costs {lo < 0.5 ? 'anything' : `anywhere from ${Math.ceil(lo)}`} {hi === Infinity ? (lo < 0.5 ? 'at all' : 'minutes up') : `${lo < 0.5 ? 'up ' : ''}to ${Math.floor(hi)} minutes`}. We assume {handover}.</p>
}
export function RankRow({ r, max, children }: { r: Ranked; max: number; children?: React.ReactNode }) {
  return <div className="grid gap-2 py-4"><div className="flex items-baseline justify-between gap-3"><h3 className="text-lg font-semibold leading-tight">{r.name}<span className="block text-base font-normal text-tide">{r.area}</span></h3><p className="text-right"><span className="show num text-3xl">{mins(r.expected)}</span> <span className="text-tide">min, with the risk of a no</span></p></div>
    <div className="flex h-3 gap-0.5" aria-hidden="true"><div className="rounded-l bg-ink" style={{ width: `${(r.drive / max) * 100}%` }} /><div className="rounded-r bg-wait" style={{ width: `${(r.risk / max) * 100}%` }} /></div>
    <p className="text-tide">{mins(r.drive)} min drive, plus {mins(r.risk)} for the {Math.round((1 - r.success) * 100)}% chance of being sent on. {r.report ? `Reported ${r.report.beds} ${r.report.beds === 1 ? 'bed' : 'beds'} free, ${Math.round(r.report.ageMin)} min ago${r.report.doctorOn ? '' : ', no specialist on duty'}.` : 'Has not reported.'} {r.track.arrivals ? `Kept ${r.track.keptCount} of ${r.track.arrivals} promises.` : 'No promise tested yet.'}{r.inbound ? ` ${r.inbound} other ambulance on the way there.` : ''}{r.beyondCap ? ' Past the extra-drive limit.' : ''}{r.recentNo ? ' Said no in the last hour.' : ''}</p>{children}</div>
}

export function CrewCase({ view: v, signal, act, waiting, night = true, embed, shared = true, onNew }: { view: Crew; signal: Signal; act: Act; waiting: number; night?: boolean; embed?: boolean; shared?: boolean; onNew?: () => void }) {
  const t = useWords(), now = useNow(500), [sheet, setSheet] = useState<'choose' | 'more' | 'family' | 'cancel' | null>(null), [sure, setSure] = useState(false), [news, setNews] = useState(''), [err, setErr] = useState(''), [unsent, setUnsent] = useState(false), got = useRef({ v, at: Date.now() }); if (got.current.v !== v) got.current = { v, at: Date.now() }
  useEffect(() => { if (signal.online && !waiting) setUnsent(false) }, [signal.online, waiting])
  const box = useRef<HTMLDivElement>(null); useEffect(() => { box.current?.scrollTo({ top: 0 }) }, [v.arrived, v.confirmed, v.round, v.advice?.id, v.advice?.take])
  const steady = useSteady(`${v.arrived}|${sure}|${v.advice?.id}|${v.round}`)
  // A changed destination is announced, never just swapped under the crew's eyes.
  const was = useRef({ heading: v.heading, round: v.round, chosen: '' })
  useEffect(() => { const w = was.current, by = v.asks.find(a => a.id === w.heading), nm = (id: string | null) => CITY.hospitals.find(h => h.id === id)?.name ?? ''; let text = ''; if (v.round > w.round) text = t('askAgain'); else if (w.heading && v.heading && v.heading !== w.heading && w.chosen !== v.heading && by?.state === 'no') text = `${nm(w.heading)} ${t('saidNoNow')} ${nm(v.heading)}`; was.current = { heading: v.heading, round: v.round, chosen: w.chosen }; if (text) { setNews(text); if (!embed) navigator.vibrate?.([200, 100, 200]) } }, [v.heading, v.round, v.asks, embed, t])
  useEffect(() => { if (!news) return; const x = setTimeout(() => setNews(''), 15000); return () => clearTimeout(x) }, [news])
  useEffect(() => { if (!embed) remember(v.outcome ? null : v.code) }, [embed, v.code, v.outcome])
  const run: Act = async (n, a) => { setErr(''); if (n === 'head' || n === 'confirm') { was.current.chosen = (a as { hospital: string }).hospital; setNews('') } try { const r = await act(n, a); if (r.queued) setUnsent(true); return r } catch (e) { setErr((e as Error).message); return {} } }
  // With no signal the ambulance keeps moving along the route already on this device.
  const guess = signal.online || !v.moving || v.arrived ? 0 : ((now - got.current.at) / 1000) * v.pace, progress = Math.min(v.routeMin, v.progress + guess), here = v.arrived || (v.moving && progress >= v.routeMin - 0.01), eta = Math.max(0, v.moving ? v.routeMin - progress : (v.eta ?? 0))
  const ranked = v.ranking.find(r => r.id === (v.heading ?? v.ranking[0]?.id))
  const name = (id: string | null) => CITY.hospitals.find(h => h.id === id)?.name ?? '', ask = v.asks.find(a => a.id === (v.confirmed ?? v.heading)), adv = v.advice, yes = v.asks.find(a => a.id === adv?.id), nearest = v.ranking.find(r => r.nearest), max = Math.max(...v.ranking.map(r => r.expected), 1), head = v.heading ?? v.ranking[0]?.id ?? null
  if (v.outcome) return <main className={cx('grid content-center gap-5 p-6', embed ? 'h-full' : 'min-h-[80svh] mx-auto max-w-xl')}><p className="stamp grid size-20 place-items-center rounded-3xl bg-yes on-yes"><Check size={44} strokeWidth={3} aria-hidden="true" /></p><h1 className="show text-4xl">{v.outcome === 'treated' ? `${name(v.heading)} ${v.confirmed ? 'kept its promise' : 'took the patient'}` : 'Case closed'}</h1><p className="text-lg text-tide">{v.outcome === 'treated' ? 'Its record has been updated, and the next crew will see it.' : 'The hospitals that were asked have been released.'} This case, with its age group and care facts, is deleted in {Math.max(0, Math.ceil(v.expiresAt - v.clock))} simulated minutes.</p>{onNew && <Btn big onClick={onNew}>Start another request</Btn>}</main>
  const panel = <div className="grid grid-cols-[minmax(0,1fr)] content-start gap-4 p-4" aria-live="polite">
    {!signal.online && <Note tone="wait"><b className="flex items-center gap-2"><WifiOff size={18} aria-hidden="true" />{t('noSignal')}</b>{t('lastHeard')} {Math.max(0, Math.round((now - signal.at) / 1000))} {t('secOld')}{waiting > 0 && <span className="block font-semibold">{waiting} {waiting === 1 ? 'choice is' : 'choices are'} saved on this phone and will be sent when the signal is back.</span>}</Note>}
    {!signal.online && <Lifeline ids={[...new Set([v.confirmed ?? v.heading, ...v.asks.map(a => a.id)].filter((x): x is string => !!x))]} />}
    {(unsent || waiting > 0) && <Note tone="wait">{t('notSent')}</Note>}
    {err && <Note tone="no">{err}</Note>}
    {signal.dropped && <Note tone="no"><b>Your last choice could not be applied after the signal came back.</b> {signal.dropped}.</Note>}
    {news && <Note tone="no"><b className="text-lg">{news}</b></Note>}
    <section><p className="text-lg text-tide">{here ? t('arrived') : v.moving ? t('heading') : t('waitingAt')}</p>
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2"><h1 className={cx('show min-w-0 flex-1 basis-32 [overflow-wrap:anywhere]', embed ? 'text-2xl' : 'text-3xl')}>{name(head)}</h1>{!here && <p className="shrink-0 text-right leading-none"><span className={cx('show num', embed ? 'text-5xl' : 'text-7xl')}>{mins(v.moving ? eta : ranked?.drive ?? 0)}</span><span className="block text-tide">{t('min')}</span></p>}</div>
      {!here && (v.confirmed ? <p className="mt-2 flex items-center gap-2 text-lg font-semibold text-yes"><Check aria-hidden="true" />{t('confirmedBy')} {ask?.doctor}{ask?.ready ? `. ${t('teamReady')}` : ''}</p> : adv ? null : v.chosen === v.heading && ask?.state === 'no' ? <p className="mt-2 text-lg font-semibold leading-snug text-no">{t('choseNo')}</p> : v.allRefused ? <p className="mt-2 text-lg font-semibold leading-snug text-no">{t('allNo')}</p> : <p className="mt-2 text-lg leading-snug">{v.moving ? t('notYet') : t('notYetStay')}</p>)}
      {v.flooded.length > 0 && <p className="mt-1 font-semibold text-amber">Waterlogged road ahead: {v.flooded.join(', ')}. No drier way was found.</p>}</section>
    {here && (sure ? <div className="grid gap-5"><p className="text-xl font-semibold" tabIndex={-1} ref={e => e?.focus({ preventScroll: true })}>{t('sureTurned')}</p><Btn look="line" className="min-h-20" onClick={() => setSure(false)}>{t('back')}</Btn><Btn big look="no" onClick={steady(() => { setSure(false); void run('outcome', { code: v.code, treated: false, hospital: v.heading!, round: v.round }) })}><X size={30} aria-hidden="true" />{t('yesRefused')}</Btn></div>
      : <div className="grid gap-8"><Btn big look="yes" onClick={steady(() => void run('outcome', { code: v.code, treated: true, hospital: v.heading!, round: v.round }))}><Check size={30} aria-hidden="true" />{t('takenIn')}</Btn><Btn look="line" className="min-h-20 !border-no text-xl" onClick={steady(() => setSure(true))}><X size={26} aria-hidden="true" />{t('turnedAway')}</Btn></div>)}
    {adv && yes && !here && (adv.take ? <Btn big look="yes" className="stamp" onClick={steady(() => void run('confirm', { code: v.code, hospital: yes.id }))}><Navigation size={30} aria-hidden="true" /><span className="text-left">{t('goTo')} {yes.name}<span className="block text-base font-medium">{yes.doctor} {t('saidYes')}, {mins(yes.drive)} {t('min')}</span></span></Btn>
      : <Note><b>{yes.name} {t('saidYes')}.</b> {t('carryOn')} {Math.max(1, Math.round(adv.minutes))} {t('min')}.<button className="mt-1 block min-h-12 font-semibold underline underline-offset-4" onClick={() => run('confirm', { code: v.code, hospital: yes.id })}>{t('takeAnyway')}</button></Note>)}
    <ul className="divide-y-2 divide-line border-y-2 border-line">{v.asks.map(a => <li key={a.id} className="relative py-3"><div className="flex items-center justify-between gap-3"><span className={cx('font-semibold leading-tight', a.state === 'released' && 'text-tide')}>{a.name}<span className="block font-normal text-tide">{a.reason ? t(a.reason) : `${a.area}, ${mins(a.drive)} ${t('min')}`}</span></span><State state={a.state} seen={a.seen} /></div>{(a.state === 'asked' || a.state === 'possible') && <div className="absolute inset-x-0 -bottom-0.5 h-0.5 origin-left bg-wait transition-transform duration-500" style={{ transform: `scaleX(${Math.min(1, a.waited / (a.person ? P.answerMin * 3 : P.answerMin))})` }} aria-hidden="true" />}</li>)}</ul>
    {!here && <div className="grid grid-cols-2 gap-2">
      {nearest && nearest.id !== v.heading && !v.confirmed && <Btn look="line" className="min-h-16" onClick={() => run('head', { code: v.code, hospital: nearest.id })}>{t('nearest')}</Btn>}
      <Btn look="line" className="min-h-16" onClick={() => setSheet('choose')}>{t('choose')}</Btn>
      {v.confirmed && <Btn look="line" className="min-h-16" onClick={() => setSheet('more')}>{t('tellMore')}</Btn>}
      {!embed && shared && <Btn look="line" className="min-h-16" onClick={() => setSheet('family')}><Share2 size={20} aria-hidden="true" />{t('family')}</Btn>}
      {!embed && <Btn look="line" className="min-h-16" onClick={() => setSheet('cancel')}>{t('cancel')}</Btn>}
    </div>}
    <p className="text-tide">{t('youDecide')}</p>
  </div>
  return <main className={cx('relative flex min-w-0 flex-col', embed ? 'h-full' : 'h-[calc(100svh-4rem)] md:flex-row')}>
    <div className={cx('relative shrink-0', embed ? 'h-60' : 'h-[34svh] md:order-2 md:h-auto md:flex-1')}><Suspense fallback={null}><CityMap view={v} progress={progress} night={night} small={embed} /></Suspense></div>
    <div ref={box} data-lenis-prevent className={cx('min-h-0 flex-1 overflow-y-auto bg-paper', !embed && 'md:w-[27rem] md:flex-none')}>{panel}</div>
    {sheet === 'choose' && <Sheet title={t('choose')} onClose={() => setSheet(null)}><Why list={v.ranking} /><div className="divide-y-2 divide-line">{v.ranking.map(r => <RankRow key={r.id} r={r} max={max}>{r.id !== v.heading || (v.asks.find(a => a.id === r.id)?.state === 'accepted' && !v.confirmed) ? <Btn look="line" onClick={() => { void run('head', { code: v.code, hospital: r.id }); setSheet(null) }}>{t('goTo')} {r.name}<ChevronRight aria-hidden="true" /></Btn> : <p className="font-semibold">{t('heading')}</p>}</RankRow>)}</div><p className="mt-4 text-tide">Cannot treat {NEEDS[v.need].label.toLowerCase()}, so not listed: {CITY.hospitals.filter(h => !h.can.includes(v.need)).map(h => h.name).join(', ')}.</p></Sheet>}
    {sheet === 'more' && <CareFacts need={v.need} note={v.note} name={name(v.confirmed)} onClose={() => setSheet(null)} onSend={n => { void run('note', { code: v.code, note: n }); setSheet(null) }} />}
    {sheet === 'cancel' && <Sheet title={t('cancel')} onClose={() => setSheet(null)}><p className="mb-6 text-lg">{t('cancelWhy')}</p><div className="grid gap-5"><Btn look="line" className="min-h-20" onClick={() => setSheet(null)}>{t('keepIt')}</Btn><Btn big look="no" onClick={() => { void run('cancel', { code: v.code }); setSheet(null) }}>{t('cancel')}</Btn></div></Sheet>}
    {sheet === 'family' && <FamilySheet token={v.family} onClose={() => setSheet(null)} />}
  </main>
}
/** Numbers to phone with no signal, read from this phone's own copy. 108 is always there. */
function Lifeline({ ids }: { ids?: string[] }) {
  const [list, setList] = useState<Phone[]>([]); useEffect(() => { let on = true; phones().then(l => { if (on) setList(l) }, () => {}); return () => { on = false } }, [])
  const shown = (ids ?? []).flatMap(id => list.filter(p => p.id === id))
  return <section aria-label="Phone numbers" className="grid gap-2 rounded-2xl border-2 border-line p-3">
    <div className="grid grid-cols-2 gap-2">{EMERGENCY.map(e => <a key={e.tel} href={'tel:' + e.tel} className="flex min-h-14 items-center justify-center gap-2 rounded-2xl bg-ink px-3 text-xl font-semibold text-paper"><PhoneIcon size={20} aria-hidden="true" />{e.tel}<span className="sr-only">, {e.label}</span></a>)}</div>
    {shown.length > 0 && <ul className="grid gap-1">{shown.map(p => <li key={p.id} className="flex items-center justify-between gap-3"><span className="font-semibold leading-tight">{p.name}<span className="block font-normal text-tide">{p.area}</span></span>{p.tel ? <a href={'tel:' + p.tel} className="min-h-12 shrink-0 content-center font-semibold underline underline-offset-4">{p.tel}</a> : <span className="shrink-0 text-tide">No number in this demo</span>}</li>)}</ul>}
  </section>
}
function CareFacts({ need, note, name, onSend, onClose }: { need: Need; note: CareNote; name: string; onSend: (n: CareNote) => void; onClose: () => void }) {
  const t = useWords(), [n, set] = useState(note)
  return <Sheet title={t('tellMore')} onClose={onClose}><p className="mb-5 text-tide">Only {name} sees this. Tap what you know. There is no box to type in, so a name cannot be sent by accident.</p><div className="grid gap-5">{(Object.keys(NOTE_OPTIONS) as (keyof CareNote)[]).filter(k => k !== 'cause' || need === 'trauma').map(k => <Choice key={k} label={NOTE_OPTIONS[k].label} cols="grid-cols-2" value={n[k] ?? null} onPick={x => set({ ...n, [k]: x })} items={NOTE_OPTIONS[k].options.map(o => ({ id: o, label: o }))} />)}<Btn big disabled={!Object.keys(n).length} onClick={() => onSend(n)}>Send to {name}</Btn></div></Sheet>
}
function FamilySheet({ token, onClose }: { token: string; onClose: () => void }) {
  const url = `${location.origin}${location.pathname}#/family/${token}`, t = useWords(), [ok, setOk] = useState(false)
  return <Sheet title={t('family')} onClose={onClose}><p className="mb-4 text-lg">Relatives see which hospital and when. Nothing about the patient’s condition.</p><p className="select-all break-all rounded-2xl border-2 border-line p-4 font-semibold">{url}</p><div className="mt-4 grid grid-cols-2 gap-2"><Btn onClick={() => navigator.clipboard?.writeText(url).then(() => setOk(true), () => {})}>{ok ? 'Copied' : 'Copy link'}</Btn><a href={url} target="_blank" rel="noreferrer" className="inline-flex min-h-14 items-center justify-center rounded-2xl border-2 border-line px-5 text-lg font-semibold">Open it</a></div></Sheet>
}
