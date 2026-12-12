// lib/accessibility/travel-bands.ts
//
// The A–F travel-grade band table and the two signals that feed it. Pure —
// no server deps, importable from the loader, the client wrapper, the export
// route and the tests alike.
//
// Boundaries are DATA (the `maxMinutes` ceilings below). Changing a band is a
// one-line edit here and every surface follows.

export const TRAVEL_GRADES = ['A', 'B', 'C', 'D', 'E', 'F'] as const
export type TravelGrade = typeof TRAVEL_GRADES[number]

export type TravelBand = {
  grade: TravelGrade
  /** Inclusive upper bound in minutes. Infinity on the last band. */
  maxMinutes: number
  label: string
}

/** Owner-approved bands (spec §Bands). Tiles the line — no gaps, no overlaps. */
export const TRAVEL_BANDS: TravelBand[] = [
  { grade: 'A', maxMinutes: 30,       label: '≤ 30 min' },
  { grade: 'B', maxMinutes: 60,       label: '≤ 1 h' },
  { grade: 'C', maxMinutes: 90,       label: '≤ 1.5 h' },
  { grade: 'D', maxMinutes: 120,      label: '≤ 2 h' },
  { grade: 'E', maxMinutes: 240,      label: '2 – 4 h' },
  { grade: 'F', maxMinutes: Infinity, label: '> 4 h' },
]

/**
 * Effective straight-line speed used to turn haversine km into minutes. Folds
 * road winding, traffic and transit waiting into ONE tunable number.
 *
 * This constant and `computedMinutes` below are the seam a routing API (Google
 * Routes) would replace. The routing upgrade is explicitly OUT of scope — keep
 * the seam narrow so it stays a drop-in.
 */
export const EFFECTIVE_SPEED_KMH = 15

/**
 * Ordinal ramp for the grade-distribution bar. One hue, monotone lightness,
 * generated at OKLCH hue 45 / chroma 0.135, L 0.74 -> 0.415 in 0.065 steps.
 *
 * Validated with the `dataviz` skill:
 *   node scripts/validate_palette.js \
 *     "#f08d5f,#da794b,#c46537,#ae5121,#983e04,#832a00" --mode light --ordinal
 *   -> ALL CHECKS PASS (monotone L, adjacent dL >= 0.06, light end 2.36:1, hue spread 5deg)
 *
 * Do NOT hand-tweak a step: re-run the validator if these ever change. Grade
 * CHIPS deliberately use the app's emerald/amber/red status tones instead (see
 * travel-columns.tsx) — ordinal ramp for the distribution, status tones for a
 * single guard's good/bad state.
 */
export const GRADE_RAMP: Record<TravelGrade, string> = {
  A: '#f08d5f',
  B: '#da794b',
  C: '#c46537',
  D: '#ae5121',
  E: '#983e04',
  F: '#832a00',
}

/**
 * Label ink per segment. A/B/C carry slate-950, D/E/F carry white — measured
 * contrast on each ramp step: A 7.9, B 6.2, C 4.6 (slate-950) and D 5.3,
 * E 6.9, F 9.2 (white). Every segment is directly labelled, which is also the
 * relief the sub-3:1 fill contrast obligates.
 */
export const GRADE_RAMP_INK: Record<TravelGrade, string> = {
  A: '#020617', B: '#020617', C: '#020617',
  D: '#ffffff', E: '#ffffff', F: '#ffffff',
}

/** 0-based position of a grade in band order. A=0 … F=5. */
export function bandIndex(grade: TravelGrade): number {
  return TRAVEL_GRADES.indexOf(grade)
}

/** Band for a one-way travel time in minutes. null for null/negative/non-finite. */
export function gradeForMinutes(minutes: number | null | undefined): TravelGrade | null {
  if (minutes === null || minutes === undefined) return null
  if (!Number.isFinite(minutes) || minutes < 0) return null
  for (const band of TRAVEL_BANDS) {
    if (minutes <= band.maxMinutes) return band.grade
  }
  return 'F'
}

/** Straight-line km -> estimated one-way minutes. The routing-API seam. */
export function computedMinutes(km: number | null | undefined): number | null {
  if (km === null || km === undefined) return null
  if (!Number.isFinite(km) || km < 0) return null
  return Math.round((km / EFFECTIVE_SPEED_KMH) * 60)
}

/**
 * Congestion factor applied to Google's free-flow driving minutes to get a
 * realistic commute.
 *
 * Calibrated 2026-08-18 as the MEDIAN of (parsed claimed minutes ÷ cached
 * free-flow minutes) over the 393 routed rooftop/range-home pairs that had a
 * readable claim — scripts/travel-route-calibrate.mjs printed
 * `pairs=393 p25=1.11 median=1.59 p75=2.35`, rounded to 0.05.
 *
 * The spread is wide on purpose-of-note: p25 near 1.0 is guards who effectively
 * drive free-flow (off-peak, short hops), p75 at 2.35 is peak-hour public
 * transport. The MEDIAN is the right summary because the flag only fires at a
 * 2-band disagreement, so the tails should not drag the centre.
 *
 * One org-wide constant, deliberately: raw values live in travel_route_cache,
 * so retuning (or going per-region/per-transport later) costs zero API calls.
 */
export const TRAVEL_CONGESTION_FACTOR = 1.6

/** Cached free-flow minutes -> displayed commute minutes. The routed branch
 *  of the computedMinutes seam. */
export function routedMinutes(freeflowMinutes: number | null | undefined): number | null {
  if (freeflowMinutes == null || !Number.isFinite(freeflowMinutes) || freeflowMinutes <= 0) return null
  return Math.max(1, Math.round(freeflowMinutes * TRAVEL_CONGESTION_FACTOR))
}

/** Absurd claims are treated as unparseable rather than graded F. */
const MAX_CLAIM_MINUTES = 24 * 60

// Unit vocabularies, longest-first so the alternation can't match a prefix and
// strand the rest of the word. The misspellings are not invented — every one
// below appears in the live `travel_time*` columns (audited 2026-08-17: 231
// unreadable values across 11,235 employees, 146 of them distinct).
const HOUR_WORDS = ['hours', "hour's", 'hour', 'hrs', 'hr', 'h']
const MIN_WORDS = [
  'minutes', 'minates', 'minites', 'minits', 'minute', 'mints', 'minz',
  'mnts', 'mins', 'mims', 'mns', 'mis', 'min', 'mi', 'm',
]
const alt = (words: string[]) =>
  `(?:${[...words].sort((a, b) => b.length - a.length).join('|')})`
const HOUR = alt(HOUR_WORDS)
const MIN = alt(MIN_WORDS)
const N = String.raw`\d+(?:\.\d+)?`

const RE_COMBINED = new RegExp(`^(${N})\\s*${HOUR}\\s*(?:and|&|,)?\\s*(${N})\\s*${MIN}?$`)
const RE_HOURS = new RegExp(`^(${N})\\s*${HOUR}$`)
const RE_MINS = new RegExp(`^(${N})\\s*${MIN}$`)
const RE_BARE = new RegExp(`^(${N})$`)
/**
 * `H:MM`. The hour part must be 1–12 with NO leading zero — that is what
 * separates a duration ("1:30", "2:00") from the clock times guards also typed
 * into this box ("05:30", "08:05", "16:30"). Reading one of those as a duration
 * would manufacture a false claim, which is strictly worse than leaving it
 * ungraded, so the padded forms stay unparseable on purpose.
 */
const RE_CLOCKISH = new RegExp(`^([1-9]|1[0-2])\\s*[:;]\\s*([0-5]?\\d)\\s*(?:${HOUR}|${MIN})?$`)
/** "20 to 30 minutes", "15-20 mins", "1hr or 50 mins" — a hedged range. */
const RE_RANGE = new RegExp(
  `^(${N})\\s*(${HOUR}|${MIN})?\\s*(?:to|or|-|–|—)\\s*(${N})\\s*(${HOUR}|${MIN})?$`,
)

const isHourWord = (w: string | undefined) => !!w && HOUR_WORDS.includes(w)
const isMinWord = (w: string | undefined) => !!w && MIN_WORDS.includes(w)

/** A bare number: <= 5 reads as an hours-decimal, otherwise as minutes. */
function bareToMinutes(value: number): number {
  return value <= 5 ? value * 60 : value
}

/**
 * Parse the free-text travel-time claim into minutes.
 *
 * From PR2 onward every FORM writes the canonical `"NN mins"` (see
 * `travel-capture.ts`), so this parser exists for the decade of legacy text
 * already in the columns — which is exactly why it is worth it being generous.
 *
 * Rules, in order:
 *   1. hour + minute pair   ("1 hour 30 mins", "1hr30m", "1 hr and 10 mins")
 *   2. unpadded H:MM        ("1:30", "2:00", "1;30mins")   -> h*60 + m
 *   3. explicit hour unit   ("1hr", "2 hours", "1 hrs.")   -> value * 60
 *   4. explicit minute unit ("30 mins", "45minutes", "45mns")
 *   5. hedged range         ("20 to 30 minutes", "30-40")  -> the UPPER bound
 *   6. bare number <= 5     ("0.6", "2.0")                 -> HOURS
 *   7. bare number > 5      ("30", "30.0", "120.0")        -> minutes
 * Anything unparseable, non-positive, or beyond 24 h returns null.
 *
 * Rule 5 takes the upper bound deliberately. The only consequential reading of
 * a claim is the flag ("claims 30m, est. 2h+"), so when a guard hedges, the
 * larger figure is the one that accuses them least. Change `Math.max` below to
 * an average if that judgement is ever revisited.
 */
export function parseTravelMinutes(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null

  let text = String(raw).trim().toLowerCase()
  if (text === '') return null
  text = text
    .replace(/\s+/g, ' ')            // "1:  30 mins" -> "1: 30 mins"
    .replace(/([\d\s])[,.](?=[a-z])/g, '$1 ')  // "1,hour's", "30.minutes"
    .replace(/([a-z])[,.;](?=\d)/g, '$1 ')      // "1hr.15mins"
    .replace(/(\d)-(?=[a-z])/g, '$1 ')          // "1-hrs" (a hyphenated unit, not a range)
    .replace(/[.,;:\s]+$/, '')        // "30 mins.", "2HRS."
    .trim()
  if (text === '') return null

  const finish = (minutes: number): number | null => {
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_CLAIM_MINUTES) return null
    return Math.round(minutes)
  }

  // 1. combined "1 hour 30 mins" / "1hr30m" / "1 hour and 10 minutes"
  const combined = text.match(RE_COMBINED)
  if (combined) return finish(parseFloat(combined[1]) * 60 + parseFloat(combined[2]))

  // 2. unpadded H:MM
  const clockish = text.match(RE_CLOCKISH)
  if (clockish) return finish(parseInt(clockish[1], 10) * 60 + parseInt(clockish[2], 10))

  // 3. hours only
  const hours = text.match(RE_HOURS)
  if (hours) return finish(parseFloat(hours[1]) * 60)

  // 4. minutes only
  const mins = text.match(RE_MINS)
  if (mins) return finish(parseFloat(mins[1]))

  // 5. hedged range -> upper bound.
  const range = text.match(RE_RANGE)
  if (range) {
    const [, lowRaw, lowUnit, highRaw, highUnit] = range
    const withUnit = (value: string, unit: string | undefined): number | null => {
      const n = parseFloat(value)
      if (isHourWord(unit)) return n * 60
      if (isMinWord(unit)) return n
      return null
    }
    const lowOwn = withUnit(lowRaw, lowUnit)
    const highOwn = withUnit(highRaw, highUnit)

    // A side with no unit of its own normally INHERITS the other side's,
    // because English distributes it: "3 to 5 minutes" is 3 min to 5 min, not
    // 3 hours to 5 min. But an inherited unit that makes the range run
    // BACKWARDS is the wrong reading — "45 to 1hr" is elliptical for
    // "45 [minutes] to 1 hr", not "45 hours". When inheriting would invert the
    // range, fall back to what the bare number means standing alone.
    const resolve = (
      own: number | null, valueRaw: string,
      otherUnit: string | undefined, other: number | null, isLow: boolean,
    ): number => {
      if (own !== null) return own
      const n = parseFloat(valueRaw)
      const inherited = withUnit(valueRaw, otherUnit)
      if (inherited === null) return bareToMinutes(n)
      if (other === null) return inherited
      const keepsOrder = isLow ? inherited <= other : inherited >= other
      return keepsOrder ? inherited : bareToMinutes(n)
    }

    const low = resolve(lowOwn, lowRaw, highUnit, highOwn, true)
    const high = resolve(highOwn, highRaw, lowUnit, lowOwn, false)
    return finish(Math.max(low, high))
  }

  // 6/7. bare number
  const bare = text.match(RE_BARE)
  if (bare) {
    const value = parseFloat(bare[1])
    if (!Number.isFinite(value) || value <= 0) return null
    return finish(bareToMinutes(value))
  }

  return null
}

/** Compact duration for chips and cells. "1h 30m", "45m", "—" for null. */
export function formatMinutes(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return '—'
  const whole = Math.round(minutes)
  const h = Math.floor(whole / 60)
  const m = whole % 60
  if (h === 0) return `${m}m`
  if (m === 0) return `${h}h`
  return `${h}h ${m}m`
}
