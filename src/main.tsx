import { Component, lazy, StrictMode, Suspense, useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
const Landing = lazy(() => import('./landing/Landing.tsx')), App = lazy(() => import('./app/App.tsx'))

class Guard extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }; static getDerivedStateFromError() { return { failed: true } }
  render() { return this.state.failed ? <main className="mx-auto max-w-lg p-8"><h1 className="show text-4xl">This screen stopped working</h1><p className="mt-4 text-lg">Open cases are safe on the server. Reload to carry on. If a patient is waiting, phone the hospital directly.</p><button onClick={() => location.reload()} className="mt-6 min-h-14 rounded-xl bg-ink px-6 text-lg font-semibold text-paper">Reload</button></main> : this.props.children }
}
export function useHash() { const [h, set] = useState(location.hash); useEffect(() => { const f = () => set(location.hash); addEventListener('hashchange', f); return () => removeEventListener('hashchange', f) }, []); return h }
function Root() { const h = useHash(), app = h.startsWith('#/'); useEffect(() => { if (app) scrollTo(0, 0) }, [app]); return <Suspense fallback={<div className="grid min-h-svh place-items-center text-lg text-tide" role="status">Loading Jeeva</div>}>{app ? <App hash={h} /> : <Landing />}</Suspense> }
createRoot(document.getElementById('root')!).render(<StrictMode><Guard><Root /></Guard></StrictMode>)
if ('serviceWorker' in navigator && import.meta.env.PROD) addEventListener('load', () => {
  // Hand every file this page used to the offline copy, plus the map the crew screen opens later.
  navigator.serviceWorker.register('./sw.js').then(() => navigator.serviceWorker.ready).then(async r => { await Promise.all([import('./app/App.tsx'), import('./app/CityMap.tsx')]); r.active?.postMessage({ keep: performance.getEntriesByType('resource').map(e => e.name).filter(u => u.startsWith(location.origin) && u.includes('/assets/')) }) }).catch(() => {})
})
