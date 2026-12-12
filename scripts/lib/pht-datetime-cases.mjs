// The INDEPENDENT record of what every formatPhtDateTime preset must print: the legacy
// one-call Intl option shapes each preset replaces, the instant matrix, and the case
// builder for lib/datetime/__tests__/pht-datetime.fixtures.json. Deliberately NOT
// imported from lib/datetime/pht-datetime.ts — the oracle compares the helper's split
// implementation against what the old one-call sites printed in Node.
// Spec §1/§2: docs/superpowers/specs/2026-10-05-webkit-datetime-join-design.md

export const LOCALE = 'en-PH'

/** preset → legacy combined shapes (without timeZone / hour12). Shape [0] feeds the fixture. */
export const LEGACY_SHAPES = Object.freeze({
  medium: [
    { dateStyle: 'medium', timeStyle: 'short' },
    { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' },
  ],
  mediumSeconds: [{ year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' }],
  mediumZone: [{ year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }],
  monthDay: [{ month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }],
  weekdayMedium: [{ weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }],
  short: [{ dateStyle: 'short', timeStyle: 'short' }],
  long: [
    { dateStyle: 'long', timeStyle: 'short' },
    { year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' },
  ],
  weekdayLong: [{ weekday: 'short', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' }],
  numeric: [{}],
})

/** PR B §6.1: retired preset → the preset that replaces it. */
export const RENAME_B = Object.freeze({
  mediumPadded: 'medium', mediumPaddedDay: 'medium', mediumPaddedSeconds: 'mediumSeconds',
  mediumPaddedDayZone: 'mediumZone', monthDayPadded: 'monthDay', weekdayMediumPadded: 'weekdayMedium',
})

/** The ONLY text change PR B allows: drop the hour's leading zero in 12-hour output, and the
 *  day's leading zero for the …PaddedDay… presets. 24-hour output is unchanged. */
export function expectedFromLegacy(old, retired) {
  if (old === 'Invalid Date' || old === '—') return old
  let s = old
  if (/[AP]M/.test(s)) s = s.replace(/(^|[ ,])0(\d:\d\d)/, '$1$2')
  if (/PaddedDay/.test(retired)) s = s.replace(/^((?:\w{3}, )?\w{3}) 0(\d),/, '$1 $2,')
  return s
}

export const PRESET_NAMES = Object.freeze(Object.keys(LEGACY_SHAPES))

/** UTC instants chosen for PHT edges: midnights, noon, rollovers, 1/2-digit day and hour, seconds. */
export const INSTANTS = Object.freeze([
  { label: 'i00-pht-2005-sun', iso: '2026-10-04T12:05:09Z' },     // Sun Oct 4 20:05:09 PHT
  { label: 'i01-pht-midnight', iso: '2026-10-03T16:00:00Z' },     // Oct 4 00:00 PHT
  { label: 'i02-pht-noon', iso: '2026-10-04T04:00:00Z' },         // Oct 4 12:00 PHT
  { label: 'i03-utc-midnight', iso: '2026-10-04T00:00:00Z' },     // Oct 4 08:00 PHT
  { label: 'i04-month-rollover', iso: '2026-10-31T16:30:00Z' },   // Nov 1 00:30 PHT
  { label: 'i05-year-rollover', iso: '2026-12-31T16:00:00Z' },    // Jan 1 2027 00:00 PHT
  { label: 'i06-year-last-second', iso: '2026-12-31T15:59:59Z' }, // Dec 31 23:59:59 PHT
  { label: 'i07-2digit-day-1digit-hour', iso: '2026-10-14T01:07:00Z' }, // Oct 14 09:07 PHT
  { label: 'i08-2digit-day-2digit-hour', iso: '2026-10-14T14:45:30Z' }, // Oct 14 22:45:30 PHT
  { label: 'i09-leap-edge', iso: '2026-02-28T23:59:59Z' },        // Mar 1 07:59:59 PHT
  { label: 'i10-epoch', iso: '1970-01-01T00:00:00Z' },            // Jan 1 1970 08:00 PHT
  { label: 'i11-am-seconds', iso: '2026-07-04T03:09:01Z' },       // Jul 4 11:09:01 PHT
])

const H12 = [true, false, undefined]
const ZONES = ['Asia/Manila', 'UTC', undefined]
const INVALID = [
  { kind: 'string', value: '   ' },
  { kind: 'string', value: 'x' },
  { kind: 'nan', value: null },
  { kind: 'string', value: '2026-13-45T00:00:00Z' },
]

/** The same instant as an offset-bearing +08:00 string (what a PHT-local ISO looks like). */
export function plus8(iso) {
  return new Date(Date.parse(iso) + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00')
}

/** Fixture input → the value handed to the formatter. Mirrored inline in datetime-parity.mjs. */
export function decodeInput(input) {
  if (input.kind === 'date') return new Date(input.value)
  if (input.kind === 'number') return Date.parse(input.value)
  if (input.kind === 'nan') return Number.NaN
  return input.value // 'string' | 'plus8'
}

/** What a legacy one-call site printed: new Date(v).toLocaleString('en-PH', { ...shape, timeZone, hour12? }). */
export function legacyFormat(input, shape, opts) {
  const o = { ...shape, timeZone: opts?.timeZone ?? 'Asia/Manila' }
  if (opts && opts.hour12 !== undefined) o.hour12 = opts.hour12
  return new Date(decodeInput(input)).toLocaleString(LOCALE, o)
}

function optsFor(h12, tz) {
  const o = {}
  if (h12 !== undefined) o.hour12 = h12
  if (tz !== undefined) o.timeZone = tz
  return o
}

export function buildFixture() {
  const cases = []
  const add = (preset, opts, input, tag, tzSubset) => {
    const id = `${preset}|h12=${opts?.hour12 ?? 'unset'}|tz=${opts?.timeZone ?? 'unset'}|${tag}`
    cases.push({ id, preset, opts, input, expected: legacyFormat(input, LEGACY_SHAPES[preset][0], opts ?? undefined), tzSubset })
  }
  for (const preset of PRESET_NAMES) {
    for (const h12 of H12) for (const tz of ZONES) INSTANTS.forEach((inst, i) => {
      add(preset, optsFor(h12, tz), { kind: 'string', value: inst.iso }, `${inst.label}|string`, i < 4 && tz === undefined)
    })
    add(preset, null, { kind: 'string', value: INSTANTS[0].iso }, `${INSTANTS[0].label}|no-opts`, true)
    INVALID.forEach((input, i) => add(preset, {}, input, `invalid${i}`, false))
  }
  for (const inst of INSTANTS) for (const kind of ['date', 'number', 'plus8']) {
    const value = kind === 'plus8' ? plus8(inst.iso) : inst.iso
    add('medium', {}, { kind, value }, `${inst.label}|${kind}`, false)
  }
  return {
    generatedBy: 'scripts/gen-pht-datetime-fixtures.mjs',
    node: process.version,
    icu: process.versions.icu,
    locale: LOCALE,
    presets: [...PRESET_NAMES],
    instants: INSTANTS.map((i) => ({ ...i })),
    cases,
  }
}
