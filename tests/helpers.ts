import fs from 'node:fs'
import { MUMBAI } from '../src/engine/mumbai.ts'
import { Reach, Roads } from '../src/engine/roads.ts'
import { Network, type LogLine } from '../src/engine/network.ts'
import { rng } from '../src/engine/sim.ts'
export const raw = JSON.parse(fs.readFileSync(new URL('../public/mumbai-roads.json', import.meta.url), 'utf8'))
export const roads = new Roads(raw, MUMBAI.floods), reach = new Reach(roads, MUMBAI.hospitals)
export const EVENING = { hour: 18, rain: false }, NIGHT = { hour: 3, rain: false }, STORM = { hour: 18, rain: true }
export const make = (seed = 1) => { const log: LogLine[] = []; return { net: new Network(MUMBAI, roads, { reach, random: rng(seed), onLog: l => log.push(l) }), log } }
export const start = (net: Network, o = {}) => (net.run('create', { kind: 'ambulance', need: 'stroke', age: 'Adult', place: 'dadar', ...o } as never) as { code: string }).code
export const until = (net: Network, f: () => boolean, max = 300) => { for (let t = 0; t < max; t += 0.25) { if (f()) return true; net.tick(0.25) } return f() }
