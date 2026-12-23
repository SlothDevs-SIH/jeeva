import type { Need } from './types.ts'
/** Every number the product assumes lives here, so a judge or a doctor can read and change it. */
export const P = {
  /**
   * Ambulance speed on an empty road, km/h, by OSM class: motorway, trunk, primary, secondary, tertiary.
   * Set so a cross-city trip averages about 44 km/h when empty and 22 in the evening peak: Mumbai traffic (34 and 16.9 km/h,
   * TomTom Traffic Index 2025) times 1.3 for an ambulance. The 1.3 and the split by road class are assumptions.
   */
  freeKmh: [72, 56, 44, 37, 30],
  linkFactor: 0.7,
  /** Share of the free speed left in each hour. Only the evening dip is anchored to a source; the rest of the curve is assumed. */
  hour: [1, 1, 1, 1, 1, 0.98, 0.92, 0.82, 0.68, 0.6, 0.62, 0.68, 0.72, 0.74, 0.74, 0.7, 0.64, 0.56, 0.5, 0.52, 0.6, 0.74, 0.88, 0.96],
  /** Moderate rain makes trips about 1.4 times longer (range 1.1 to 1.9). */
  rainFactor: 0.71,
  /** A waterlogged road counts as this many times slower, so it is used only if every way round is worse. Assumption. */
  floodSlowdown: 15,
  /** Minutes lost at a hospital that turns the patient away, before the ambulance can leave again.
   *  Sources give 11 (handover) to 23 (Mumbai inter-facility); 15 is an assumption between them. */
  handoverMin: 15,
  lines: 3,
  /** Minutes one hospital gets to answer before the next one is asked. */
  answerMin: 8,
  /** Good news goes stale fast, bad news sticks. Minutes until a report loses half its weight. Assumptions, as are the priors below. */
  goodHalfLife: 15, badHalfLife: 45,
  recordHalfLifeDays: 14,
  priorYes: 0.4, priorKept: 0.9, priorN: 2,
  /** Extra drive allowed past the nearest capable hospital. Placeholder: a medical lead must set these. */
  bypassCapMin: { stroke: 15, stemi: 20, trauma: 15, obstetric: 15, general: 10 } as Record<Need, number>,
  /** Simulation only: a hospital's median time to answer. Assumption; one Indonesian mean is 9.1. */
  answerMedian: 5,
  caseLifeMin: 120, afterOutcomeMin: 20,
}
