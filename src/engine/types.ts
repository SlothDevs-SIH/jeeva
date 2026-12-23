export type Need = 'stroke' | 'stemi' | 'trauma' | 'obstetric' | 'general'
export type Age = 'Child' | 'Adult' | 'Older adult'
export interface Conditions { hour: number; rain: boolean }
export interface Answer { daysAgo: number; answer: 'yes' | 'no' | 'silent'; minutes: number | null; kept: boolean | null }
/** What a hospital last told the network about itself. ageMin counts up until it reports again. */
export interface Report { beds: number; doctorOn: boolean; ageMin: number }
export interface Hospital {
  id: string; name: string; area: string; lat: number; lng: number
  can: Need[]
  history: Answer[]
  report: Report | null
  /** How the stand-in answers when no person is holding this hospital's phone. */
  manner: { answer: 'yes' | 'no' | 'silent'; minutes: number; reason?: string; keeps: boolean }
}
export interface Flood { id: string; name: string; lat: number; lng: number; radiusM: number }
export interface Place { id: string; label: string; lat: number; lng: number }
export interface CityPack { id: string; name: string; roadFile: string; hospitals: Hospital[]; floods: Flood[]; places: Place[] }
export interface RawRoads { source: string; extracted: string; q: number; nodes: number[]; edges: number[][]; names: string[]; coast: number[][] }
