import type { FamilyView } from '../engine/network.ts'
import type { Signal } from '../lib/link.ts'
import { mins, Note } from './ui.tsx'
import { useWords } from './words.ts'
export default function Family({ view: v, signal }: { view: FamilyView | { gone: true }; signal: Signal }) {
  const t = useWords(); if ('gone' in v) return <main className="mx-auto max-w-xl p-6 pt-16"><h1 className="show text-4xl">This link has ended</h1><p className="mt-3 text-lg text-tide">Links stop working soon after the patient is in care. Ask the ambulance crew or the hospital’s front desk.</p></main>
  const head = { finding: t('fFinding'), 'on-the-way': t('fWay'), arrived: t('fArrived'), 'in-care': t('fCare'), closed: 'This trip was closed by the crew' }[v.state]
  return <main className="mx-auto grid max-w-xl content-start gap-6 p-6 pt-12" aria-live="polite">{!signal.online && <Note tone="wait">{t('noSignal')}</Note>}
    <h1 className="show text-4xl">{head}</h1>{v.hospital && <p className="text-3xl font-semibold">{v.hospital}<span className="block text-xl font-normal text-tide">{v.area}</span></p>}
    {v.eta !== null && <p><span className="show num text-8xl">{mins(v.eta)}</span> <span className="text-xl">{t('min')}</span></p>}{v.changed && v.hospital && <Note tone="wait">{t('fChanged')}</Note>}
    {v.state !== 'in-care' && v.state !== 'closed' && <p className="text-lg">{t('fDrive')}</p>}</main>
}
