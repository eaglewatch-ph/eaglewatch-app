#!/usr/bin/env node
// scripts/check-datetime-join.mjs — `npm run lint:datetime-join`
//
// Blocks a date AND a time formatted by ONE Intl call. Safari on every iPhone joins the two
// halves with " at " ("Oct 4, 2026 at 8:05 PM") where Node — the server render — prints
// ", " → the server HTML and the client render disagree → React hydration error 418 on iOS
// only (Sentry: ≈30 iOS events before the fix, first on the guard sound-off list).
// formatPhtDateTime(value, '<preset>') (lib/datetime/pht-datetime.ts) formats the halves
// separately and joins them itself. Rules R1–R6 (R5 Date→text coercion, R6 date-library import), resolution and blind spots:
// scripts/lib/datetime-join-matchers.mjs — read its header before trusting a green run.
//
// Needs the `typescript` package, so it runs in checks.yml (Typecheck + Vitest) and in
// .githooks/pre-push — NOT in static-guards.yml, which is dependency-free by contract.
// checks.yml skips draft PRs: run it locally while a PR is a draft.
//
// Every run: self-test first (the matcher must still bite), then per-root file floors and
// per-API-family call floors — a scan that sees too little has gone blind, not clean.
//
// Runtime: ~2-5 s over the whole tree (measured) — the `new Date` term in PREFILTER lets almost every file
// through to the TypeScript parser, so this is seconds, not the sub-second a text-only prefilter would give.
//
// Opt-out: `// datetime-join-ok: <reason>` on the line holding the method name /
// DateTimeFormat / coercion / module specifier, or on its own line directly above. Reason required; tz-ok does not count.
//
// R7 (advisory): a bare {formatPhtDateTime(…)} / {formatDatePHT(…)} / {formatTimestampDatePHT(…)} / {formatPhtTimeIso(…)} JSX
// child that the codemod (scripts/codemods/datetime-presets.mjs, jsxSites + CALLEES) could convert to <PhtDateTime> / <PhtDate> /
// <PhtTime> (a machine-readable <time>). An ALIASED helper import (`import { formatDatePHT as fmt }`) is invisible to it, by design.
// Sites the codemod keeps on purpose (React-PDF, a flex parent with siblings, …) are not reported. Fails only with
// --strict — which `npm run lint:datetime-join` (CI, pre-push) passes since 2026-10-09, when main reached 0 R7 sites; a
// bare run prints them and exits 0. Under GITHUB_ACTIONS each one is also emitted as a ::warning annotation.
//
// Usage:
//   node scripts/check-datetime-join.mjs                    # scan tracked app/ components/ lib/ hooks/
//   node scripts/check-datetime-join.mjs <file...>          # scan specific files (floors skipped)
//   node scripts/check-datetime-join.mjs --strict [file...] # R7 sites fail the run too (= npm run lint:datetime-join)
// Exit 1 on any R1–R6 finding, broken self-test, unreadable file, parse error or floor breach (R7 only with --strict).
import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { jsxSites, elementFor, CALLEES } from './codemods/datetime-presets.mjs'
import { ROOTS, FAMILIES, scanFile, scanSetFrom, runSelfTest } from './lib/datetime-join-matchers.mjs'

/** ~75% of the counts measured after the PR A migration (hooks/ holds 1 file: max(1, floor(0.75 × 1)) = 1,
 *  because a floor of 0 can never trip). Raise them when the tree grows; a drop below means the scan
 *  went blind (moved directory, broken prefilter, parser change). */
export const FILE_FLOORS = { app: 1327, components: 541, lib: 1074, hooks: 1 }
export const FAMILY_FLOORS = { toLocaleString: 192, toLocaleDateString: 158, toLocaleTimeString: 18, DateTimeFormat: 5, newDate: 1029 }

const FIX =
  '  Fix: formatPhtDateTime(value, \'<preset>\'[, { hour12, timeZone }]) from lib/datetime/pht-datetime.ts —\n' +
  '  presets: Object.keys(PHT_DATETIME_PRESETS) (medium, mediumSeconds, …, long, numeric). A date-only or\n' +
  '  time-only call is fine. Options the guard cannot read (R3): inline them as a literal or a local const.\n' +
  '  Genuinely never rendered in a browser AND must stay one call: `// datetime-join-ok: <reason>` on the\n' +
  '  line or the comment line directly above (tz-ok does not count).\n' +
  '  R5: format the Date with formatPhtDateTime / formatDatePHT, or toISOString() for a machine value.\n' +
  '  R6: no date libraries — use lib/datetime/.\n'

/** Anti-blindness: error strings for every per-root file count and per-family call count below
 *  its floor (empty = the scan saw enough). Exported so the breach branches are unit-tested. */
export function checkFloors(perRoot, seen) {
  const errors = []
  for (const [r, floor] of Object.entries(FILE_FLOORS)) if (perRoot[r] < floor) errors.push(`floor: ${r}/ scanned ${perRoot[r]} file(s) < ${floor} — the scan went blind`)
  for (const [k, floor] of Object.entries(FAMILY_FLOORS)) if (seen[k] < floor) errors.push(`floor: ${k} calls seen ${seen[k]} < ${floor} — the scan went blind`)
  return errors
}

/** R7 (advisory): a helper call (every callee of the codemod's CALLEES table) as a bare JSX child that the codemod could
 *  convert to its component. Kept sites (React-PDF, flex parent with siblings, …) are not reported — they are deliberate. */
export function advisoryForFile(file, text) {
  if (!/\.[jt]sx$/.test(file)) return []
  return jsxSites(file, text).sites.map((s) => {
    const [line, column] = s.id.slice(file.length + 1).split(':').map(Number)
    return { file, line, column, callee: s.callee, component: s.component, inputMode: s.inputMode, valueText: s.valueText, preset: s.preset, opts: s.opts }
  })
}
export function advisoryJsx(files, readText) {
  return files.flatMap((file) => advisoryForFile(file, readText(file)))
}
export const exitCode = ({ errors, findings, advisory, strict }) => (errors.length || findings.length || (strict && advisory.length) ? 1 : 0)

// GitHub workflow-command escaping: data → % \r \n; properties additionally : and , (Codex S4 — a multi-line
// value expression would otherwise split the annotation).
const escData = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
const escProp = (s) => escData(s).replace(/:/g, '%3A').replace(/,/g, '%2C')
// The element to write, as ONE line (a multi-line value expression is collapsed). A site without callee / opts is a formatPhtDateTime one.
const elementOf = (a) => elementFor({ callee: 'formatPhtDateTime', component: 'PhtDateTime', inputMode: 'value', opts: {}, ...a, valueText: a.valueText.replace(/\s+/g, ' ') })
export const annotation = (a) =>
  `::warning file=${escProp(a.file)},line=${a.line},col=${a.column}::${escData(`datetime-join R7 (advisory): use ${elementOf(a)}`)}`

const fmt = (o) => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(', ')

function main() {
  const broken = runSelfTest()
  if (broken.length) {
    console.error('✗ datetime-join guard: matcher broken — self-test mismatches:')
    for (const b of broken) console.error(`  ${b}`)
    process.exit(1)
  }
  const strict = process.argv.includes('--strict')
  const explicit = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const files = explicit.length ? explicit : scanSetFrom(execSync('git ls-files app components lib hooks', { encoding: 'utf8', maxBuffer: 1 << 26 }))
  const perRoot = Object.fromEntries(ROOTS.map((r) => [r, 0]))
  const seen = Object.fromEntries(FAMILIES.map((f) => [f, 0]))
  const errors = []
  const findings = []
  const advisory = []
  for (const f of files) {
    let text
    try {
      text = readFileSync(f, 'utf8')
    } catch (e) {
      errors.push(`${f}: cannot read (${e.code ?? e.message})`)
      continue
    }
    const root = f.split('/')[0]
    if (root in perRoot) perRoot[root]++
    const r = scanFile(f, text)
    errors.push(...r.parseErrors)
    for (const k of FAMILIES) seen[k] += r.seen[k]
    for (const x of r.findings) findings.push({ file: f, ...x })
    advisory.push(...advisoryForFile(f, text)) // from the text already read: one read per file, one unreadable-file path
  }
  console.log(`datetime-join guard: self-test ok; ${files.length} file(s) — per root: ${fmt(perRoot)}; calls seen: ${fmt(seen)}`)
  if (!explicit.length) errors.push(...checkFloors(perRoot, seen))
  if (advisory.length) {
    console.log(`\nℹ datetime-join advisory R7: ${advisory.length} bare {${Object.keys(CALLEES).join('|')}(…)} JSX child(ren) — render the matching <PhtDateTime> / <PhtDate> / <PhtTime> instead (machine-readable <time>; see components/datetime/)${strict ? '' : ' — not failing (pass --strict to fail)'}`)
    for (const a of advisory) {
      console.log(`  ${a.file}:${a.line}:${a.column}  ${a.callee}(${a.valueText.replace(/\s+/g, ' ')}${a.preset !== undefined ? `, '${a.preset}'` : ''})  →  ${elementOf(a)}`)
      if (process.env.GITHUB_ACTIONS) console.log(annotation(a))
    }
  }
  if (errors.length) {
    console.error(`\n✗ datetime-join guard: ${errors.length} error(s)`)
    for (const e of errors) console.error(`  ${e}`)
    process.exit(exitCode({ errors, findings, advisory, strict }))
  }
  if (findings.length) {
    console.error(`\n✗ datetime-join guard: ${findings.length} finding(s)\n`)
    for (const x of findings) {
      console.error(`  ${x.file}:${x.line}:${x.column}  [${x.rule}] ${x.method}${x.why ? ` — ${x.why}` : ''}${x.emptyMarker ? ' (datetime-join-ok marker has no reason)' : ''}`)
      console.error(`    ${x.text}`)
    }
    console.error('\n' + FIX)
    process.exit(exitCode({ errors, findings, advisory, strict }))
  }
  if (strict && advisory.length) {
    console.error(`\n✗ datetime-join guard: --strict — ${advisory.length} advisory R7 site(s) must become <PhtDateTime> / <PhtDate> / <PhtTime>`)
    process.exit(exitCode({ errors, findings, advisory, strict }))
  }
  console.log('✓ datetime-join guard: no violations')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
