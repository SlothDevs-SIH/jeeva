import { useCallback, useEffect, useState } from 'react'
import { Network } from '../engine/network.ts'
import { CITY } from '../engine/city.ts'
import { NEEDS } from '../engine/needs.ts'
import type { Need } from '../engine/types.ts'
import { LocalLink, type Crew, type Views } from '../lib/link.ts'
import { Choice } from '../app/ui.tsx'
import { CrewCase } from '../app/Crew.tsx'
import HospitalDesk from '../app/Hospital.tsx'
import type { City } from './Landing.tsx'

export default function TryIt({ city }: { city: City | null }) {
  const [link, setLink] = useState<LocalLink | null>(null), [code, setCode] = useState<string | null>(null), [crew, setCrew] = useState<Crew | null>(null), [desk, setDesk] = useState<Views['hospital'] | null>(null), [need, setNeed] = useState<Need>('stroke')
  const [phone, setPhone] = useState<string | null>(null)
  useEffect(() => { if (!city) return; const l = new LocalLink(new Network(CITY, city.roads, { reach: city.reach }), 0.4); setLink(l); return () => l.stop() }, [city])
  const begin = useCallback(async () => { if (!link) return; link.net.run('reset', {}); setCrew(null); setDesk(null); const r = await link.act('create', { kind: 'ambulance', need, age: 'Adult', place: 'chembur' }); setCode(r.code!); setPhone(link.net.cases[0].asks[0].id) }, [link, need])
  useEffect(() => { if (!link || !code) return; const a = link.watch('crew', code, v => { if (!('gone' in v)) setCrew(v) }, () => {}), b = phone ? link.watch('hospital', phone, v => { if (!('gone' in v)) setDesk(v) }, () => {}) : undefined; return () => { a(); b?.() } }, [link, code, phone])
  const sig = { online: true, at: Date.now() }
  return <section id="try" tabIndex={-1} className="bg-haze px-5 py-28 outline-none md:px-10 lg:py-40"><div className="mx-auto max-w-7xl">
    <div className="grid gap-6 lg:grid-cols-2 lg:items-end"><h2 className="show text-5xl md:text-6xl">You are the hospital. Answer the phone.</h2><p className="max-w-lg text-xl leading-snug lg:justify-self-end">These are the real screens, running the real rules in your browser. Say yes and the crew can choose you. Say no and watch the ambulance change course.</p></div>
    <div className="mt-8 flex flex-wrap items-center gap-2">
      <Choice label="Emergency" hideLabel cols="sm:grid-cols-3" value={need} onPick={setNeed} items={(['stroke', 'stemi', 'trauma'] as Need[]).map(n => ({ id: n, label: NEEDS[n].label }))} /><button onClick={begin} disabled={!link} className="min-h-14 rounded-2xl bg-yes px-6 text-lg font-semibold text-white disabled:bg-line disabled:text-ink">{code ? 'Start again' : 'Send the ambulance'}</button></div>
    <div className="mt-10 grid gap-10 lg:grid-cols-2">{[['The ambulance crew', crew && link ? <CrewCase embed night view={crew} signal={sig} act={link.act} waiting={0} onNew={begin} /> : null], [desk ? `The phone at ${desk.name}` : 'The hospital phone', desk && link ? <HospitalDesk embed view={desk} act={link.act} signal={sig} /> : null]].map(([title, body], i) => <figure key={i} className="min-w-0"><figcaption className="mb-3 text-lg font-semibold">{title}</figcaption><div className="night h-[44rem] overflow-hidden rounded-[2rem] border-[10px] border-[#08282e] bg-haze text-ink"><div data-lenis-prevent className="h-full overflow-y-auto">{body ?? <div className="grid h-full place-items-center p-8 text-center"><p className="max-w-xs text-xl">{i ? 'It will ring when a request arrives.' : 'Choose an emergency at Chembur and press Send the ambulance.'}</p></div>}</div></div></figure>)}</div>
  </div></section>
}
