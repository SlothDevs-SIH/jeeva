import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Moon, Sun, WifiOff } from 'lucide-react'
import { CITY } from '../engine/city.ts'
import { getLink, type Got, type Link, type Signal, type Views } from '../lib/link.ts'
import { Btn, cx, Note } from './ui.tsx'
import { LangContext, LANGS, useWords, type Lang } from './words.ts'
import { CrewCase, CrewStart } from './Crew.tsx'
import HospitalDesk from './Hospital.tsx'
import Family from './Family.tsx'
import Control from './Control.tsx'
const read = (k: string, d: string) => { try { return localStorage.getItem(k) ?? d } catch { return d } }, save = (k: string, v: string) => { try { localStorage.setItem(k, v) } catch { /* private mode */ } }

function Watch<K extends keyof Views>({ link, kind, id, children, denied }: { link: Link; kind: K; id: string; children: (v: Got<K>, s: Signal) => ReactNode; denied: () => void }) {
  const [v, setV] = useState<Got<K> | null>(null), [s, setS] = useState<Signal>({ online: true, at: Date.now() })
  useEffect(() => { setV(null); return link.watch(kind, id, x => setV(x), setS, denied) }, [link, kind, id, denied])
  return v ? children(v, s) : <p className="p-8 text-lg text-tide" role="status">{s.online ? 'Connecting' : 'No connection to the Jeeva server. Trying again.'}</p>
}
function Code({ link, what, done }: { link: Link; what: string; done: () => void }) {
  const [code, setCode] = useState(''), [err, setErr] = useState('')
  return <main className="mx-auto grid max-w-md content-start gap-5 p-6 pt-14"><h1 className="show text-4xl">Type the code for {what}</h1><p className="text-lg text-tide">It is on the control screen of the computer running Jeeva. The code keeps one hospital from answering for another.</p><form className="grid gap-3" onSubmit={e => { e.preventDefault(); link.enter(code.trim()).then(done, x => setErr(x.message)) }}><label className="grid gap-1 font-semibold">Six-digit code<input autoFocus inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required value={code} onChange={e => setCode(e.target.value)} className="show num min-h-19 rounded-2xl border-2 border-line bg-paper px-5 text-4xl tracking-widest" /></label>{err && <Note tone="no">{err}</Note>}<Btn big type="submit">Join</Btn></form></main>
}
function Gone({ what, href }: { what: string; href: string }) { return <main className="mx-auto max-w-xl p-6 pt-16"><h1 className="show text-4xl">This case has ended</h1><p className="mt-3 text-lg text-tide">Its details were deleted.</p><a href={href} className="mt-6 inline-flex min-h-16 items-center rounded-2xl bg-ink px-6 text-xl font-semibold text-paper">{what}</a></main> }

function Ended() { useEffect(() => { try { sessionStorage.removeItem('jeeva-open-case') } catch { /* private mode */ } }, []); return <Gone what="Start a request" href="#/crew" /> }

function Screens({ hash, link, night }: { hash: string; link: Link; night: boolean }) {
  const [, page = 'app', id = ''] = hash.split('/'), [, bump] = useState(0), again = useCallback(() => bump(n => n + 1), []), [blocked, setBlocked] = useState(''), t = useWords(), block = useCallback(() => setBlocked(hash), [hash])
  const all = link.role === 'control'
  if (page === 'family') return <Watch link={link} kind="family" id={id} denied={again}>{(v, s) => <Family view={v} signal={s} />}</Watch>
  if (page === 'control') return !all ? <main className="mx-auto max-w-xl p-6 pt-16"><h1 className="show text-4xl">Open this on the main computer</h1><p className="mt-3 text-lg text-tide">For safety the control screen only opens on the computer that runs Jeeva.</p></main> : <Watch link={link} kind="control" id="all" denied={again}>{v => 'gone' in v ? null : <Control view={v} act={link.act} setPace={p => link.pace(p)} live={link.live} />}</Watch>
  if (page === 'crew') {
    if (!all && link.role !== 'crew') return <Code link={link} what="the crew" done={again} />
    if (!id) return <CrewStart act={link.act} onCase={c => { location.hash = '#/crew/' + c }} />
    if (blocked === hash) return <Ended />
    return <Watch key={id} link={link} kind="crew" id={id} denied={block}>{(v, s) => 'gone' in v ? <Ended /> : <CrewCase view={v} signal={s} act={link.act} waiting={link.waiting} night={night} shared={link.live} onNew={() => { location.hash = '#/crew' }} />}</Watch>
  }
  if (page === 'hospital') {
    const own = all ? id : link.role === 'hospital' ? link.hospital! : ''
    if (!all && link.role !== 'hospital') return <Code link={link} what="your hospital" done={again} />
    if (!own || !CITY.hospitals.some(h => h.id === own)) return <main className="mx-auto max-w-2xl px-4 pb-12 pt-5"><h1 className="show text-4xl">Which hospital are you?</h1><p className="mt-2 text-lg text-tide">While this screen is open, you answer for it. Otherwise a stand-in does.</p><ul className="mt-5 grid gap-2 sm:grid-cols-2">{CITY.hospitals.map(h => <li key={h.id}><a href={'#/hospital/' + h.id} className="flex min-h-19 flex-col justify-center rounded-2xl border-2 border-line px-5 text-lg font-semibold leading-tight hover:border-ink">{h.name}<span className="text-base font-normal text-tide">{h.area}, {h.can.map(c => t(c).toLowerCase()).join(', ')}</span></a></li>)}</ul></main>
    return <Watch key={own} link={link} kind="hospital" id={own} denied={again}>{(v, s) => 'gone' in v ? null : <HospitalDesk view={v} act={link.act} signal={s} />}</Watch>
  }
  return <main className="mx-auto max-w-3xl px-4 pb-16 pt-6"><h1 className="show text-5xl">Who are you?</h1><ul className="mt-6 grid gap-3">{([['crew', 'Ambulance crew or referring doctor', 'Ask three hospitals, then drive to the one that said yes.'], ['hospital', 'Hospital emergency desk', 'Answer requests. A duty doctor accepts by name.'], ['control', 'Control screen', 'Change traffic, rain and beds, and see every hospital.']] as const).map(([p, a, b]) => <li key={p}><a href={'#/' + p} className="block rounded-3xl border-2 border-line p-6 hover:border-ink"><span className="show text-2xl md:text-3xl">{a}</span><span className="mt-1 block text-lg text-tide">{b}</span></a></li>)}</ul><p className="mt-6 text-lg text-tide">{link.live ? 'Connected to the Jeeva server. Open another window or phone and the screens talk to each other.' : 'This demo runs inside this one tab. To see the crew and a hospital side by side, use Try it on the home page. To link two devices, run the Jeeva server.'} Relatives open a private link the crew shares.</p></main>
}
export default function App({ hash }: { hash: string }) {
  const [link, setLink] = useState<Link | null>(null), [fail, setFail] = useState(false), [lang, setLang] = useState<Lang>(() => { const l = read('jeeva-lang', 'en'); return LANGS.some(x => x[0] === l) ? l as Lang : 'en' }), [night, setNight] = useState(() => read('jeeva-night', '1') === '1'), [tunnel, setTunnel] = useState(false)
  useEffect(() => { getLink().then(setLink, () => setFail(true)) }, [])
  useEffect(() => { const r = document.documentElement; r.classList.toggle('night', night); document.querySelector('meta[name=theme-color]')?.setAttribute('content', night ? '#06191d' : '#dce5e3'); return () => r.classList.remove('night') }, [night])
  useEffect(() => { document.documentElement.lang = lang; return () => { document.documentElement.lang = 'en' } }, [lang])
  const crew = hash.startsWith('#/crew/')
  return <LangContext.Provider value={lang}><div className="min-h-svh bg-haze text-ink">
    <header className="flex min-h-16 flex-wrap items-center gap-2 border-b-2 border-line px-3"><a href={hash === '#/app' ? '#' : '#/app'} className="show wide mr-auto text-xl" aria-label="Jeeva home">Jeeva</a>
      {crew && <button onClick={() => { link?.setTunnel(!tunnel); setTunnel(!tunnel) }} aria-pressed={tunnel} className={cx('flex min-h-12 items-center gap-2 rounded-xl border-2 px-3 font-semibold', tunnel ? 'border-wait text-wait' : 'border-line')}><WifiOff size={18} aria-hidden="true" /><span className="max-sm:sr-only">{tunnel ? 'Leave the tunnel' : 'Test a tunnel'}</span></button>}
      <label className="sr-only" htmlFor="lang">Language</label><select id="lang" value={lang} onChange={e => { setLang(e.target.value as Lang); save('jeeva-lang', e.target.value) }} className="min-h-12 rounded-xl border-2 border-line bg-haze px-2 font-semibold">{LANGS.map(([l, n]) => <option key={l} value={l}>{n}</option>)}</select>
      <button onClick={() => { setNight(!night); save('jeeva-night', night ? '0' : '1') }} aria-label={night ? 'Switch to day colours' : 'Switch to night colours'} className="grid size-12 place-items-center rounded-xl border-2 border-line">{night ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}</button></header>
    {fail ? <main className="p-8"><Note tone="no">Jeeva could not load its road map. Check the connection and reload.</Note></main> : link ? <Screens key={hash.split('/')[1]} hash={hash} link={link} night={night} /> : <p className="p-8 text-lg text-tide" role="status">Connecting</p>}
  </div></LangContext.Provider>
}
