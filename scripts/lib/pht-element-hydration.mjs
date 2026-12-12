// scripts/lib/pht-element-hydration.mjs — the server (Node, TZ=UTC, PRODUCTION React) renders <PhtDateTime> cases;
// in WebKit and Chromium the same cases are (1) rendered independently and compared element by element with the
// server markup — text AND attributes, which production hydration does not check — and (2) hydrated for real over
// the server HTML, with an explicit commit signal and a hard timeout. Codex plan review B1/B2.
// A case is { kind?: 'datetime' | 'date' | 'time', ... }: no kind = <PhtDateTime> (PR D's cases, unchanged), 'date' =
// <PhtDate ymd | instant>, 'time' = <PhtTime>. The entry (pht-element-entry.tsx) renders the matching component.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ENTRY = 'scripts/lib/pht-element-entry.tsx'
// Inside the worktree so the externalised react/react-dom resolve from node_modules (ESM resolves from the importing
// file's directory — a tmpdir() file would not find them).
const OUT_DIR = resolve('node_modules/.cache/pht-element')
// esbuild is imported lazily: its load-time TextEncoder check throws under vitest's jsdom environment, and the unit
// test only needs buildCases/compareCase.
const esbuild = () => import('esbuild')
const common = { entryPoints: [ENTRY], bundle: true, write: false, jsx: 'automatic', logLevel: 'silent' }

export function buildCases(fixture) {
  const iso = fixture.instants.map((i) => i.iso)
  const cases = []
  for (const preset of fixture.presets) {
    for (const hour12 of [true, false]) for (const value of iso.slice(0, 6)) cases.push({ value, preset, hour12 })
    cases.push({ value: iso[0], preset, title: true })
    cases.push({ value: iso[1], preset, hour12: false, title: true })
  }
  cases.push({ value: null, preset: 'medium' }, { value: null, preset: 'medium', fallback: '' }, { value: 'not-a-date', preset: 'medium', title: true })
  // PR D deferred arms: a custom-string title, a timeZone option, a className.
  cases.push(
    { value: iso[0], preset: 'medium', title: 'Booked at the front desk' },
    { value: iso[0], preset: 'medium', timeZone: 'UTC' },
    { value: iso[1], preset: 'short', timeZone: 'UTC', title: true },
    { value: iso[0], preset: 'medium', className: 'text-xs font-medium' },
  )
  // Non-existent calendar days (V8 rolls them over, JavaScriptCore does not): text AND structure must agree — a <span>, no dateTime.
  cases.push(
    { value: '2026-02-30T00:00:00Z', preset: 'medium' },
    { value: '2026-04-31T10:00:00Z', preset: 'long', title: true },
    { kind: 'date', instant: '2026-02-30T00:00:00Z' },
    { kind: 'date', instant: '2026-04-31T10:00:00Z', month: 'short', title: true },
    { kind: 'time', value: '2026-02-30T00:00:00Z' },
    { kind: 'time', value: '2026-02-29T10:00:00+08:00', hour12: false, title: true },
  )
  // <PhtDate> — ymd mode (a `date` column), incl. leap day and values dateTime must NOT be emitted for.
  for (const ymd of ['2026-06-06', '2026-01-01', '2026-12-31', '2024-02-29', '1970-01-01']) cases.push({ kind: 'date', ymd })
  cases.push(
    { kind: 'date', ymd: '2026-06-06', title: 'Hire date' },
    { kind: 'date', ymd: '2026-06-06', className: 'text-sm' },
    { kind: 'date', ymd: '2026-02-30' },          // non-existent day: parsePhtInstant rejects it in every engine -> <span> "Invalid Date", no dateTime
    { kind: 'date', ymd: '2026-02-30', title: 'ignored' },
    { kind: 'date', ymd: '0000-01-01' },
    { kind: 'date', ymd: 'not-a-date' },
    { kind: 'date', ymd: '' },
    { kind: 'date', ymd: null },                  // an untyped boundary: the helper's own text, a <span>, no dateTime
  )
  // <PhtDate> — instant mode, every instant × month arm.
  for (const instant of iso) for (const month of [undefined, 'short', 'long']) cases.push(month ? { kind: 'date', instant, month } : { kind: 'date', instant })
  cases.push(
    { kind: 'date', instant: iso[0], title: true },
    { kind: 'date', instant: iso[1], month: 'short', title: true },
    { kind: 'date', instant: iso[0], title: 'Filed on' },
    { kind: 'date', instant: iso[0], className: 'text-xs' },
    { kind: 'date', instant: 'not-a-date' },
    { kind: 'date', instant: 'not-a-date', title: true },
    { kind: 'date', instant: '' },
    { kind: 'date', instant: null },
  )
  // <PhtTime> — every instant × hour12 arm (incl. PHT midnight and noon), title, invalid, null.
  for (const value of iso) for (const hour12 of [undefined, true, false]) cases.push(hour12 === undefined ? { kind: 'time', value } : { kind: 'time', value, hour12 })
  cases.push(
    { kind: 'time', value: iso[0], title: true },
    { kind: 'time', value: iso[1], hour12: false, title: true },
    { kind: 'time', value: iso[0], title: 'Clocked in' },
    { kind: 'time', value: iso[0], className: 'tabular-nums' },
    { kind: 'time', value: 'not-a-date' },
    { kind: 'time', value: 'not-a-date', title: true },
    { kind: 'time', value: '' },
    { kind: 'time', value: null },
  )
  return cases
}

/**
 * First difference between two case elements, or null. Runs in jsdom (tests) and in the browser (via toString), so it
 * stays self-contained. Compares tagName, EVERY attribute (the union of both elements' names, sorted — an attribute only
 * the client renders, or only the server, is a difference; attribute order is not) and textContent.
 */
export function compareCase(a, b) {
  if (!a || !b) return `missing element (server ${!!a}, client ${!!b})`
  if (a.tagName !== b.tagName) return `tag ${a.tagName} ≠ ${b.tagName}`
  const names = [...new Set([...Array.from(a.attributes, (n) => n.name), ...Array.from(b.attributes, (n) => n.name)])].sort()
  for (const attr of names) {
    const x = a.getAttribute(attr), y = b.getAttribute(attr)
    if (x !== y) return `${attr} ${JSON.stringify(x)} ≠ ${JSON.stringify(y)}`
  }
  if (a.textContent !== b.textContent) return `text ${JSON.stringify(a.textContent)} ≠ ${JSON.stringify(b.textContent)}`
  return null
}

async function serverHtmlFor(cases) {
  process.env.NODE_ENV = 'production'   // external react-dom picks its build from the RUNTIME NODE_ENV (esbuild define does not reach it)
  const out = await (await esbuild()).build({ ...common, platform: 'node', format: 'esm', packages: 'external' })
  mkdirSync(OUT_DIR, { recursive: true })
  const file = join(OUT_DIR, `server-${process.pid}.mjs`)
  writeFileSync(file, out.outputFiles[0].text)
  return (await import(pathToFileURL(file).href)).serverHtml(cases)
}

export async function runElementCheck({ browsers, cases, zones = ['Asia/Manila', 'America/Los_Angeles'] }) {
  const html = await serverHtmlFor(cases)
  const iife = (await (await esbuild()).build({ ...common, platform: 'browser', format: 'iife', define: { 'process.env.NODE_ENV': '"production"' } })).outputFiles[0].text
  const results = []
  for (const { name, browser } of browsers) for (const zone of zones) {
    const ctx = await browser.newContext({ timezoneId: zone, locale: 'en-US' })
    const pageErrors = []
    try {
      const page = await ctx.newPage()
      page.on('pageerror', (e) => pageErrors.push(String(e.message ?? e)))
      await page.setContent(`<!doctype html><html><body><div id="root">${html}</div></body></html>`)
      await page.addScriptTag({ content: iife })
      // 1. independent render vs server markup, element by element (text + attributes)
      const diffs = await page.evaluate(([cs, cmpSrc]) => {
        const cmp = new Function(`return (${cmpSrc})`)()
        const client = document.createElement('div')
        client.innerHTML = globalThis.__phtClientHtml(cs)
        const out = []
        cs.forEach((_, i) => {
          const d = cmp(document.querySelector(`#root [data-case="${i}"]`)?.firstElementChild, client.querySelector(`[data-case="${i}"]`)?.firstElementChild)
          if (d) out.push(`case ${i} ${JSON.stringify(cs[i])}: ${d}`)
        })
        return out
      }, [cases, compareCase.toString()])
      // 2. real hydration with an explicit commit signal
      await page.evaluate((cs) => globalThis.__phtHydrate(cs), cases)
      let hydrated = true
      try { await page.waitForFunction(() => window.__phtHydrated === true, null, { timeout: 15000 }) } catch { hydrated = false }
      const recoverable = await page.evaluate(() => window.__phtRecoverable ?? [])
      results.push({ engine: name, zone, diffs, recoverable, pageErrors, hydrated })
    } finally { await ctx.close() }
  }
  return results
}
