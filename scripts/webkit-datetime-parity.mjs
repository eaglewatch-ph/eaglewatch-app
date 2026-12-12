#!/usr/bin/env node
// scripts/webkit-datetime-parity.mjs — `npm run test:webkit-datetime` (sets TZ=UTC).
//
// Part 1: runs formatPhtDateTime (lib/datetime/pht-datetime.ts, transpiled to a classic script) in
// Node, WebKit (the iPhone's engine) and Chromium (Android Chrome's) on about:blank, and
// asserts browser === Node === the frozen fixture for every case. A subset also runs in a
// browser context whose time zone is America/Los_Angeles: the device's zone must not
// matter. Plain Node + the Playwright LIBRARY (no test runner — playwright.config.ts has a
// global webServer), no Supabase, no dev server. Named so it is not mistaken for a
// check-*.mjs static guard. Spec §4.
//
// Part 2: the date-only / time-only helpers (formatDatePHT, formatTimestampDatePHT, formatPhtTimeIso from
// lib/datetime/pht.ts — esbuild-BUNDLED, not transpiled: scripts/lib/load-pht-date-time.mjs) run the same way: Node is the
// reference, WebKit and Chromium at Asia/Manila AND America/Los_Angeles must print the identical string (compared exactly,
// no space normalisation), plus frozen anchor literals. formatPhtDateTime on non-existent days is pinned here too. (Part 3, which runs last, renders and hydrates the elements.)
//
// Part 3: the <PhtDateTime> / <PhtDate> / <PhtTime> elements (components/datetime/*.tsx) — production-React server markup from Node vs
// (1) an independent client render and (2) a real hydrateRoot in WebKit and Chromium, in two device zones
// (scripts/lib/pht-element-hydration.mjs). Check 1 compares the tag, EVERY attribute and the text, because production
// hydration only reports TEXT drift: a browser-only title/datetime difference would hydrate "clean". Check 2 needs an
// explicit commit signal (window.__phtHydrated) — a hydration that never commits fails the job, it does not pass it.
//
// A red run after a Playwright bump means WebKit changed: update the frozen fixture and
// re-prove every preset (eaglewatch-datetime skill, "when Safari changes"). Never "fix" the
// Node side.
import { readFileSync } from 'node:fs'
import { chromium, webkit } from '@playwright/test'
import { selectCases, runCasesInRealm, runParity, canaryAnnotation, runDateTimeCasesInRealm, runDateTimeParity } from './lib/datetime-parity.mjs'
import { helperClassicScript, GLOBAL_NAME } from './lib/load-pht-datetime.mjs'
import { buildDateTimeCases, dateTimeClassicScript, DATE_TIME_GLOBAL } from './lib/load-pht-date-time.mjs'
import { buildCases, runElementCheck } from './lib/pht-element-hydration.mjs'

const FIXTURE = 'lib/datetime/__tests__/pht-datetime.fixtures.json'
const CANARY_ISO = '2026-10-04T12:05:09Z'

async function main() {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (zone !== 'UTC') {
    console.error(`✗ parity: Node must run under TZ=UTC (got ${zone}) — use npm run test:webkit-datetime`)
    process.exitCode = 1
    return
  }
  const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8'))
  const cases = selectCases(fixture)
  const subset = cases.filter((c) => c.tzSubset)
  const script = helperClassicScript()
  const dtCases = buildDateTimeCases(fixture)
  const dtScript = dateTimeClassicScript()
  const browsers = [] // { name, browser } — looked up by NAME, never by position
  const dtEngines = [{
    label: 'node (TZ=UTC)', role: 'reference', cases: dtCases, zone: 'UTC',
    run: async (cs) => { new Function(dtScript)(); try { return runDateTimeCasesInRealm([cs, DATE_TIME_GLOBAL]) } finally { delete globalThis[DATE_TIME_GLOBAL] } },
  }]
  try {
    const engines = [{
      label: 'node (TZ=UTC)', cases, zone: 'UTC',
      run: async (cs) => { new Function(script)(); try { return runCasesInRealm([cs, GLOBAL_NAME]) } finally { delete globalThis[GLOBAL_NAME] } },
    }]
    for (const [name, launcher] of [['webkit', webkit], ['chromium', chromium]]) {
      const browser = await launcher.launch()
      browsers.push({ name, browser })
      console.log(`${name} ${browser.version()}`)
      for (const tz of ['Asia/Manila', 'America/Los_Angeles']) {
        dtEngines.push({
          label: `${name} (${tz})`, role: 'subject', cases: dtCases, zone: tz,
          run: async (list) => {
            const ctx = await browser.newContext({ timezoneId: tz, locale: 'en-PH' })
            try {
              const page = await ctx.newPage()
              const pageErrors = []
              page.on('pageerror', (e) => pageErrors.push(String(e)))
              await page.goto('about:blank')
              await page.addScriptTag({ content: dtScript })
              const res = await page.evaluate(runDateTimeCasesInRealm, [list, DATE_TIME_GLOBAL])
              return pageErrors.length ? { ready: false, pageErrors } : res
            } finally {
              await ctx.close()
            }
          },
        })
      }
      for (const [tz, cs] of [['Asia/Manila', cases], ['America/Los_Angeles', subset]]) {
        engines.push({
          label: `${name} (${tz})`, cases: cs, zone: tz,
          run: async (list) => {
            const ctx = await browser.newContext({ timezoneId: tz, locale: 'en-PH' })
            try {
              const page = await ctx.newPage()
              const pageErrors = []
              page.on('pageerror', (e) => pageErrors.push(String(e)))
              await page.goto('about:blank')
              await page.addScriptTag({ content: script })
              const res = await page.evaluate(runCasesInRealm, [list, GLOBAL_NAME])
              return pageErrors.length ? { ready: false, pageErrors } : res
            } finally {
              await ctx.close()
            }
          },
        })
      }
    }
    const { problems, counts } = await runParity({ fixture, engines })
    for (const c of counts) console.log(`  ${c.label}: ${c.completed}/${c.expected}`)
    // Part 2: the date-only / time-only helpers. Printed per engine × zone; any difference or short count fails the job.
    const dt = await runDateTimeParity({ engines: dtEngines })
    for (const c of dt.counts) {
      const mine = dt.problems.filter((m) => m.startsWith(c.label))
      const ok = c.completed === c.expected && !mine.length
      console.log(`${ok ? '✓' : '✗'} date/time helpers ${c.label}: ${c.completed}/${c.expected}`)
    }
    if (dt.problems.length) {
      console.error(`\n✗ date/time helpers parity: ${dt.problems.length} problem(s)`)
      for (const m of dt.problems.slice(0, 50)) console.error(`  ${m}`)
      if (dt.problems.length > 50) console.error(`  … and ${dt.problems.length - 50} more`)
      process.exitCode = 1
    }
    // Problems first: the canary below can throw, and must never swallow the problem list.
    // process.exitCode (not process.exit) so the finally below always closes the browsers.
    if (problems.length) {
      console.error(`\n✗ WebKit date+time parity: ${problems.length} problem(s)`)
      for (const p of problems.slice(0, 50)) console.error(`  ${p}`)
      if (problems.length > 50) console.error(`  … and ${problems.length - 50} more`)
      process.exitCode = 1
    }
    // Canary (never fails): does this WebKit still insert " at " in the legacy one-call form?
    try {
      const wk = browsers.find((b) => b.name === 'webkit')?.browser
      if (!wk) throw new Error('no webkit run to canary')
      const ctx = await wk.newContext({ timezoneId: 'Asia/Manila' })
      let legacy
      try {
        legacy = await (await ctx.newPage()).evaluate((iso) => new Date(iso).toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Manila' }), CANARY_ISO)
      } finally {
        await ctx.close()
      }
      console.log(legacy.includes(' at ')
        ? `  canary: WebKit still joins the legacy one-call form with " at " (${JSON.stringify(legacy)}) — the split is still needed`
        : `  canary NOTICE: WebKit no longer inserts " at " (${JSON.stringify(legacy)}) — the split still works; consider whether it is still needed`)
      // On CI a NOTICE is also a PR annotation (see canaryAnnotation for why).
      const note = process.env.GITHUB_ACTIONS && canaryAnnotation({ legacy })
      if (note) console.log(note)
    } catch (e) {
      console.warn(`  canary could not run (does not fail the job): ${e?.message ?? e}`)
      // Same reason as the NOTICE: a canary that cannot run must not go quiet on CI.
      const note = process.env.GITHUB_ACTIONS && canaryAnnotation({ error: e })
      if (note) console.log(note)
    }
    // <PhtDateTime> element: independent render vs the server markup (text + attributes) AND real hydration with a
    // commit signal, in the same browsers (scripts/lib/pht-element-hydration.mjs). Runs even after a formatter problem
    // so one red run lists everything.
    const elCases = buildCases(fixture)
    const perKind = { datetime: 0, date: 0, time: 0 }
    for (const c of elCases) perKind[c.kind ?? 'datetime']++
    const kinds = `${perKind.datetime} <PhtDateTime> + ${perKind.date} <PhtDate> + ${perKind.time} <PhtTime> case(s)`
    const el = await runElementCheck({ browsers, cases: elCases })
    for (const r of el) {
      const ok = r.hydrated && !r.diffs.length && !r.recoverable.length && !r.pageErrors.length
      console.log(`${ok ? '✓' : '✗'} <PhtDateTime>/<PhtDate>/<PhtTime> ${r.engine} @ ${r.zone} (${kinds}): ${r.diffs.length} render diff(s), ${r.recoverable.length} hydration error(s), ${r.pageErrors.length} page error(s)${r.hydrated ? '' : ', hydration never committed (15 s)'}`)
      for (const m of [...r.diffs, ...r.recoverable, ...r.pageErrors].slice(0, 5)) console.log(`    ${m}`)
      if (!ok) process.exitCode = 1
    }
    if (!process.exitCode) console.log(`✓ WebKit date+time parity: ${counts.length} engine run(s), every case identical to Node and the fixture; the date/time helpers print identically in every engine and zone; <PhtDateTime>, <PhtDate> and <PhtTime> render and hydrate identically`)
  } finally {
    for (const { browser } of browsers) await browser.close()
  }
}

main().catch((e) => {
  console.error(`✗ WebKit date+time parity: ${e?.stack ?? e}`)
  process.exitCode = 1
})
