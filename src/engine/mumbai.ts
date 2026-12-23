import type { Answer, CityPack, Hospital, Need } from './types.ts'
/**
 * City pack. Roads and place names are real. EVERY HOSPITAL IS INVENTED: names, beds, doctors and answers.
 * A refusal is a serious claim, so no real hospital appears here. A new city is a new file like this one, a road file, and one line in city.ts.
 */
const y = (daysAgo: number, minutes: number, kept: boolean | null = true): Answer => ({ daysAgo, answer: 'yes', minutes, kept })
const n = (daysAgo: number, minutes: number): Answer => ({ daysAgo, answer: 'no', minutes, kept: null })
const q = (daysAgo: number): Answer => ({ daysAgo, answer: 'silent', minutes: null, kept: null })
const ALL: Need[] = ['stroke', 'stemi', 'trauma', 'obstetric', 'general']
const h = (id: string, name: string, area: string, lat: number, lng: number, can: Need[], report: Hospital['report'], history: Answer[], manner: Hospital['manner']): Hospital => ({ id, name, area, lat, lng, can, report, history, manner })

export const MUMBAI: CityPack = {
  id: 'mumbai', name: 'Mumbai', roadFile: 'mumbai-roads.json',
  hospitals: [
    h('saltpan', 'Saltpan Hospital', 'Wadala', 19.0195, 72.866, ['stroke', 'stemi', 'trauma', 'general'], { beds: 1, doctorOn: true, ageMin: 52 }, [n(1, 4), n(2, 4), y(5, 4, false), n(6, 3), y(9, 4)], { answer: 'no', minutes: 3, reason: 'ICU full since the last report', keeps: false }),
    h('tidewater', 'Tidewater General', 'Parel', 19.0045, 72.8415, ALL, { beds: 2, doctorOn: true, ageMin: 9 }, [y(1, 3), y(2, 4), n(4, 3), y(7, 2), y(11, 3), n(13, 4)], { answer: 'yes', minutes: 4, keeps: true }),
    h('bellbuoy', 'Bellbuoy Trust Hospital', 'Byculla', 18.9765, 72.833, ['stemi', 'trauma', 'obstetric', 'general'], { beds: 3, doctorOn: true, ageMin: 31 }, [q(1), y(3, 5), n(5, 4), q(8), y(10, 5)], { answer: 'silent', minutes: 0, keeps: true }),
    h('northmole', 'North Mole Medical College', 'Fort', 18.9385, 72.8365, ALL, { beds: 4, doctorOn: true, ageMin: 6 }, [y(1, 2), y(4, 2), y(6, 3), y(12, 2)], { answer: 'yes', minutes: 2, keeps: true }),
    h('causeway', 'Causeway Heart and Neuro', 'Mahim', 19.0385, 72.8425, ['stroke', 'stemi'], { beds: 2, doctorOn: true, ageMin: 4 }, [y(1, 2), y(2, 2), y(5, 3), n(9, 2), y(10, 2)], { answer: 'yes', minutes: 3, keeps: true }),
    h('mangrove', 'Mangrove Bay Hospital', 'Bandra West', 19.056, 72.831, ['stroke', 'stemi', 'obstetric', 'general'], null, [y(2, 6, false), y(4, 5, false), y(8, 4), n(10, 6)], { answer: 'yes', minutes: 4, keeps: false }),
    h('brickline', 'Brickline Community Hospital', 'Kurla', 19.0705, 72.8795, ['general', 'obstetric'], { beds: 5, doctorOn: true, ageMin: 18 }, [y(1, 3), y(3, 3), y(4, 4)], { answer: 'yes', minutes: 3, keeps: true }),
    h('hangar', 'Hangar Road Trauma Centre', 'Santacruz East', 19.0815, 72.859, ['trauma', 'general'], { beds: 2, doctorOn: true, ageMin: 11 }, [y(1, 2), y(2, 1), n(3, 2), y(8, 2), y(9, 2)], { answer: 'yes', minutes: 2, keeps: true }),
    h('copperpod', 'Copperpod Hospital', 'Vile Parle', 19.102, 72.8445, ['stemi', 'trauma', 'obstetric', 'general'], { beds: 0, doctorOn: true, ageMin: 7 }, [n(1, 2), y(4, 3), y(7, 2), n(12, 2)], { answer: 'no', minutes: 2, reason: 'No bed free', keeps: true }),
    h('lighthouse', 'Lighthouse Institute', 'Andheri West', 19.129, 72.8305, ALL, { beds: 5, doctorOn: true, ageMin: 3 }, [y(1, 1), y(2, 2), y(3, 2), y(6, 1), y(9, 2)], { answer: 'yes', minutes: 2, keeps: true }),
    h('quarry', 'Quarry Lane Hospital', 'Andheri East', 19.116, 72.873, ['stroke', 'trauma', 'general'], { beds: 2, doctorOn: false, ageMin: 14 }, [n(2, 3), n(3, 3), y(6, 4)], { answer: 'no', minutes: 3, reason: 'Specialist not on duty', keeps: true }),
    h('flyover', 'Flyover General', 'Ghatkopar', 19.087, 72.907, ['trauma', 'obstetric', 'general'], { beds: 1, doctorOn: true, ageMin: 24 }, [y(1, 4), q(3), y(5, 5), n(7, 4)], { answer: 'yes', minutes: 4, keeps: true }),
    h('pumphouse', 'Pumphouse Medical Centre', 'Powai', 19.118, 72.909, ['stroke', 'stemi', 'general', 'obstetric'], { beds: 3, doctorOn: true, ageMin: 5 }, [y(1, 2), y(4, 2), y(8, 3)], { answer: 'yes', minutes: 3, keeps: true }),
    h('foothill', 'Foothill Hospital', 'Mulund', 19.171, 72.952, ALL, { beds: 3, doctorOn: true, ageMin: 8 }, [y(2, 3), y(6, 2), n(8, 3)], { answer: 'yes', minutes: 3, keeps: true }),
    h('bridgehead', 'Bridgehead Hospital', 'Vashi', 19.0745, 72.999, ALL, { beds: 4, doctorOn: true, ageMin: 12 }, [y(1, 3), y(5, 2), y(9, 3), n(11, 3)], { answer: 'yes', minutes: 3, keeps: true }),
    h('tramway', 'Tramway Gate Hospital', 'Borivali', 19.23, 72.858, ALL, { beds: 2, doctorOn: true, ageMin: 16 }, [y(3, 3), y(7, 4)], { answer: 'yes', minutes: 4, keeps: true }),
  ],
  // Real waterlogging spots named in the problem statement and news; positions and sizes are approximate, closures are simulated.
  floods: [
    { id: 'hindmata', name: 'Hindmata', lat: 19.0108, lng: 72.8442, radiusM: 320 },
    { id: 'kurla', name: 'Kurla, LBS Marg', lat: 19.0728, lng: 72.8826, radiusM: 380 },
    { id: 'milan', name: 'Milan Subway', lat: 19.0786, lng: 72.8409, radiusM: 260 },
  ],
  places: [
    { id: 'sion', label: 'Sion Circle', lat: 19.0397, lng: 72.864 },
    { id: 'dadar', label: 'Dadar TT Circle', lat: 19.0178, lng: 72.8478 },
    { id: 'dharavi', label: 'Dharavi, 90 Feet Road', lat: 19.0434, lng: 72.8545 },
    { id: 'kurla', label: 'Kurla Station Road', lat: 19.0652, lng: 72.8791 },
    { id: 'chembur', label: 'Chembur Naka', lat: 19.0622, lng: 72.9005 },
    { id: 'jogeshwari', label: 'Jogeshwari, WEH', lat: 19.1365, lng: 72.8565 },
    { id: 'colaba', label: 'Colaba Causeway', lat: 18.9185, lng: 72.8285 },
  ],
}
