import type { Need } from './types.ts'
export const NEEDS: Record<Need, { label: string; short: string; requires: string; bed: string; doctor: string }> = {
  stroke: { label: 'Stroke', short: 'Stroke', requires: 'CT scan and a stroke doctor', bed: 'ICU bed', doctor: 'stroke doctor' },
  stemi: { label: 'Heart attack', short: 'Heart', requires: 'Cath lab and a cardiologist', bed: 'cardiac bed', doctor: 'cardiologist' },
  trauma: { label: 'Major injury', short: 'Injury', requires: 'Trauma surgeon and blood', bed: 'trauma bay', doctor: 'trauma surgeon' },
  obstetric: { label: 'Childbirth emergency', short: 'Childbirth', requires: 'Operating theatre and blood', bed: 'delivery theatre', doctor: 'obstetrician' },
  general: { label: 'Other emergency', short: 'Other', requires: 'Emergency bed and a doctor', bed: 'emergency bed', doctor: 'emergency doctor' },
}
export const NEED_IDS = Object.keys(NEEDS) as Need[]
