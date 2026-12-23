import { useEffect, useRef, useState } from 'react'
import { LocateFixed } from 'lucide-react'
import { CityScene, DAY, NIGHT } from '../city/CityScene.ts'
import { along, type Roads } from '../engine/roads.ts'
import type { Crew } from '../lib/link.ts'
import { CITY } from '../engine/city.ts'
import { calm, loadRoads } from '../lib/roads.ts'
import { useWords } from './words.ts'

/** The case drawn on real roads. `progress` may run ahead of the last server message when there is no signal. */
export default function CityMap({ view, progress, night, small }: { view: Crew; progress: number; night: boolean; small?: boolean }) {
  const host = useRef<HTMLDivElement>(null), scene = useRef<CityScene | null>(null), els = useRef<Record<string, HTMLDivElement | null>>({}), follow = useRef(true), now = useRef({ p: progress, at: 0 }), key = useRef('')
  const [roads, setRoads] = useState<Roads | null>(null), [flat, setFlat] = useState(false), [lost, setLost] = useState(false), t = useWords()
  useEffect(() => { loadRoads().then(r => setRoads(r.roads), () => setFlat(true)) }, [])
  useEffect(() => {
    if (!roads || !host.current) return; let s: CityScene; try { s = new CityScene(host.current, roads) } catch { setFlat(true); return }
    s.still = calm(); s.setMinutes(1e5, 0); s.cam.tilt = 38; s.cam.turn = 0; s.offset = [0, 0.09]; if (!small) s.enableHand(() => { follow.current = false; setLost(true) }); scene.current = s; key.current = ''; return () => { scene.current = null; s.dispose() }
  }, [roads, small])
  useEffect(() => { scene.current?.setTheme(night ? NIGHT : DAY) }, [night, roads])
  now.current = { p: progress, at: performance.now() }
  const live = view.asks.filter(a => a.state !== 'released' || a.id === view.heading), shown = CITY.hospitals.filter(h => live.some(a => a.id === h.id) || h.id === view.heading)
  useEffect(() => {
    const s = scene.current; if (!s) return; const pts = view.legs.flatMap((l, i) => (i ? l.pts.slice(1) : l.pts)), sure = !!view.confirmed
    s.setPath('route', String(view.routeId), pts.length > 1 ? pts : null, { color: sure ? (night ? '#35d594' : '#00724a') : night ? '#ffc043' : '#b87400', width: 1.7, pulse: view.moving && !sure && !view.arrived })
    for (const h of CITY.hospitals) { const el = els.current[h.id]; if (!shown.includes(h) || !el) { s.setLabel(h.id, null); continue } const st = view.asks.find(a => a.id === h.id)?.state; s.setLabel(h.id, el, h.lat, h.lng, 0.9, st === 'accepted' ? (night ? '#35d594' : '#00724a') : st === 'no' || st === 'silent' ? (night ? '#ff7a6e' : '#c4231b') : night ? '#a3bdbd' : '#3b5b61') }
    const box = () => { const p: [number, number][] = [view.pos, ...shown.map((h): [number, number] => [h.lat, h.lng])]; return s.frame(p, 1.45, 38) }
    let from = { ...s.cam }, to = box(), k = key.current ? 1 : 0; const want = [view.heading, view.confirmed, view.round, live.map(a => a.id).join()].join('|'); if (want !== key.current) { key.current = want; k = 0; from = { ...s.cam }; if (s.still) k = 1 } if (k === 1 && follow.current) Object.assign(s.cam, to)
    s.beforeFrame = () => {
      const ahead = view.moving && !view.arrived ? Math.min(0.5, ((performance.now() - now.current.at) / 1000) * view.pace) : 0, at = view.legs.length ? along({ legs: view.legs }, now.current.p + ahead) : null
      s.setVan(at && at.leg >= 0 ? at.pos : view.pos, at?.heading ?? 0, Math.max(0.7, s.cam.dist * 0.065))
      if (k < 1 && follow.current) { k = Math.min(1, k + 0.03); const e = 1 - (1 - k) ** 3; for (const n of ['lat', 'lng', 'dist', 'tilt', 'turn'] as const) s.cam[n] = from[n] + (to[n] - from[n]) * e }
    }
    s.touch()
  })
  if (flat) return <div className="grid h-full place-items-center p-6 text-center text-tide">The map cannot be drawn here. Directions and hospital answers still work.</div>
  return <div className="absolute inset-0 overflow-hidden"><div ref={host} className="absolute inset-0" role="img" aria-label={`Map: ambulance and ${shown.length} hospitals`} />
    <div className="pointer-events-none absolute inset-0" aria-hidden="true">{shown.map(h => { const a = view.asks.find(x => x.id === h.id), st = a?.state; return <div key={h.id} ref={e => { els.current[h.id] = e }} className="tag"><div className={`${(small || innerWidth < 700) && h.id !== view.heading && st !== 'accepted' ? 'hidden ' : ''}whitespace-nowrap rounded-lg px-2.5 py-1 text-sm font-semibold leading-tight ${st === 'accepted' ? 'bg-yes on-yes' : st === 'no' || st === 'silent' ? 'bg-no on-no' : 'bg-paper text-ink'}`}>{h.name}{st && <span className="block font-normal">{t(st)}</span>}</div></div> })}</div>
    {lost && <button onClick={() => { follow.current = true; key.current = ''; setLost(false) }} className="absolute right-3 top-3 grid size-14 place-items-center rounded-2xl bg-paper text-ink" aria-label="Show the whole trip"><LocateFixed /></button>}
    <p className="absolute bottom-1 left-2 text-[11px] text-tide">© OpenStreetMap contributors</p></div>
}
