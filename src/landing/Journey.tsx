import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import gsap from 'gsap'
import { ScrollTrigger } from 'gsap/ScrollTrigger'
import { along } from '../engine/roads.ts'
import { CityScene, DAY, NIGHT, type Camera } from '../city/CityScene.ts'
import { calm } from '../lib/roads.ts'
import { CITY } from '../engine/city.ts'
import { buildStory, points, type Story } from './story.ts'
import type { City } from './Landing.tsx'

const clamp = (x: number) => Math.max(0, Math.min(1, x)), part = (p: number, a: number, b: number) => clamp((p - a) / (b - a)), ease = (x: number) => x * x * (3 - 2 * x), mix = (a: number, b: number, k: number) => a + (b - a) * k
// Scroll marks, as shares of the journey. Each beat has text in BEATS and movement in draw().
const M = { calm: 0.07, call: 0.14, leave: 0.2, door1: 0.33, refused: 0.43, door2: 0.56, rewind: 0.66, ask: 0.74, yes: 0.83, arrive: 0.94 }
const round = (n: number) => Math.round(n)

function Beat({ from, to, children, side = 'left' }: { from: number; to: number; children: ReactNode; side?: 'left' | 'right' }) {
  return <div aria-hidden="true" data-beat={`${from},${to}`} className={`pointer-events-none absolute inset-x-5 bottom-28 max-w-xl opacity-0 md:bottom-auto md:top-1/2 md:-translate-y-1/2 ${side === 'left' ? 'md:left-10' : 'md:left-auto md:right-10'}`}>{children}</div>
}
export default function Journey({ city, error, onTry }: { city: City | null; error: boolean; onTry: (e: React.MouseEvent) => void }) {
  const root = useRef<HTMLElement>(null), stage = useRef<HTMLDivElement>(null), clock = useRef<HTMLDivElement>(null), minutes = useRef<HTMLSpanElement>(null), hero = useRef<HTMLDivElement>(null), tags = useRef<Record<string, HTMLDivElement | null>>({})
  const [story, setStory] = useState<Story | null>(null), [flat, setFlat] = useState(false)
  useEffect(() => { if (city) setStory(buildStory(city.roads, city.reach)) }, [city])
  useLayoutEffect(() => {
    if (!story || !city || !stage.current || !root.current) return
    let scene: CityScene; try { scene = new CityScene(stage.current, city.roads) } catch { setFlat(true); return }
    const quiet = calm(); scene.still = quiet; scene.setTimes(story.wave)
    const phone = innerWidth < 768, where = (id: string) => CITY.hospitals.find(h => h.id === id)!, [first, second] = story.old, j = story.jeeva, spot = (id: string): [number, number] => [where(id).lat, where(id).lng]
    const routes = { a: points(first.route), b: points(second.route), j: points(j.route) }
    const askRoutes = j.asks.map(a => ({ ...a, pts: points(city.roads.route(city.roads.nearest(story.at[0], story.at[1]), city.reach.trees({ hour: 18, rain: false })[a.id], { hour: 18, rain: false })) }))
    scene.setPath('a', 'a', routes.a, { color: '#fff', alpha: 0 }); scene.setPath('b', 'b', routes.b, { color: '#fff', alpha: 0 }); askRoutes.forEach(a => scene.setPath('ask-' + a.id, a.id, a.pts, { color: '#fff', alpha: 0 }, 0.05))
    const offset: [number, number] = phone ? [0, -0.2] : [0.2, 0]
    scene.offset = offset
    const wide: Camera = { lat: 19.03, lng: 72.885, dist: phone ? 58 : 33, tilt: 55, turn: -14 }, near: Camera = { lat: story.at[0], lng: story.at[1], dist: 7.5, tilt: 58, turn: 18 }
    const all = scene.frame([story.at, spot(first.id), spot(second.id), spot(j.id)], 1.5, 50), left = scene.frame([story.at, spot(first.id)], 2.1, 56), down = scene.frame([spot(first.id), spot(second.id)], 1.7, 54), end = scene.frame([story.at, spot(j.id)], 2, 52)
    left.turn = 14; down.turn = -10; end.turn = 8; all.turn = 0
    const keys: [number, Camera][] = [[0, wide], [M.calm, wide], [M.call, near], [M.leave, left], [M.door1, left], [M.refused, { ...left, dist: left.dist * 0.88 }], [M.refused + 0.03, down], [M.door2, down], [M.rewind, all], [M.ask, all], [M.yes, end], [M.arrive, { ...end, dist: end.dist * 0.88 }], [1, wide]]
    const intro = { min: quiet ? 1e3 : 0 }; let p = 0
    const tint = (id: string, state: 'plain' | 'no' | 'yes' | 'asked' | 'off', text: string, height: number) => {
      const el = tags.current[id]; if (!el) return; const colors = { plain: '#08282e', no: '#c4231b', yes: '#00724a', asked: '#e79a00', off: '#7b9294' }, card = el.firstElementChild as HTMLElement
      card.style.opacity = String(clamp((height / (scene.cam.dist * 0.1) - 0.4) * 2.5)); card.style.background = colors[state]; card.style.color = state === 'asked' ? '#08282e' : '#fff'; const small = card.querySelector('span')!; if (small.textContent !== text) small.textContent = text
      scene.setLabel(id, el, where(id).lat, where(id).lng, Math.max(0.001, height), colors[state])
    }
    const draw = () => {
      // camera
      let i = 0; while (i < keys.length - 2 && p > keys[i + 1][0]) i++; const [p0, a] = keys[i], [p1, b] = keys[i + 1], k = ease(part(p, p0, p1)); for (const n of ['lat', 'lng', 'dist', 'tilt', 'turn'] as const) scene.cam[n] = mix(a[n], b[n], k)
      if (quiet) { const near = keys.reduce((x, y) => (Math.abs(y[0] - p) < Math.abs(x[0] - p) ? y : x)); Object.assign(scene.cam, near[1]) }
      // night falls while nobody answers, and lifts when somebody does
      const night = ease(part(p, M.leave - 0.012, M.leave + 0.022)) * (1 - ease(part(p, M.rewind - 0.012, M.rewind + 0.022))); scene.setTheme(DAY, NIGHT, night)
      const text = night > 0.5 ? '#eaf3f1' : '#08282e'; root.current!.style.setProperty('--say', text); root.current!.style.setProperty('--ground', scene.ground); const de = document.documentElement.style; de.setProperty('--head', p > 0.995 ? '#08282e' : text); de.setProperty('--headbg', p > 0.999 ? 'var(--color-paper)' : 'transparent')
      // the clock
      const back = part(p, M.door2 + 0.05, M.rewind); let t = 0, van: [number, number] | null = null, heading = 0
      if (p < M.leave) t = 0; else if (p < M.door1) t = first.arrives * part(p, M.leave, M.door1); else if (p < M.refused) t = mix(first.arrives, second.leaves, part(p, M.door1 + 0.02, M.refused)); else if (p < M.door2 + 0.05) t = mix(second.leaves, second.arrives, part(p, M.refused, M.door2)); else if (p < M.rewind) t = second.arrives * (1 - ease(back)); else t = p < M.yes ? j.doctorAt * part(p, M.rewind + 0.02, M.ask + 0.025) : mix(j.doctorAt, j.total, part(p, M.yes, M.arrive))
      const story2 = p >= M.rewind
      const at = story2 ? along(j.route, t) : t <= first.arrives ? along(first.route, t) : t < second.leaves ? along(first.route, 1e9) : along(second.route, t - second.leaves); if (p > M.calm) { van = at.pos; heading = at.heading }
      scene.setVan(van, heading, scene.cam.dist * (phone ? 0.085 : 0.075))
      if (minutes.current) minutes.current.textContent = String(round(t)); if (clock.current) clock.current.style.opacity = String(part(p, M.call, M.leave) * (1 - part(p, 0.985, 1)))
      scene.setMinutes(p < M.calm ? intro.min : p < M.call ? mix(intro.min, 0, ease(part(p, M.calm, M.call))) : p > M.arrive ? mix(Math.max(t, 0.01), 130, ease(part(p, M.arrive, 1))) : t, p < M.calm ? (intro.min > 90 ? 0 : 1) : 1)
      // the old way
      const oldOn = p > M.call && !story2 ? 1 : 0, red = '#ff5b50'
      scene.stylePath('a', { color: p > M.door1 ? red : text, from: 0, to: oldOn ? part(p, M.call, M.leave + 0.03) : 0, alpha: oldOn * (p > M.refused ? 0.45 : 1) * (1 - back), width: 1.5 })
      scene.stylePath('b', { color: text, to: part(p, M.refused, M.refused + 0.05), alpha: p > M.refused && !story2 ? 1 - back : 0, width: 1.5 })
      // three at once
      const asked = part(p, M.rewind + 0.01, M.ask - 0.02)
      for (const a of askRoutes) { const done = story2 && t >= a.at - 0.05, chosen = a.id === j.id; scene.stylePath('ask-' + a.id, { color: done && chosen ? '#00724a' : '#b87400', to: asked, alpha: !story2 ? 0 : done && !chosen ? 0.16 : 1, pulse: story2 && !done, width: chosen && done ? 1.9 : 1.2 }) }
      const tall = scene.cam.dist * 0.1, grow = (a: number) => tall * ease(part(p, a, a + 0.03))
      for (const id of new Set([first.id, second.id, ...j.asks.map(a => a.id)])) {
        const ask = askRoutes.find(a => a.id === id)
        if (!story2) { if (id === first.id) tint(id, p > M.door1 ? 'no' : 'plain', p > M.door1 ? 'No ICU bed' : `Nearest, ${round(first.arrives)} min`, grow(M.call) * (1 - back)); else if (id === second.id) tint(id, p > M.door2 ? 'yes' : 'plain', p > M.door2 ? `Treated at minute ${round(story.oldTotal)}` : 'Next nearest', grow(M.refused) * (1 - back)); else tint(id, 'off', '', 0) }
        else if (ask) { const done = t >= ask.at - 0.05; tint(id, !done ? 'asked' : ask.state === 'yes' ? 'yes' : ask.state === 'no' ? 'no' : 'off', !done ? 'Asked' : ask.state === 'yes' ? 'Doctor says yes' : ask.state === 'no' ? 'Says no' : 'Released', p > 0.985 ? 0 : grow(M.rewind + 0.01)) }
      }
      for (const el of root.current!.querySelectorAll<HTMLElement>('[data-beat]')) { const [f, to] = el.dataset.beat!.split(',').map(Number), o = Math.min(part(p, f, f + 0.018), 1 - part(p, to - 0.018, to)); el.style.opacity = String(o); el.style.visibility = o > 0 ? 'visible' : 'hidden' }
      if (hero.current) { const o = 1 - part(p, 0.03, M.calm); hero.current.style.opacity = String(o); hero.current.style.visibility = o > 0 ? 'visible' : 'hidden' }
    }
    const ctx = gsap.context(() => {
      ScrollTrigger.create({ trigger: root.current, start: 'top top', end: 'bottom bottom', scrub: quiet ? true : 0.4, onUpdate: s => { p = s.progress; draw() } })
      const st = ScrollTrigger.create({ trigger: root.current, start: 'top top', end: 'bottom bottom' }); p = st.progress; draw()
      if (!quiet) { gsap.to(intro, { min: 110, duration: 3.4, ease: 'power2.in', onUpdate: () => { if (p < M.call) draw() } }); gsap.from('.hero-line', { yPercent: 105, duration: 1.1, ease: 'expo.out', stagger: 0.09, delay: 0.15 }); gsap.fromTo('.hero-title', { fontStretch: '75%' }, { fontStretch: '112%', duration: 1.5, ease: 'expo.out', delay: 0.15 }) }
    }, root)
    const re = () => draw(); addEventListener('resize', re)
    return () => { removeEventListener('resize', re); ctx.revert(); scene.dispose(); document.documentElement.style.removeProperty('--head'); document.documentElement.style.removeProperty('--headbg') }
  }, [story, city])
  const s = story, ids = s ? [...new Set([...s.old.map(o => o.id), ...s.jeeva.asks.map(a => a.id)])] : []
  const h2 = 'show text-4xl md:text-6xl', para = 'mt-4 max-w-md text-lg leading-snug md:text-xl'
  return <section ref={root} aria-label="How Jeeva works" className="relative h-[950vh] bg-haze motion-reduce:h-[560vh]" style={{ color: 'var(--say, var(--color-ink))' }}>
    {s && <div className="sr-only"><h2>A worked example</h2><p>A patient has a stroke at {s.place} at 6 pm. {s.old[0].name} is nearest, {round(s.old[0].arrives)} minutes away, but its ICU is full. The ambulance has to go on to {s.old[1].name}, and treatment starts at minute {round(s.oldTotal)}. With Jeeva, three hospitals are asked while the ambulance drives. A doctor at {s.jeeva.name} says yes at minute {round(s.jeeva.doctorAt)}, and the patient arrives at minute {round(s.jeeva.total)}. This case was picked to show the problem. Most trips gain nothing, and some lose time.</p></div>}
    <div className="sticky top-0 h-svh overflow-hidden">
      <div ref={stage} className="absolute inset-0" role="img" aria-label="Map of Mumbai's main roads, filling in outward from Sion Circle as minutes pass" />
      <div className="pointer-events-none absolute inset-0" aria-hidden="true">{ids.map(id => <div key={id} ref={e => { tags.current[id] = e }} className="tag" style={{ visibility: 'hidden' }}><div className="whitespace-nowrap rounded-lg px-3 py-1.5 text-sm font-semibold leading-tight shadow-lg shadow-black/10">{CITY.hospitals.find(h => h.id === id)!.name}<span className="block font-normal" /></div></div>)}</div>
      <div className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_top,var(--ground,transparent)_24%,transparent_52%)] opacity-90 md:bg-[linear-gradient(to_right,var(--ground,transparent)_12%,transparent_46%)]" />
      <div ref={hero} className="absolute inset-0 flex flex-col justify-end bg-[linear-gradient(to_top,var(--color-haze)_66%,transparent_86%)] px-5 pb-10 md:justify-center md:bg-[linear-gradient(to_right,var(--color-haze)_44%,transparent_72%)] md:px-10 md:pb-0 md:pt-16">
        <h1 className="hero-title show md:whitespace-nowrap text-[clamp(2.4rem,min(5.6vw,10.5svh),6rem)]">{['A map can find the', 'nearest hospital.', 'It can’t tell you which', 'one will say yes.'].map(l => <span key={l} className="block overflow-hidden pb-[.08em]"><span className="hero-line block">{l}</span></span>)}</h1>
        <div className="mt-7 grid max-w-md gap-6"><p className=" text-lg leading-snug md:text-xl">Jeeva asks three hospitals at once while the ambulance is already moving, then records whether that yes was kept.</p>
          <div className="flex gap-3"><a href="#try" onClick={onTry} className="rounded-xl bg-ink px-6 py-4 text-lg font-semibold text-paper">Try it now</a><a href="#/app" className="rounded-xl border-2 border-ink px-6 py-4 text-lg font-semibold">Open the app</a></div></div>
      </div>
      {error && <p role="alert" className="absolute left-5 top-24 rounded-lg bg-no px-4 py-3 font-medium text-white md:left-10">The road map did not load. Check the connection and reload the page.</p>}
      {flat && <p className="absolute left-5 top-24 max-w-sm rounded-lg bg-paper px-4 py-3 md:left-10">This browser cannot draw the 3D map. The rest of the page and the app still work.</p>}
      <div ref={clock} className="absolute right-5 top-24 text-right opacity-0 md:right-10" aria-hidden="true"><span ref={minutes} className="show num block text-6xl md:text-9xl">0</span><span className="text-lg font-medium">min<span className="hidden md:inline">utes since pick-up</span></span></div>
      {s && <>
        <Beat from={M.call - 0.03} to={M.leave}><h2 className={h2}>6 pm. A stroke at {s.place}.</h2><p className={para}>The ambulance has the patient. The map knows the main roads. It knows nothing about the hospitals.</p></Beat>
        <Beat from={M.leave} to={M.door1}><h2 className={h2}>So it drives to the nearest.</h2><p className={para}>{s.old[0].name} is {round(s.old[0].arrives)} minutes away in evening traffic. The city fills in as far as the ambulance could have reached.</p></Beat>
        <Beat from={M.door1} to={M.refused + 0.01}><h2 className={h2}>The ICU is already full.</h2><p className={para}>Nobody told the map. The patient is taken in, assessed and brought back out, while someone starts phoning.</p></Beat>
        <Beat from={M.refused + 0.01} to={M.door2 + 0.055}><h2 className={h2}>The second door opens at minute {round(s.oldTotal)}.</h2><p className={para}>{s.old[1].name} had a bed the whole time.</p></Beat>
        <Beat from={M.door2 + 0.055} to={M.rewind + 0.01}><h2 className={h2}>Go back to the start.</h2></Beat>
        <Beat from={M.rewind + 0.01} to={M.ask + 0.01}><h2 className={h2}>Ask three at once.</h2><p className={para}>Jeeva leaves toward the best guess straight away. Three hospitals that can treat a stroke get the same question on the way.</p></Beat>
        <Beat from={M.ask + 0.01} to={M.yes + 0.04}><h2 className={h2}>A doctor says yes at minute {round(s.jeeva.doctorAt)}.</h2><p className={para}>One says no and costs nothing. One is released. No bed was held while asking.</p></Beat>
        <Beat from={M.yes + 0.04} to={0.985}><h2 className={h2}>First door, minute {round(s.jeeva.total)}.</h2><p className={para}>Same patient, same roads, same hospitals. This case was picked to show the problem. <a className="pointer-events-auto underline underline-offset-4" href="#test" onClick={e => { e.preventDefault(); document.getElementById('test')?.scrollIntoView() }}>Most trips gain nothing, and some lose time.</a></p></Beat>
      </>}
      <p className="absolute bottom-3 right-5 text-xs opacity-80 md:right-10">Real roads from OpenStreetMap. Invented hospitals.</p>
    </div>
  </section>
}
