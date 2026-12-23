import { useEffect, useRef, useState } from 'react'
import gsap from 'gsap'
import { ScrollTrigger } from 'gsap/ScrollTrigger'
import Lenis from 'lenis'
import { calm, loadRoads } from '../lib/roads.ts'
import type { Reach, Roads } from '../engine/roads.ts'
import Journey from './Journey.tsx'
import Kept from './Kept.tsx'
import TryIt from './TryIt.tsx'
import Lab from './Lab.tsx'
import Facts from './Facts.tsx'
gsap.registerPlugin(ScrollTrigger)
export interface City { roads: Roads; reach: Reach }

export const Mark = ({ className = '' }) => <svg viewBox="0 0 48 24" className={className} aria-hidden="true"><path d="M2 14h9l4-10 8 18 5-12 3 4h15" fill="none" stroke="currentColor" strokeWidth="3.6" strokeLinecap="round" strokeLinejoin="round" /></svg>

export default function Landing() {
  const [city, setCity] = useState<City | null>(null), [error, setError] = useState(false), lenis = useRef<Lenis | null>(null)
  useEffect(() => { loadRoads().then(setCity, () => setError(true)) }, [])
  useEffect(() => {
    if (calm()) return
    const l = (lenis.current = new Lenis({ lerp: 0.12 })), tick = (t: number) => l.raf(t * 1000); l.on('scroll', ScrollTrigger.update); gsap.ticker.add(tick); gsap.ticker.lagSmoothing(0)
    return () => { gsap.ticker.remove(tick); l.destroy() }
  }, [])
  const go = (id: string) => (e: React.MouseEvent) => { e.preventDefault(); const el = document.getElementById(id); if (!el) return; if (lenis.current) lenis.current.scrollTo(el, { offset: -72 }); else el.scrollIntoView(); el.focus({ preventScroll: true }) }
  return <div className="overflow-x-clip">
    <a href="#try" onClick={go('try')} className="skip rounded-lg bg-ink px-4 py-3 font-semibold text-paper">Skip the story and try it</a>
    <header id="top" className="fixed inset-x-0 top-0 z-50 flex h-18 items-center gap-8 px-5 md:px-10" style={{ color: 'var(--head, var(--color-ink))', background: 'var(--headbg, transparent)' }}>
      <a href="#top" onClick={e => { e.preventDefault(); lenis.current ? lenis.current.scrollTo(0) : scrollTo(0, 0) }} className="flex items-center gap-2.5" aria-label="Jeeva, back to top"><Mark className="w-10" /><span className="show wide text-2xl">Jeeva</span></a>
      <nav aria-label="Sections" className="ml-auto hidden gap-7 font-medium md:flex">{[['promise', 'Kept promises'], ['try', 'Try it'], ['test', 'Test it'], ['real', 'What is real']].map(([id, l]) => <a key={id} href={'#' + id} onClick={go(id)} className="underline-offset-8 hover:underline">{l}</a>)}</nav>
      <a href="#/app" className="ml-auto rounded-xl border-2 border-current px-4 py-2 font-semibold md:ml-0">Open the app</a>
    </header>
    <main>
      <Journey city={city} error={error} onTry={go('try')} />
      <div className="relative z-10 bg-paper">
        <Kept city={city} /><TryIt city={city} /><Lab /><Facts />
      </div>
    </main>
    <footer className="relative z-10 overflow-hidden bg-ink px-5 pb-10 pt-20 text-haze md:px-10">
      <p className="show max-w-4xl text-4xl md:text-6xl">Run the Jeeva server and use two devices. Be the crew on one and the hospital on the other.</p>
      <div className="mt-8 flex flex-wrap gap-3"><a href="#/crew" className="rounded-xl bg-haze px-6 py-4 text-lg font-semibold text-ink">Open the crew screen</a><a href="#/hospital" className="rounded-xl border-2 border-haze px-6 py-4 text-lg font-semibold">Open a hospital phone</a></div>
      <p className="show wide mt-24 -scale-x-100 select-none whitespace-nowrap text-center text-[13.2vw] leading-none opacity-90" aria-hidden="true">JEEVA</p>
      <p className="mx-auto mt-3 max-w-md text-center text-haze/80">Ambulances write their name in reverse so the driver ahead can read it in the mirror.</p>
      <div className="mt-16 flex flex-wrap justify-between gap-4 text-sm text-haze/80"><p>A student prototype by team SlothDev. Not for real emergencies: call 108 or 112.</p><p>Roads: <a className="underline" href="https://www.openstreetmap.org/copyright" rel="noreferrer" target="_blank">OpenStreetMap contributors</a>, ODbL. Hospitals are invented.</p></div>
    </footer>
  </div>
}
