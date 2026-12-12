// Bundle the three PHT date / time helpers (formatDatePHT, formatTimestampDatePHT, formatPhtTimeIso from
// lib/datetime/pht.ts) into ONE classic script for WebKit / Chromium / Node — esbuild bundle, never a
// transpile-and-copy: pht.ts imports ./pht-datetime, so a body copied out of it would drift from production
// (Codex plan review S2). Also owns the case list (buildDateTimeCases). Sync on purpose (esbuild.buildSync,
// loaded lazily: its load-time TextEncoder check throws under vitest's jsdom).
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
export const DATE_TIME_ENTRY = join(ROOT, 'scripts/lib/pht-date-time-entry.ts')
export const DATE_TIME_GLOBAL = '__phtDateOnly'
/** Every function the bundle must export (the runner calls helper[case.fn]). */
export const DATE_TIME_EXPORTS = [
  'formatDatePHT', 'formatTimestampDatePHT', 'formatPhtTimeIso', 'formatPhtDateTime',
  'addDaysPHT', 'addMonthsPHT', 'addYearsPHT', 'diffDaysPHTText', 'monthBoundsPHTText', 'phtDayBoundsUtcText',
  'dayOfWeekPHTText', 'mondayOfWeekPHT', 'eachDayPHTText',
]

/** The bundle as a classic script that sets globalThis[globalName] to the helpers' exports. */
export function dateTimeClassicScript(globalName = DATE_TIME_GLOBAL) {
  const esbuild = createRequire(import.meta.url)('esbuild')
  const out = esbuild.buildSync({
    entryPoints: [DATE_TIME_ENTRY],
    bundle: true,
    write: false,
    format: 'iife',
    globalName,
    platform: 'browser',
    target: 'es2020',
    alias: { '@': ROOT },
    logLevel: 'silent',
  })
  // A top-level `var` is a window property in a <script>, but a local inside `new Function` — assign explicitly.
  return `${out.outputFiles[0].text}\n;globalThis[${JSON.stringify(globalName)}]=${globalName};`
}

/** The helpers' exports, evaluated in THIS realm (Node's Date/Intl). */
export function loadDateTimeHelpersInNode() {
  const name = `${DATE_TIME_GLOBAL}Node`
  new Function(dateTimeClassicScript(name))()
  const mod = globalThis[name]
  delete globalThis[name]
  for (const fn of DATE_TIME_EXPORTS) {
    if (!mod || typeof mod[fn] !== 'function') throw new Error(`load-pht-date-time: ${fn} not exported`)
  }
  return mod
}

// Frozen literals (measured on Node 24, Apple ICU and Chromium on 2026-10-08) for a few anchor cases, so the
// reference engine is not its own oracle. Keyed by case id. buildDateTimeCases THROWS if an anchor id is not among the built
// cases (a dropped fixture instant must not silently drop its anchor).
const ANCHORS = {
  'ts|2026-10-04T12:05:09Z|-': 'October 4, 2026',
  'ts|2026-12-31T16:00:00Z|short': 'Jan 1, 2027',
  'ts|2026-10-03T16:00:00Z|long': 'October 4, 2026',
  'time|2026-10-04T12:05:09Z|-': '08:05 PM',
  'time|2026-10-04T12:05:09Z|false': '20:05',
  'time|2026-10-03T16:00:00Z|false': '00:00',
  'time|2026-10-04T04:00:00Z|true': '12:00 PM',
  'ymd|2024-02-29': 'February 29, 2024',
  'ymd|2026-06-06': 'June 6, 2026',
  'ymd|2026-02-30': 'Invalid Date',
  'ymd|2025-02-29': 'Invalid Date',
  'ts|2026-04-31T10:00:00Z|-': 'Invalid Date',
  'time|2026-02-29T10:00:00+08:00|false': 'Invalid Date',
  'ts|2026-10-04T12:05:09.123456+00:00|-': 'October 4, 2026',
  'time|2026-10-04 12:05:09+00|-': '08:05 PM',
  // Date arithmetic on a day the month lacks: V8's roll-over, now in every engine (JavaScriptCore used to throw).
  'arith|addDaysPHT|2026-02-30|0': '2026-03-02',
  'arith|addDaysPHT|2026-04-31|1': '2026-05-02',
  'arith|addMonthsPHT|2026-01-31|1': '2026-03-03',
  'arith|addYearsPHT|2024-02-29|1': '2025-03-01',
  'arith|addYearsPHT|2025-02-29|0': '2025-03-01',
  'arith|diffDaysPHTText|2026-02-28|2026-02-30': '2',
  'arith|phtDayBoundsUtcText|2026-02-30': '{"gteUtc":"2026-03-01T16:00:00.000Z","lteUtc":"2026-03-02T15:59:59.999Z"}',
  'arith|phtDayBoundsUtcText|2026-03-15': '{"gteUtc":"2026-03-14T16:00:00.000Z","lteUtc":"2026-03-15T15:59:59.999Z"}',
  'arith|monthBoundsPHTText|2026-02': '{"from":"2026-02-01","to":"2026-03-01"}',
  'arith|dayOfWeekPHTText|2026-02-30': '1',
  'arith|mondayOfWeekPHT|2026-02-30': '2026-03-02',
  'arith|eachDayPHTText|2026-02-28|2026-02-30': '["2026-02-28","2026-03-01","2026-03-02"]',
}

const YMD_EXTRA = ['2026-06-06', '2026-01-01', '2026-12-31', '2024-02-29', '1970-01-01']
// Days that do not exist: V8 rolls them over, JavaScriptCore does not. parsePhtInstant makes them Invalid Date in every engine;
// these cases pin that engine-equality (Ruling 4). Plus real string shapes beyond the fixture's ISO-Z instants.
export const OVERFLOW_YMDS = ['2026-02-30', '2026-02-29', '2025-02-29', '2026-04-31', '2026-06-31', '2026-13-01']
export const OVERFLOW_INSTANTS = ['2026-02-30T00:00:00Z', '2026-04-31T10:00:00Z', '2026-02-29T10:00:00+08:00', '2026-13-01T00:00:00Z']
// One ymd / one mid-month instant for EACH of the 12 PHT months (the fixture instants alone reach only 6), so every Intl month
// name (short + long) is compared across engines. 04:00Z on the 15th is noon PHT: no month-boundary ambiguity.
const MONTHS = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12']
export const MONTH_YMDS = MONTHS.map((m) => `2026-${m}-15`)
// Date-arithmetic inputs: every overflow day that parses in V8 (month 13 throws RangeError in every engine — not a parity
// case) plus real days at the month / leap edges.
export const ARITH_YMDS = [...OVERFLOW_YMDS.filter((y) => y !== '2026-13-01'), '2026-01-31', '2024-02-29', '2026-12-31', '2026-03-15']
export const MONTH_INSTANTS = MONTHS.map((m) => `2026-${m}-15T04:00:00Z`)
export const EXTRA_INSTANTS = [
  ...OVERFLOW_INSTANTS,
  '2026-10-04T12:05:09.123456+00:00', '2026-10-04 12:05:09+00', '2026-10-04T20:05:09+08:00',
  ...MONTH_INSTANTS, // appended: existing case ids and order are unchanged
]

/**
 * Pure case list: every fixture instant through formatTimestampDatePHT (opts absent / short / long) and
 * formatPhtTimeIso (hour12 absent / true / false), plus a ymd list through formatDatePHT. A case is
 * { id, fn, args } (JSON-safe, `args` is exactly what the helper is called with — absent means absent),
 * optionally with a frozen `expected` literal so Node is not the only oracle.
 */
export function buildDateTimeCases(fixture) {
  const instants = [...fixture.instants.map((i) => i.iso), ...EXTRA_INSTANTS]
  const cases = []
  for (const iso of instants) {
    cases.push({ id: `ts|${iso}|-`, fn: 'formatTimestampDatePHT', args: [iso] })
    for (const month of ['short', 'long']) cases.push({ id: `ts|${iso}|${month}`, fn: 'formatTimestampDatePHT', args: [iso, { month }] })
    cases.push({ id: `time|${iso}|-`, fn: 'formatPhtTimeIso', args: [iso] })
    for (const hour12 of [true, false]) cases.push({ id: `time|${iso}|${hour12}`, fn: 'formatPhtTimeIso', args: [iso, hour12] })
  }
  const ymds = [...new Set([...YMD_EXTRA, ...OVERFLOW_YMDS, ...fixture.instants.map((i) => i.iso.slice(0, 10)), ...MONTH_YMDS])]
  for (const ymd of ymds) cases.push({ id: `ymd|${ymd}`, fn: 'formatDatePHT', args: [ymd] })
  // formatPhtDateTime (the preset path) on overflow strings: the shared preset fixture's expected values come from the LEGACY
  // one-call output (V8 rolls the day over), so the overflow inputs are pinned here instead — fixture untouched.
  for (const iso of OVERFLOW_INSTANTS) for (const preset of ['medium', 'weekdayLong', 'numeric']) {
    cases.push({ id: `dt|${iso}|${preset}`, fn: 'formatPhtDateTime', args: [iso, preset], expected: 'Invalid Date' })
  }
  for (const ymd of ARITH_YMDS) {
    for (const n of [0, 1, -1]) cases.push({ id: `arith|addDaysPHT|${ymd}|${n}`, fn: 'addDaysPHT', args: [ymd, n] })
    for (const n of [1, -1, 12]) cases.push({ id: `arith|addMonthsPHT|${ymd}|${n}`, fn: 'addMonthsPHT', args: [ymd, n] })
    for (const n of [0, 1]) cases.push({ id: `arith|addYearsPHT|${ymd}|${n}`, fn: 'addYearsPHT', args: [ymd, n] })
    cases.push({ id: `arith|diffDaysPHTText|2026-02-28|${ymd}`, fn: 'diffDaysPHTText', args: ['2026-02-28', ymd] })
    cases.push({ id: `arith|phtDayBoundsUtcText|${ymd}`, fn: 'phtDayBoundsUtcText', args: [ymd] })
    cases.push({ id: `arith|dayOfWeekPHTText|${ymd}`, fn: 'dayOfWeekPHTText', args: [ymd] })
    cases.push({ id: `arith|mondayOfWeekPHT|${ymd}`, fn: 'mondayOfWeekPHT', args: [ymd] })
    cases.push({ id: `arith|eachDayPHTText|2026-02-28|${ymd}`, fn: 'eachDayPHTText', args: ['2026-02-28', ymd] })
  }
  for (const m of ['2026-02', '2024-02', '2026-12']) cases.push({ id: `arith|monthBoundsPHTText|${m}`, fn: 'monthBoundsPHTText', args: [m] })
  const ids = new Set(cases.map((c) => c.id))
  for (const id of Object.keys(ANCHORS)) if (!ids.has(id)) throw new Error(`buildDateTimeCases: anchor ${id} has no case — a fixture instant it depends on was dropped`)
  return cases.map((c) => (c.id in ANCHORS ? { ...c, expected: ANCHORS[c.id] } : c))
}
