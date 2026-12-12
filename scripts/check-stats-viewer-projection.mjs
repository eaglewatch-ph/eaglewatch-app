#!/usr/bin/env node
// scripts/check-stats-viewer-projection.mjs  —  npm run lint:viewer-projection
//
// THE VIEWER-PROJECTION BOUNDARY CHECK, asked for by name in the 2026-09-14
// design review of the Critical Incident statistics page: "every server->client
// stats serialization applies the redaction (catches the P1 class)".
//
// The P1 it catches. `ci_stats()` / `ci_stats_rows()` return delivery data to
// every viewer, and delivery data is admin-only (amendments D3/D17b). The rule
// was written down and three consumers applied it — the export route,
// DeliveryStatus.tsx, dataQualityRows(), plus insights.ts in the 09-11 pass —
// while the server action, the page's own RSC payload and the rows action
// serialized it verbatim to every SA and supervisor for eleven days. Every card
// that displays it self-gates, so the page LOOKED right: hiding a component does
// not remove its data from the response. The primary fix is a shared projection
// plus a branded type only that module can produce, so `npm run typecheck`
// refuses an unprojected payload at a boundary. This guard covers what a type
// cannot: a NEW reader of the raw RPC, and a cast that launders the brand away.
//
// FOUR ASSERTIONS
//
//   1. Boundary import (DERIVED scan set, not a file list). Every tracked
//      ts/tsx outside lib/ci-stats/ that imports lib/ci-stats/query — the only
//      way to hold a raw RPC result — must also import the projection module or
//      the export-redaction module. A new page or action that forgets entirely
//      is then red on the day it lands, which is the case a file allowlist
//      cannot cover.
//   2. Per-call projection. In those files, the number of projection calls must
//      be at least the number of calls to a fetch helper that can carry
//      redactable data. Deliberately a COUNT, and it is what a dependency-free
//      grep can honestly assert: it catches "a fourth fetch was added and
//      nothing was projected", not "the wrong variable was projected". `tsc` is
//      the check that covers the latter — see assertion 4's note.
//   3. No laundering cast. Inside the statistics surface, `as CiStatsResult` /
//      `as Partial<CiStatsResult>` / `as CiStatsRow` re-asserts that the
//      redacted fields are present and puts the optionality back to sleep. That
//      is not hypothetical: CiDetailPanel.tsx did exactly this
//      (`a.data.current as CiStatsResult`) and it is how a projected payload
//      became "the complete result" again. A cast to the PROJECTED shape is
//      legal — the redacted fields are optional there, so it cannot lie about
//      them. Casting TO the branded type outside the projection module is also
//      refused: the brand is the whole enforcement mechanism.
//   4. The rule's own lists resolve. Every column in CI_ADMIN_ONLY_ROW_COLUMNS
//      exists in CI_CSV_COLUMNS and every redacted field name appears in
//      types.ts. This is the anti-blindness control: a renamed field would
//      otherwise leave the projection deleting keys that no longer exist, and
//      every run — this guard's included — would look clean.
//
// Exit 1 on any violation. Matchers live in scripts/lib/viewer-projection-matchers.mjs
// and are unit-tested, fixtures that must come back RED included, in
// scripts/__tests__/viewer-projection-matchers.test.ts.
import { readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { importsFrom, callSites, launderingCasts } from './lib/viewer-projection-matchers.mjs'

const SURFACES = [{
  label: 'Critical Incident Statistics',
  // The module that owns the rule, and the one that owns the export-shaped half.
  queryModule: '@/lib/ci-stats/query',
  projectionModules: ['@/lib/ci-stats/viewer-projection', '@/lib/ci-stats/export'],
  // A file under here legitimately holds a raw result (it is where the RPC is
  // read and where the projection is defined), so it is not a boundary.
  ownerDir: 'lib/ci-stats/',
  // EVERY fetch helper in query.ts. `fetchCiStatsNow` used to be excluded on the
  // grounds that CiStatsNow carries no delivery data, so a projection call would
  // have nothing to do — true, and exactly the reasoning that was true of
  // `delivery.resends` until it wasn't. An exclusion is a standing claim about a
  // payload's contents that nothing re-checks, and it took the board out of the
  // count that makes a FOURTH reader red on the day it lands. The board now goes
  // through an identity projection (projectCiStatsNowForViewer) for the brand
  // alone, so nothing here needs to know what is or isn't inside it.
  redactableFetches: ['fetchCiStats', 'fetchCiStatsKeys', 'fetchCiStatsNow', 'fetchCiStatsRowsPage', 'iterateCiStatsRows'],
  projections: [
    'projectCiStatsForViewer', 'projectCiStatsForViewerOrNull', 'projectCiStatsRowsForViewer',
    'projectCiStatsNowForViewer', 'stripDeliveryForExport', 'redactCsvCellForExport',
  ],
  // Where a laundering cast matters. lib/ci-stats/ is excluded by ownerDir.
  surfaceDirs: [
    'app/dashboard/reports/securityassistant/critical-incident/',
    'components/ci-stats/',
    'app/api/export/ci-stats/',
  ],
  rawTypes: ['CiStatsResult', 'CiStatsRow'],
  brandTypes: ['CiStatsForViewer', 'CiStatsRowForViewer', 'CiStatsNowForViewer'],
  brandOwner: 'lib/ci-stats/viewer-projection.ts',
  // ANTI-BLINDNESS: the derivation must keep producing these. A matcher that
  // stops seeing the query import derives an EMPTY boundary set and reports a
  // clean run over the whole repo — the exact shape this file exists to prevent.
  knownBoundaryFiles: [
    'app/dashboard/reports/securityassistant/critical-incident/stats/actions.ts',
    'app/dashboard/reports/securityassistant/critical-incident/stats/page.tsx',
    'app/api/export/ci-stats/route.ts',
    // The home-dashboard Critical Incidents pill. It reads only two tile counts
    // and is admin-gated, so it exposes nothing — but it read `ci_stats_now`
    // through a hand-rolled `.rpc()` until 2026-09-16, which put it outside this
    // derivation entirely. A reader the guard cannot see is the thing the guard
    // is for; it now imports the query module like the other three.
    'lib/dashboard/actions/critical-incidents.ts',
  ],
  // Assertion 4's inputs.
  listsFile: 'lib/ci-stats/viewer-projection.ts',
  csvColumnsFile: 'lib/ci-stats/csv-columns.ts',
  typesFile: 'lib/ci-stats/types.ts',
}]

const problems = []
const notes = []

function trackedFiles() {
  // Directory pathspecs, extension filtered in JS: `git ls-files 'lib/**/*.ts'`
  // silently skips every file directly in lib/ (** needs an intervening /), which
  // has already left two guards 83 files short of a "clean" run.
  const out = execFileSync('git', ['ls-files', 'app', 'components', 'lib'], { encoding: 'utf8' })
  return out.split('\n').filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))
}

const files = trackedFiles()
if (files.length < 500) problems.push(`scan set is only ${files.length} files — the git ls-files pathspec is wrong`)

/** String list literal `export const NAME = ['a', 'b'] as const`. */
function stringList(src, name) {
  const m = new RegExp(`${name}\\s*=\\s*\\[([^\\]]*)\\]`).exec(src)
  if (!m) return null
  return [...m[1].matchAll(/['"`]([^'"`]+)['"`]/g)].map((x) => x[1])
}

for (const s of SURFACES) {
  const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : null)

  // ---- 1. Boundary import, over a derived scan set -------------------------
  const boundary = files.filter((f) => !f.startsWith(s.ownerDir) && !f.includes('__tests__') && !f.endsWith('.test.ts') && !f.endsWith('.test.tsx'))
    .filter((f) => { const src = read(f); return src ? importsFrom(src, s.queryModule) : false })

  for (const known of s.knownBoundaryFiles) {
    if (!boundary.includes(known)) {
      problems.push(`[${s.label}] the boundary derivation lost ${known} — it reads ${s.queryModule}, so either the file moved (update knownBoundaryFiles) or the import matcher has gone blind and this whole run is vacuous`)
    }
  }
  notes.push(`[${s.label}] ${boundary.length} server->client boundary file(s) reading ${s.queryModule}`)

  for (const f of boundary) {
    const src = read(f)
    if (!s.projectionModules.some((m) => importsFrom(src, m))) {
      problems.push(`${f}: reads ${s.queryModule} but imports no viewer projection (${s.projectionModules.join(' or ')}) — a raw ci_stats result reaches a client from here`)
      continue
    }

    // ---- 2. Per-call projection -------------------------------------------
    const fetches = callSites(src, s.redactableFetches)
    const projected = callSites(src, s.projections)
    if (projected.length < fetches.length) {
      problems.push(
        `${f}: ${fetches.length} redactable fetch call(s) (line${fetches.length === 1 ? '' : 's'} ${fetches.map((x) => x.line).join(', ')}) ` +
        `but only ${projected.length} projection call(s) — one of them hands the RPC's answer over unredacted`,
      )
    }
  }

  // ---- 3. No laundering cast ---------------------------------------------
  const surfaceFiles = files.filter((f) => s.surfaceDirs.some((d) => f.startsWith(d)))
  if (surfaceFiles.length === 0) problems.push(`[${s.label}] surfaceDirs matched no files — the paths are stale`)
  for (const f of surfaceFiles) {
    const src = read(f)
    for (const c of launderingCasts(src, s.rawTypes)) {
      problems.push(`${f}:${c.line}: \`as ${c.type}\` re-asserts that the redacted fields are present — cast to the projected shape (CiStatsForViewerShape) instead`)
    }
  }
  for (const f of files.filter((f) => f !== s.brandOwner)) {
    const src = read(f)
    if (!src) continue
    for (const c of launderingCasts(src, s.brandTypes)) {
      problems.push(`${f}:${c.line}: \`as ${c.type}\` forges the projection brand — only ${s.brandOwner} may mint one`)
    }
  }

  // ---- 4. The rule's own lists resolve ------------------------------------
  const lists = read(s.listsFile)
  const csv = read(s.csvColumnsFile)
  const types = read(s.typesFile)
  if (!lists || !csv || !types) {
    problems.push(`[${s.label}] cannot read ${[s.listsFile, s.csvColumnsFile, s.typesFile].filter((f) => !read(f)).join(', ')}`)
  } else {
    const rowCols = stringList(lists, 'CI_ADMIN_ONLY_ROW_COLUMNS')
    const csvCols = stringList(csv, 'CI_CSV_COLUMNS')
    const deliveryFields = stringList(lists, 'CI_ADMIN_ONLY_DELIVERY_FIELDS')
    const dqFields = stringList(lists, 'CI_ADMIN_ONLY_DATA_QUALITY_FIELDS')
    for (const [name, list] of [['CI_ADMIN_ONLY_ROW_COLUMNS', rowCols], ['CI_CSV_COLUMNS', csvCols], ['CI_ADMIN_ONLY_DELIVERY_FIELDS', deliveryFields], ['CI_ADMIN_ONLY_DATA_QUALITY_FIELDS', dqFields]]) {
      if (!list || list.length === 0) problems.push(`[${s.label}] ${name} read as empty — the redaction rule would delete nothing and every run would look clean`)
    }
    for (const c of rowCols ?? []) {
      if (!(csvCols ?? []).includes(c)) problems.push(`[${s.label}] CI_ADMIN_ONLY_ROW_COLUMNS names "${c}", which is not a CI_CSV_COLUMNS column — renamed? the CSV redaction is a no-op for it`)
    }
    for (const f of [...(deliveryFields ?? []), ...(dqFields ?? [])]) {
      if (!new RegExp(`\\b${f}\\b`).test(types)) problems.push(`[${s.label}] redacted field "${f}" appears nowhere in ${s.typesFile} — renamed? the projection deletes a key that no longer exists`)
    }
    notes.push(`[${s.label}] rule covers ${deliveryFields?.length ?? 0} delivery field(s), ${dqFields?.length ?? 0} data_quality counter(s), ${rowCols?.length ?? 0} row column(s)`)
  }
}

for (const n of notes) console.log(`  ${n}`)
if (problems.length) {
  console.error(`\n✗ viewer-projection guard — ${problems.length} violation(s):\n`)
  for (const p of problems) console.error(`  • ${p}`)
  console.error('\nSee lib/ci-stats/viewer-projection.ts for the rule and why it is one shared projection rather than one per card.')
  process.exit(1)
}
console.log('✓ viewer-projection guard — every server->client statistics boundary applies the redaction')
