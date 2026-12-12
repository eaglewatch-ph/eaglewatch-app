// scripts/guides/guide-world.mjs
//
// The synthetic people and places every staff-guide figure is captured
// against (public/guides/**, docs/guides/*.pdf). Shared by the seeders in
// scripts/guides/world/ and the capture scripts, so a figure and the rows
// behind it always agree.
//
// EVERYTHING HERE IS INVENTED. The guides were first captured on production
// data, which put real guards' and staff members' names into the repository
// (issue #1444). Never replace a value below with one copied from production,
// a reseed sheet or a screenshot: every name was screened against the real
// roster and McDonald's contact lists before it was added, phones use the
// unallocated 0900 range and e-mail addresses end in +synthetic (the lint:pii
// conventions). Site and client names read like real ones without being any
// Eagle Watch client.
//
// Ids are fixed so a re-seed is idempotent and `--revert` can find every row.
// Prefix 61de (≈ "guide"); the second group names the kind of row.

// pii-ok: a UUID template (fixed v4 groups), not a Pag-IBIG number
const id = (kind, n) => `61de${kind}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
export const guideId = id

export const GUIDE_EMAIL_DOMAIN = 'eaglewatch.test'

// ── Sign-in users ────────────────────────────────────────────────────────────
// Dedicated to the guides (not the e2e fixtures) so their display names can be
// ordinary names and their detachment scope is exactly the guide world.
export const GUIDE_ADMIN = {
  userId: id('a5e7', 1),
  email: `guide-admin@${GUIDE_EMAIL_DOMAIN}`,
  fullName: 'Teresita Manalastas',
  first: 'Teresita', middle: 'Villaroman', last: 'Manalastas',
}

export const GUIDE_SUPERVISOR = {
  userId: id('a5e7', 2),
  employeeId: id('e3b0', 1),
  email: `guide-supervisor@${GUIDE_EMAIL_DOMAIN}`,
  fullName: 'Lorenzo Dimaculangan',
  first: 'Lorenzo', middle: 'Bautista', last: 'Dimaculangan',
  guardCode: '90001',
  gender: 'male',
}

// ── Clients and detachments ─────────────────────────────────────────────────
export const CLIENTS = {
  harborview: { id: id('c11e', 1), name: 'Harborview Land Corporation' },
  lakeside: { id: id('c11e', 2), name: 'Lakeside Holdings, Inc.' },
  bayfront: { id: id('c11e', 3), name: 'Bayfront Logistics Corp.' },
}

// Coordinates are invented points in each city, not a real client's gate.
export const DETACHMENTS = {
  // The flagship: two office towers over a mall car park. Mirrors the shape the
  // guides describe (DC/ADC, tower + retail supervisors, ~16 guard posts).
  harborview: {
    id: id('de70', 1), name: 'Harborview Exchange', client: 'harborview',
    area: 'NCR', city: 'Makati City', address_1: '88 Harbor Avenue, Bel-Air',
    latitude: 14.5602, longitude: 121.0268,
    ds: ['07:00:00', '19:00:00'], ns: ['19:00:00', '07:00:00'],
  },
  lakeside: {
    id: id('de70', 2), name: 'Lakeside Commerce Hub', client: 'lakeside',
    area: 'NCR', city: 'Dalisay City', address_1: '12 Lakeshore Drive',
    latitude: 14.5310, longitude: 121.0712,
    ds: ['06:00:00', '18:00:00'], ns: ['18:00:00', '06:00:00'],
  },
  bayfront: {
    id: id('de70', 3), name: 'Bayfront Logistics Park', client: 'bayfront',
    area: 'NCR', city: 'Parañaque City', address_1: 'Lot 4 Seaside Boulevard',
    latitude: 14.4987, longitude: 120.9921,
    ds: ['08:00:00', '20:00:00'], ns: ['20:00:00', '08:00:00'],
  },
}

// ── People ──────────────────────────────────────────────────────────────────
// [last, first, middle, gender]. Display form is "Last, First M." (what
// employees.full_name holds in production).
const SUPERVISOR_NAMES = [
  ['Buenaventura', 'Isagani', 'Cortez', 'male'],     // DC — Harborview
  ['Lacsamana', 'Herminio', 'Dalisay', 'male'],      // ADC — Harborview
  ['Quiambao', 'Florante', 'Mendiola', 'male'],      // Tower 2 supervisor (DS)
  ['Nepomuceno', 'Wenceslao', 'Ibarra', 'male'],     // Retail supervisor (DS)
  ['Malabanan', 'Amparo', 'Siazon', 'female'],       // Tower 1 supervisor (NS)
  ['Resurreccion', 'Crisanto', 'Labrador', 'male'],  // Retail supervisor (NS)
]

const GUARD_NAMES = [
  ['Magbanua', 'Leopoldo', 'Sabado', 'male'],
  ['Villafuerte', 'Dionisio', 'Pantaleon', 'male'],
  ['Encarnacion', 'Eliseo', 'Tabuena', 'male'],
  ['Hilario', 'Gerardo', 'Sumulong', 'male'],
  ['Cabangbang', 'Jovito', 'Elizalde', 'male'],
  ['Yabut', 'Lamberto', 'Agoncillo', 'male'],
  ['Zaragoza', 'Melchor', 'Arellano', 'male'],
  ['Ilagan', 'Nicanor', 'Balagtas', 'male'],
  ['Sarmiento', 'Patricio', 'Valderrama', 'male'],
  ['Tolentino', 'Quirino', 'Escaño', 'male'],
  ['Umali', 'Saturnino', 'Lagman', 'male'],
  ['Alcaraz', 'Timoteo', 'Bernabe', 'male'],
  ['Galvez', 'Venancio', 'Pacheco', 'male'],
  ['Jaramillo', 'Zosimo', 'Regalado', 'male'],
  ['Dizon', 'Bernadette', 'Lualhati', 'female'],
  ['Mallari', 'Corazon', 'Agustin', 'female'],
  ['Sevilla', 'Estrella', 'Maglaya', 'female'],
  ['Fajardo', 'Felicidad', 'Rubio', 'female'],
  ['Templo', 'Leonora', 'Gatmaitan', 'female'],
  ['Bernal', 'Marisol', 'Cuenca', 'female'],
  ['Samonte', 'Natividad', 'Ocampo', 'female'],
  ['Lorenzana', 'Perla', 'Navarro', 'female'],
  ['Sabino', 'Rosalinda', 'Querubin', 'female'],
  ['Mercado', 'Soledad', 'Liwanag', 'female'],
  ['Basilio', 'Victoria', 'Dumlao', 'female'],
  ['Mangubat', 'Yolanda', 'Ferrer', 'female'],
  ['Abesamis', 'Arsenio', 'Malong', 'male'],
  ['Benitez', 'Baltazar', 'Corpuz', 'male'],
  ['Calaguas', 'Celestino', 'Barrion', 'male'],
  ['Dalusong', 'Demetrio', 'Fuentes', 'male'],
  ['Lumbao', 'Epifanio', 'Lagdameo', 'male'],
  ['Fronda', 'Fortunato', 'Macaraeg', 'male'],
  ['Gaspar', 'Graciano', 'Talavera', 'male'],
  ['Hizon', 'Honorato', 'Lapira', 'male'],
  // ↑ 34 at Harborview Exchange · ↓ 8 at Lakeside Commerce Hub
  ['Ignacio', 'Isidro', 'Manalo', 'male'],
  ['Javier', 'Jacinto', 'Ramos', 'male'],
  ['Tanglao', 'Leandro', 'Dela Rosa', 'male'],
  ['Pangan', 'Lucio', 'Panlilio', 'male'],
  ['Macatangay', 'Macario', 'Dimalanta', 'male'],
  ['Nolasco', 'Narciso', 'Valdez', 'male'],
  ['Olarte', 'Olegario', 'Tecson', 'male'],
  ['Pamintuan', 'Pacifico', 'Lising', 'male'],
  // ↓ 6 at Bayfront Logistics Park
  ['Quinto', 'Policarpio', 'Unson', 'male'],
  ['Rufino', 'Rogelio', 'Arcega', 'male'],
  ['Soriano', 'Silvestre', 'Pardo', 'male'],
  ['Tayag', 'Telesforo', 'Bañez', 'male'],
  ['Ugalde', 'Urbano', 'Lacap', 'male'],
  ['Velarde', 'Valeriano', 'Prieto', 'male'],
]

// Spare invented names for sections that need someone outside the rosters
// (an applicant in onboarding, a relief guard, a requester). Screened like the
// rest; take from the end so the list above never shifts.
export const SPARE_NAMES = [
  ['Zamora', 'Zacarias', 'Elepaño', 'male'],
  ['Ablaza', 'Anacleto', 'Gregorio', 'male'],
  ['Bayani', 'Bartolome', 'Ventura', 'male'],
  ['Custodio', 'Clemente', 'Lucero', 'male'],
  ['Dimaano', 'Dalmacio', 'Rivera', 'male'],
  ['Esguerra', 'Eustaquio', 'Lirio', 'male'],
  ['Florendo', 'Faustino', 'Medina', 'male'],
  ['Gonzaga', 'Gaudencio', 'Pineda', 'male'],
  ['Hernaez', 'Hilarion', 'Sotelo', 'male'],
  ['Infante', 'Ildefonso', 'Tagle', 'male'],
  ['Jacinto', 'Juanito', 'Ricafort', 'male'],
  ['Lacuesta', 'Lorenzo', 'Pascual', 'male'],
  ['Lansangan', 'Ludovico', 'Ylagan', 'male'],
  ['Madlangbayan', 'Maximo', 'Santiago', 'male'],
]

export function displayName(last, first, middle) {
  return middle ? `${last}, ${first} ${middle[0]}.` : `${last}, ${first}`
}

/** 0900-range mobile, unique per person index (lint:pii's synthetic phone form). */
export function syntheticPhone(n) {
  return `0900${String(10000000 + n).slice(1)}`.replace(/^(\d{4})(\d{3})(\d{4})$/, '$1 $2 $3')
}

function person([last, first, middle, gender], n, extra) {
  return {
    employeeId: id('e3b0', n),
    last, first, middle, gender,
    fullName: displayName(last, first, middle),
    guardCode: String(90000 + n),
    phone: syntheticPhone(n),
    ...extra,
  }
}

export const SUPERVISORS = SUPERVISOR_NAMES.map((p, i) => person(p, 10 + i, { detachment: 'harborview' }))

export const GUARDS = GUARD_NAMES.map((p, i) => person(p, 100 + i, {
  detachment: i < 34 ? 'harborview' : i < 42 ? 'lakeside' : 'bayfront',
}))

export const guardsAt = (key) => GUARDS.filter((g) => g.detachment === key)

// ── Harborview Exchange post pool (detachment_posts) ─────────────────────────
// Supervisory posts first, then guard posts. `shift`: DS | NS | BOTH.
// `quadrant` names the inspection area a guard post belongs to.
export const HARBORVIEW_POSTS = [
  { code: 'DC', name: 'Detachment Commander', shift: 'DS', command_role: 'dc' },
  { code: 'ADC', name: 'Asst. Detachment Commander', shift: 'NS', command_role: 'adc' },
  { code: 'T1S', name: 'Tower 1 Supervisor', shift: 'BOTH' },
  { code: 'T2S', name: 'Tower 2 Supervisor', shift: 'DS' },
  { code: 'RS', name: 'Retail Supervisor', shift: 'BOTH' },
  { code: 'P1', name: 'North Ramp Exit', shift: 'BOTH', quadrant: 'Tower 2' },
  { code: 'P2', name: 'Main Lobby Entrance', shift: 'BOTH', quadrant: 'Tower 1' },
  { code: 'P3', name: 'Vehicle Entrance', shift: 'BOTH', quadrant: 'Tower 2' },
  { code: 'P4', name: 'CCTV / FDAS Monitoring', shift: 'BOTH', quadrant: 'Tower 2' },
  { code: 'P5', name: 'Loading Bay', shift: 'DS', quadrant: 'Tower 2' },
  { code: 'P6', name: 'Service Elevator Lobby', shift: 'DS', quadrant: 'Tower 2' },
  { code: 'P7', name: 'South Ramp Exit', shift: 'BOTH', quadrant: 'Tower 1' },
  { code: 'P8', name: 'Retail Car Park Elevator', shift: 'DS', quadrant: 'Tower 1' },
  { code: 'P9', name: 'Drop-off Entrance/Exit', shift: 'BOTH', quadrant: 'Tower 1' },
  { code: 'P10', name: 'Roving / Perimeter', shift: 'BOTH', quadrant: 'Tower 1' },
  { code: 'P11', name: 'Basement 3 Parking', shift: 'DS', quadrant: 'Tower 1' },
  { code: 'P12', name: 'Basement 1 Mall Parking', shift: 'BOTH', quadrant: 'Retail' },
  { code: 'P13', name: 'Basement 2 Mall Parking', shift: 'DS', quadrant: 'Retail' },
  { code: 'P14', name: '2nd Floor South Wing', shift: 'DS', quadrant: 'Retail' },
  { code: 'P15', name: '2nd Floor North Wing', shift: 'DS', quadrant: 'Retail' },
  { code: 'P16', name: 'Tower 2 Lobby', shift: 'DS', quadrant: 'Tower 2' },
].map((p, i) => ({ ...p, id: id('b057', i + 1), display_order: i + 1 }))

export const QUADRANTS = ['Tower 1', 'Tower 2', 'Retail'].map((name, i) => ({ id: id('a4ea', i + 1), name, sort_order: i + 1 }))

// ── Dates ───────────────────────────────────────────────────────────────────
// Everything is relative to the capture day in Philippine time, so a figure
// captured on any date shows a believable "today".
export function todayPHT(now = new Date()) {
  return new Date(now.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/** `day` (YYYY-MM-DD) shifted by `n` days, anchored at noon UTC. */
export function addDays(day, n) {
  const d = new Date(`${day}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

/** The semi-monthly cut-off containing `day`: 1–15 or 16–end of month. */
export function cutoffOf(day) {
  const [y, m, d] = day.split('-').map(Number)
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const mm = String(m).padStart(2, '0')
  return d <= 15
    ? { start: `${y}-${mm}-01`, end: `${y}-${mm}-15` }
    : { start: `${y}-${mm}-16`, end: `${y}-${mm}-${String(last).padStart(2, '0')}` }
}

// ── The story's example days ────────────────────────────────────────────────
// The figures and the guide text point at particular days: the red 42% cell, the bunched round, the
// amber / red / sky Manhour cells, the late DAR. They are placed a fixed number of days BEFORE today,
// but the app's pages show only the CURRENT payroll cut-off (1-15 or 16-end), so a capture early in a
// cut-off would find them off the page or never seeded. The offsets are owned here, not in the modules
// that use them (those import them, and this file cannot import them back: they import it), so
// STORY_LOOKBACK below is computed from the very numbers that place the data and cannot drift from them.

/** Post Inspections (world/inspections.mjs, capture/inspections-admin.mjs via storyFor): days before today. */
export const INSPECTIONS_DAYS = {
  showcase: 2, // the drawer figure: late turnover + metal detector incomplete
  far: 6, // the filing ~350 m from the site
  bunch: 7, // Quiambao files five round-4 checks within 15 min of 18:00
  cellList: 9, // the cell-list figure (10 filings + 1 voided)
}

/**
 * Post Inspections: planned filed count for an area-day, '<shift>:<supervisory post>:<days before today>' →
 * checks filed (world/inspections.mjs). Anything not listed lands at 88-100%.
 */
export const INSPECTIONS_FILED = {
  'DS:T1S:4': 19, 'DS:T1S:11': 26, // 79% (amber) · over-filed 26/24
  'DS:T2S:9': 10, 'DS:T2S:5': 17, // 42% (red, the cell-list figure) · 71%
  'DS:T2S:7': 24, // the bunched end-of-shift day, otherwise complete
  'DS:RS:3': 0, 'DS:RS:2': 12, // the zero-check area-day · 75%
  'NS:T1S:8': 8, 'NS:T1S:10': 12, // 50% (red) · 75%
  'NS:RS:6': 3, 'NS:RS:2': 5, // 75% · over-filed 5/4 (the guide's example)
}

/** The three Manhour (DMC) columns the phone figure is framed on (world/dmc.mjs, capture/dmc.mjs): days before today. */
export const DMC_DAYS = { first: 5, middle: 4, last: 3 }

/**
 * The DAR story's days by position in the cut-off (0 = its first day; world/dar.mjs): the guard on sick
 * leave, the DAR filed late and the post nobody could man. A position p needs p + 1 days before today.
 */
export const DAR_DAYS = { sick: 3, late: 6, unmanned: 8 }

/**
 * How many full days before today the current cut-off must already hold for every example day above to
 * exist on the pages: the largest offset any module or capture script uses. Derived, not typed.
 */
export const STORY_LOOKBACK = Math.max(
  ...Object.values(INSPECTIONS_DAYS),
  ...Object.keys(INSPECTIONS_FILED).map((key) => Number(key.split(':').pop())),
  ...Object.values(DMC_DAYS),
  ...Object.values(DAR_DAYS).map((position) => position + 1),
)

const ordinal = (n) => `${n}${[11, 12, 13].includes(n % 100) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] ?? 'th'}`

/** The days of a month the scripts accept, as text, e.g. "12th–15th and 27th–end of month". */
export function captureDaysText(lookback = STORY_LOOKBACK) {
  if (lookback > 14) return 'no day'
  return `${ordinal(1 + lookback)}–15th and ${ordinal(16 + lookback)}–end of month`
}

/**
 * Why `today` (YYYY-MM-DD, Manila) cannot be captured, or null when it can: the cut-off must already hold
 * `lookback` full days before today, i.e. addDays(today, -lookback) must not fall before its first day.
 */
export function captureDayProblem(today, lookback = STORY_LOOKBACK) {
  const cut = cutoffOf(today)
  const reach = addDays(today, -lookback)
  if (reach >= cut.start) return null
  const earliest = addDays(cut.start, lookback)
  const advice = earliest <= cut.end ? `The first day of this cut-off that works is ${earliest}.` : 'No day of this cut-off works.'
  return (
    `${today} is too early in its payroll cut-off (${cut.start} to ${cut.end}): the guide's example days reach ` +
    `${lookback} days back (to ${reach}), but the app's pages show only the current cut-off, so those days would be ` +
    `off the page or never seeded. ${advice} In any month the ${captureDaysText(lookback)} work.`
  )
}

/**
 * The story (date-dependent) sections: the ones whose rows or figures sit on the example days above, counted
 * back from the capture day. Every other section is dated only relative to today, so an off day cannot hurt
 * it. Keep in step with the modules that read INSPECTIONS_*, DMC_DAYS, DAR_DAYS, storyFor or darHistoryDays
 * (scripts/__tests__/guide-world-capture-days.test.ts fails when a reader is missing here).
 */
export const STORY_SEED_SECTIONS = ['dar', 'inspections', 'dmc']
export const STORY_CAPTURE_SECTIONS = ['dar', 'dmc', 'inspections-admin']

/** True when a run of `sections` includes a story section of `storySections` (so the capture day matters). */
export function needsStoryDay(sections, storySections) {
  return sections.some((s) => storySections.includes(s))
}

/**
 * Throws (with the reason and the days that work) when `today` cannot be captured. Seeding and capturing
 * only; --revert works any day. A run that selects only non-story sections (`sections` against
 * `storySections`) works any day; without `sections` the run is assumed to include the story.
 */
export function assertCaptureDay(today, sections, storySections = [], lookback = STORY_LOOKBACK) {
  if (sections && !needsStoryDay(sections, storySections)) return
  const problem = captureDayProblem(today, lookback)
  if (problem) throw new Error(`[guides] ${problem}`)
}
