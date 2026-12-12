// Core of scripts/webkit-datetime-parity.mjs (spec §4), split out so its negative controls
// run in Vitest with fake engines. No vacuous pass: a non-empty, duplicate-free matrix that
// covers every preset; exact completed-case counts per engine; any missing / non-string
// result, thrown case or load failure is a problem.

import { DATE_TIME_EXPORTS } from './load-pht-date-time.mjs'

export function selectCases(fixture) {
  const cases = fixture?.cases
  if (!Array.isArray(cases) || cases.length === 0) throw new Error('parity: empty case matrix')
  const presets = new Set(fixture.presets ?? [])
  if (presets.size === 0) throw new Error('parity: fixture lists no presets')
  const ids = new Set()
  for (const c of cases) {
    if (ids.has(c.id)) throw new Error(`parity: duplicate case id ${c.id}`)
    ids.add(c.id)
    if (!presets.has(c.preset)) throw new Error(`parity: unknown preset ${c.preset} in ${c.id}`)
    if (typeof c.expected !== 'string') throw new Error(`parity: case ${c.id} has no expected string`)
  }
  for (const p of presets) if (!cases.some((c) => c.preset === p)) throw new Error(`parity: no case for preset ${p}`)
  return cases
}

/** Runs INSIDE a page via page.evaluate (and in Node). Must stay self-contained: no outer references. */
export function runCasesInRealm([cases, globalName]) {
  const helper = globalThis[globalName]
  if (!helper || typeof helper.formatPhtDateTime !== 'function' || !helper.PHT_DATETIME_PRESETS) return { ready: false }
  const decode = (i) => (i.kind === 'date' ? new Date(i.value) : i.kind === 'number' ? Date.parse(i.value) : i.kind === 'nan' ? Number.NaN : i.value)
  const results = cases.map((c) => {
    try {
      const v = decode(c.input)
      const out = c.opts === null ? helper.formatPhtDateTime(v, c.preset) : helper.formatPhtDateTime(v, c.preset, c.opts)
      return typeof out === 'string' ? { id: c.id, out } : { id: c.id, error: `non-string result (${typeof out})` }
    } catch (e) {
      return { id: c.id, error: String((e && e.message) || e) }
    }
  })
  // The zone THIS realm formats under — the caller asserts it equals the zone it asked for, so a
  // browser context whose timezoneId silently did not apply cannot make the LA run vacuous.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return { ready: true, zone, presetKeys: Object.keys(helper.PHT_DATETIME_PRESETS), results }
}

export function compareRun(label, cases, run, fixturePresets, expectedZone) {
  if (!run || !run.ready) return [`${label}: helper not loaded (formatPhtDateTime / PHT_DATETIME_PRESETS missing)${run?.pageErrors?.length ? `; page errors: ${run.pageErrors.join(' | ')}` : ''}`]
  const problems = []
  if (typeof expectedZone !== 'string' || !expectedZone) problems.push(`${label}: engine declares no expected time zone`)
  else if (typeof run.zone !== 'string') problems.push(`${label}: run reported no time zone (expected ${expectedZone})`)
  else if (run.zone !== expectedZone) problems.push(`${label}: realm time zone ${run.zone} ≠ expected ${expectedZone} — the context zone did not apply`)
  // ready:true with no results / preset list (a broken in-page runner) must be a problem, not a TypeError.
  if (!Array.isArray(run.results)) return [...problems, `${label}: engine returned no results`]
  if (!Array.isArray(run.presetKeys)) return [...problems, `${label}: engine returned no preset list`]
  const keys = [...run.presetKeys].sort().join(',')
  if (keys !== [...fixturePresets].sort().join(',')) problems.push(`${label}: helper presets [${keys}] ≠ fixture presets`)
  if (run.results.length !== cases.length) problems.push(`${label}: completed ${run.results.length} of ${cases.length} case(s)`)
  const byId = new Map(run.results.map((r) => [r.id, r]))
  for (const c of cases) {
    const r = byId.get(c.id)
    if (!r) problems.push(`${label} ${c.id}: no result`)
    else if (r.error) problems.push(`${label} ${c.id}: threw ${r.error}`)
    else if (r.out !== c.expected) problems.push(`${label} ${c.id}: got ${JSON.stringify(r.out)} want ${JSON.stringify(c.expected)}`)
  }
  return problems
}

export async function runParity({ fixture, engines }) {
  selectCases(fixture)
  if (!engines.length) throw new Error('parity: no engines')
  const problems = []
  const counts = []
  for (const e of engines) {
    if (!e.cases.length) { problems.push(`${e.label}: empty case set`); continue }
    let run
    try {
      run = await e.run(e.cases)
    } catch (err) {
      problems.push(`${e.label}: ${String((err && err.message) || err)}`)
      continue
    }
    problems.push(...compareRun(e.label, e.cases, run, fixture.presets, e.zone))
    counts.push({ label: e.label, completed: run?.results?.length ?? 0, expected: e.cases.length })
  }
  return { problems, counts }
}

/**
 * The GitHub `::warning` annotation for a canary outcome, or null when there is nothing to flag.
 * Without the " at " quirk (NOTICE) or without a canary run at all, this parity job cannot go red on
 * a restored combined date+time call (Linux WebKit never had the quirk — that is why it runs on
 * macOS), so on CI both outcomes are PR annotations. Never a failure: the caller keeps its exit code.
 * @param {{ legacy?: string, error?: unknown }} outcome `legacy` = the one-call output; `error` = the canary could not run
 */
export function canaryAnnotation({ legacy, error }) {
  if (error !== undefined) {
    return `::warning title=WebKit date+time canary::canary could not run (${String(error?.message ?? error).replace(/\r?\n/g, ' ')}) — this parity job cannot prove it still catches a restored combined date+time call`
  }
  if (typeof legacy === 'string' && !legacy.includes(' at ')) {
    return `::warning title=WebKit date+time canary::WebKit no longer inserts " at " (${JSON.stringify(legacy)}) — this parity job can no longer catch a restored combined date+time call`
  }
  return null
}

// ---- PHT date / time helpers (formatDatePHT, formatTimestampDatePHT, formatPhtTimeIso) ----
// Same discipline as the preset parity above, for the bundle built by load-pht-date-time.mjs. There is no
// frozen fixture of expected strings for these helpers, so Node (TZ=UTC) is the REFERENCE engine and every
// other engine must print the same string, compared exactly (no space normalisation: a U+202F vs U+0020
// difference IS a mismatch); anchor cases additionally carry a frozen `expected` literal.

// The bundle's export list lives in load-pht-date-time.mjs; runDateTimeCasesInRealm inlines a copy (it runs in the page),
// pinned equal by scripts/__tests__/pht-date-time-parity.test.ts.
const DATE_TIME_FNS = DATE_TIME_EXPORTS

/** Runs INSIDE a page via page.evaluate (and in Node). Must stay self-contained: no outer references. */
export function runDateTimeCasesInRealm([cases, globalName]) {
  const helper = globalThis[globalName]
  // (inlined list: this function is serialised into the page — it may reference nothing outside itself)
  if (!helper || ['formatDatePHT', 'formatTimestampDatePHT', 'formatPhtTimeIso', 'formatPhtDateTime', 'addDaysPHT', 'addMonthsPHT', 'addYearsPHT', 'diffDaysPHTText', 'monthBoundsPHTText', 'phtDayBoundsUtcText', 'dayOfWeekPHTText', 'mondayOfWeekPHT', 'eachDayPHTText'].some((fn) => typeof helper[fn] !== 'function')) return { ready: false }
  const results = cases.map((c) => {
    try {
      const out = helper[c.fn](...c.args)
      return typeof out === 'string' ? { id: c.id, out } : { id: c.id, error: `non-string result (${typeof out})` }
    } catch (e) {
      return { id: c.id, error: String((e && e.message) || e) }
    }
  })
  return { ready: true, zone: Intl.DateTimeFormat().resolvedOptions().timeZone, results }
}

/**
 * Problems for one engine's run of the date / time cases. `reference` is a Map id → string from the
 * reference engine (omit it when comparing the reference itself: only structure and anchors are checked).
 */
export function compareDateTimeRun(label, cases, run, expectedZone, reference) {
  if (!run || !run.ready) return [`${label}: helper not loaded (${DATE_TIME_FNS.join(' / ')} missing)${run?.pageErrors?.length ? `; page errors: ${run.pageErrors.join(' | ')}` : ''}`]
  const problems = []
  if (typeof expectedZone !== 'string' || !expectedZone) problems.push(`${label}: engine declares no expected time zone`)
  else if (typeof run.zone !== 'string') problems.push(`${label}: run reported no time zone (expected ${expectedZone})`)
  else if (run.zone !== expectedZone) problems.push(`${label}: realm time zone ${run.zone} ≠ expected ${expectedZone} — the context zone did not apply`)
  if (!Array.isArray(run.results)) return [...problems, `${label}: engine returned no results`]
  if (run.results.length !== cases.length) problems.push(`${label}: completed ${run.results.length} of ${cases.length} case(s)`)
  const byId = new Map(run.results.map((r) => [r?.id, r]))
  for (const c of cases) {
    const r = byId.get(c.id)
    if (!r) problems.push(`${label} ${c.id}: no result`)
    else if (r.error) problems.push(`${label} ${c.id}: threw ${r.error}`)
    else if (typeof r.out !== 'string') problems.push(`${label} ${c.id}: non-string result (${typeof r.out})`)
    else {
      if (typeof c.expected === 'string' && r.out !== c.expected) problems.push(`${label} ${c.id}: got ${JSON.stringify(r.out)} want ${JSON.stringify(c.expected)} (frozen anchor)`)
      else if (reference && reference.has(c.id) && r.out !== reference.get(c.id)) problems.push(`${label} ${c.id}: got ${JSON.stringify(r.out)} want ${JSON.stringify(reference.get(c.id))} (reference engine)`)
    }
  }
  return problems
}

/**
 * Runs every engine ({ label, role: 'reference' | 'subject', zone, cases, run }); exactly one reference, run first.
 * Same shape as runParity: returns { problems, counts }.
 */
export async function runDateTimeParity({ engines }) {
  if (!engines.length) throw new Error('parity: no engines')
  const refs = engines.filter((e) => e.role === 'reference')
  if (refs.length !== 1) throw new Error(`parity: exactly one reference engine required (got ${refs.length})`)
  const ordered = [refs[0], ...engines.filter((e) => e !== refs[0])]
  const problems = []
  const counts = []
  let reference
  for (const e of ordered) {
    if (!e.cases.length) { problems.push(`${e.label}: empty case set`); continue }
    let run
    try {
      run = await e.run(e.cases)
    } catch (err) {
      problems.push(`${e.label}: ${String((err && err.message) || err)}`)
      continue
    }
    const found = compareDateTimeRun(e.label, e.cases, run, e.zone, e.role === 'reference' ? undefined : reference)
    problems.push(...found)
    if (e.role === 'reference' && !found.length) reference = new Map(run.results.map((r) => [r.id, r.out]))
    counts.push({ label: e.label, completed: run?.results?.length ?? 0, expected: e.cases.length })
  }
  if (!reference && !problems.some((p) => p.startsWith(`${refs[0].label}`))) problems.push(`${refs[0].label}: reference engine produced no results`)
  return { problems, counts }
}
