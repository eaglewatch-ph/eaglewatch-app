#!/usr/bin/env node
// The planner of "affected-only Vitest on pull-request pushes", SHADOW phase (stage 1): which Vitest files would a PR push need,
// written to `unit-plan.json`. It changes NOTHING about what CI runs or proves: the full shards still run and
// `Every shard ran its unit tests` still proves `unit`. scripts/ci-unit-shadow-compare.mjs (nightly) pairs each plan with that run's
// full results; a test that failed in the full run but is not in an `affected` plan is a MISS. Design:
// claude-notes/plans/2026-11-16-ci-bloat/design-affected-unit-2026-11-19.md (Rev 2).
//
//   node scripts/ci-unit-plan.mjs --base <sha> --head <sha> [--expected-count N] [--out unit-plan.json] [--summary <file>]
//                                 [--run-id ID --run-attempt N --pr N --event-base SHA --pr-head SHA]   (bookkeeping copied into the plan)
//
// It ALWAYS writes a plan and exits 0 (a failure to plan is the plan `full`, with the reason in `why`): "full" is the answer to any doubt.
//
// WHAT IT PICKS (mode `affected`), the union of
//   1. every changed test file, and the owner of a changed snapshot (`__snapshots__/x.test.ts.snap` -> `x.test.ts`);
//   2. `vitest related` reach: Vitest's own module-graph resolution, called through its Node API (`getRelevantTestSpecifications`, what
//      `vitest related` itself calls) so that the files are LISTED, not run. Not `vitest list --filesOnly` (it has no `related` input) and
//      not `vitest related --run` (it runs the tests);
//   3. text readers (scripts/lib/ci-unit-reach.mjs): tests whose reachable code reads a changed file as text, which `related` cannot see;
//   4. always-run tests: those with a read the planner cannot resolve, a filesystem walk, child_process, a dynamic import or an
//      unresolvable alias anywhere in their reach, the scan tests of quick verify (scripts/lib/quick-unit-scan-tests.mjs) and the
//      `// verify-quick: always` markers, plus the sql-arms dependency tests when a change touches their inputs.
// WHEN IT SAYS `full` (fail closed): package.json / lockfile, vitest config or setup, tsconfig, scripts/lib/vitest-*, the node version
// files, the planner / workflow themselves, a deleted or renamed source file, a snapshot with no known owner, more than MAX_CHANGED_SOURCES changed sources, any
// supabase/** or SQL change, the `__ALL__` sentinel, an unavailable or malformed change list, an empty list that is not proven empty
// (the PR's own file count says otherwise, or is absent), a list shorter than the PR's own file count, and any error.
//
// The change list is `git diff --name-status -z -M <base>...<head>` (statuses added / modified / deleted / renamed), bound to the tested
// head SHA and the base SHA recorded in the plan, not the name-only helper scripts/ci-changed-files.mjs.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { SOURCE, SQL_ARMS_DEPS_TESTS, TEST_FILE, findScanTests, touchesSqlArmsDeps } from './lib/quick-unit-scan-tests.mjs'
import { buildReach, testsReading } from './lib/ci-unit-reach.mjs'

export const PLANNER_FORMAT = 1
/** More changed code files than this and the affected list is not worth trusting: run everything. */
export const MAX_CHANGED_SOURCES = 150
/** The files whose content is the planner's behaviour: their hash is the plannerVersion, so ANY change restarts the shadow count. */
export const PLANNER_FILES = ['scripts/ci-unit-plan.mjs', 'scripts/lib/ci-unit-reach.mjs', 'scripts/lib/quick-unit-scan-tests.mjs']

const VITEST_SKIP = (p) => p.startsWith('e2e/') || p.split('/').includes('node_modules') // vitest.config.ts: exclude ['e2e/**', 'node_modules/**']
const SHA = /^[0-9a-fA-F]{7,64}$/

export function computePlannerVersion(readSource) {
  const h = createHash('sha1')
  for (const f of PLANNER_FILES) h.update(`${f}\0${readSource(f) ?? ''}\0`)
  return `${PLANNER_FORMAT}-${h.digest('hex').slice(0, 10)}`
}

/**
 * `git diff --name-status -z -M` output -> change rows, or a reason string when it is not a list we can trust.
 * @returns {{ path: string, status: 'added'|'modified'|'deleted'|'renamed', from?: string }[] | string}
 */
export function parseNameStatus(text) {
  if (typeof text !== 'string') return 'the change list is not text'
  const tok = text.split('\0')
  if (tok[tok.length - 1] === '') tok.pop() // -z ends every record with NUL
  const rows = []
  for (let i = 0; i < tok.length; ) {
    const code = tok[i++]
    if (!/^(?:[AMDTUXB]|[RC]\d{0,3})$/.test(code ?? '')) return `unreadable status "${String(code).slice(0, 12)}" in the change list`
    const kind = code[0]
    const two = kind === 'R' || kind === 'C'
    const p1 = tok[i++]
    const p2 = two ? tok[i++] : undefined
    if (!p1 || (two && !p2) || p1.includes('\n') || (p2 ?? '').includes('\n')) return 'a path is missing or not one line in the change list'
    if (kind === 'A' || kind === 'C') rows.push({ path: two ? p2 : p1, status: 'added' })
    else if (kind === 'M' || kind === 'T') rows.push({ path: p1, status: 'modified' })
    else if (kind === 'D') rows.push({ path: p1, status: 'deleted' })
    else if (kind === 'R') rows.push({ path: p2, status: 'renamed', from: p1 })
    else return `unmerged or unknown status "${code}" in the change list` // U, X, B
  }
  return rows
}

const BASENAME_FULL = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', '.nvmrc', '.node-version', '.tool-versions', '.npmrc'])
const FULL_PATTERNS = [
  [/(?:^|\/)tsconfig[^/]*\.json$/, 'a tsconfig'],
  [/(?:^|\/)(?:vitest|vite)\.config\.[^/]+$/, 'the vitest / vite config'],
  [/^vitest\.[^/]+$/, 'a vitest setup file'],
  [/^scripts\/lib\/vitest-/, 'scripts/lib/vitest-*'],
  [/^scripts\/(?:ci-unit-|lib\/ci-unit-)/, 'the unit planner or its proof scripts'],
  [/^scripts\/lib\/quick-unit-scan-tests\.mjs$/, 'the scan-test rules the planner shares'],
  [/^\.github\/workflows\/checks\.yml$/, 'the checks workflow'],
]

/** Why a path alone forces the full suite, or null. */
function fullReason(p) {
  if (p === '__ALL__') return 'the __ALL__ sentinel (every file changed)'
  if (p.startsWith('supabase/') || /\.sql$/i.test(p)) return 'a supabase/ or SQL file changed'
  if (BASENAME_FULL.has(p.slice(p.lastIndexOf('/') + 1))) return `${p} changed`
  for (const [re, what] of FULL_PATTERNS) if (re.test(p)) return `${what} changed`
  return null
}

/** `dir/__snapshots__/x.test.ts.snap` -> `dir/x.test.ts` (Vitest's default snapshot location), or null for a .snap that is not in that shape. */
const snapshotOwner = (p) => {
  const m = /^(?:(.*)\/)?__snapshots__\/([^/]+)\.snap$/.exec(p)
  return m ? (m[1] ? `${m[1]}/${m[2]}` : m[2]) : null
}

const fullPlan = (base, head, why, changed = []) => ({ base, head, mode: 'full', changed, tests: [], why: Array.isArray(why) ? why : [why] })

/**
 * Pure: the plan for one push. Everything impure comes in through the arguments, so scripts/__tests__/ci-unit-plan.test.ts drives every case.
 * @param {{
 *   base: string, head: string, diff: string | null, expectedCount?: number | null,
 *   tracked: string[], read: (path: string) => string | null, exists?: (path: string) => boolean,
 *   related: (existingChanged: string[]) => string[] | Promise<string[]>,
 *   plannerVersion?: string, meta?: object
 * }} input diff: `git diff --name-status -z -M base...head` stdout, null when git failed; related: vitest's own related-reach (repo-relative test paths)
 * @returns {Promise<any>} { plannerVersion, base, head, mode, changed, tests, why, counts?, meta? }
 */
export async function buildPlan({ base, head, diff, expectedCount = null, tracked, read, exists = () => true, related, plannerVersion = 'test', meta = {} }) {
  const finish = (plan) => ({ plannerVersion, ...plan, meta })
  try {
    if (typeof base !== 'string' || !SHA.test(base) || typeof head !== 'string' || !SHA.test(head)) {
      return finish(fullPlan(base, head, 'base or head sha missing or malformed'))
    }
    if (diff === null) return finish(fullPlan(base, head, 'git could not list the changes (a missing base commit, or a git error)'))
    const changed = parseNameStatus(diff)
    if (typeof changed === 'string') return finish(fullPlan(base, head, changed))
    const paths = [...new Set(changed.flatMap((c) => (c.from ? [c.path, c.from] : [c.path])))]

    const why = []
    if (changed.length === 0 && expectedCount !== 0) why.push(`the change list is empty but is not proven empty (the PR reports ${expectedCount ?? 'no'} files)`)
    if (typeof expectedCount === 'number' && changed.length < expectedCount) why.push(`the change list has ${changed.length} entries, fewer than the PR's ${expectedCount} files`)
    for (const p of paths) {
      const r = fullReason(p)
      if (r && !why.includes(r)) why.push(r)
    }
    const codeChanged = paths.filter((p) => SOURCE.test(p))
    if (changed.some((c) => (c.status === 'deleted' || c.status === 'renamed') && SOURCE.test(c.status === 'renamed' ? c.from : c.path))) {
      why.push('a source file was deleted or renamed (`vitest related` cannot crawl from a file that is gone)')
    }
    if (codeChanged.length > MAX_CHANGED_SOURCES) why.push(`${codeChanged.length} changed code files (more than ${MAX_CHANGED_SOURCES})`)
    if (why.length) return finish(fullPlan(base, head, why, changed))

    // ── affected: the union of the four sources ──
    const reach = buildReach(tracked, read)
    const universe = new Set(reach.tests)
    const trackedSet = new Set(tracked)
    const existing = paths.filter((p) => exists(p) && trackedSet.has(p))
    const changedTests = paths.filter((p) => universe.has(p) && trackedSet.has(p))
    const relatedTests = existing.length ? [...(await related(existing))] : []
    const textReaders = testsReading(reach.readsByTest, paths)
    const scanTests = findScanTests(tracked, read, { skip: VITEST_SKIP })
    // a changed .snap has no import edge and no read naming it, yet CI does not update snapshots: its owning test must run (full when it has none)
    const snapPaths = paths.filter((p) => /\.snap$/.test(p))
    const snapshotOwners = snapPaths.map(snapshotOwner).filter((t) => t && universe.has(t) && trackedSet.has(t))
    if (snapshotOwners.length < snapPaths.length) {
      return finish(fullPlan(base, head, 'a snapshot file changed whose owning test file is not known', changed))
    }
    const sqlArms = paths.some(touchesSqlArmsDeps) ? SQL_ARMS_DEPS_TESTS.filter((t) => universe.has(t)) : []
    const unresolved = [...reach.alwaysRun.keys()]
    const tests = [...new Set([...changedTests, ...snapshotOwners, ...relatedTests, ...textReaders, ...scanTests, ...sqlArms, ...unresolved])].filter((t) => universe.has(t)).sort()
    return finish({
      base,
      head,
      mode: 'affected',
      changed,
      tests,
      why: [`affected: ${tests.length} of ${universe.size} test files`],
      counts: {
        universe: universe.size,
        selected: tests.length,
        changedTests: changedTests.length,
        snapshotOwners: snapshotOwners.length,
        related: relatedTests.length,
        textReaders: textReaders.length,
        scanTests: scanTests.length,
        sqlArmsDeps: sqlArms.length,
        alwaysRunUnresolved: unresolved.length,
      },
    })
  } catch (err) {
    return finish(fullPlan(base, head, `planner error: ${err?.message ?? String(err)}`))
  }
}

/** The job-summary Markdown of a plan. */
export function summaryMarkdown(plan) {
  const lines = [`### Unit plan (shadow, planner ${plan.plannerVersion})`, '', `Mode: **${plan.mode}** | changed paths: ${plan.changed?.length ?? 0} | base \`${String(plan.base).slice(0, 12)}\` | head \`${String(plan.head).slice(0, 12)}\``]
  for (const w of plan.why ?? []) lines.push(`- ${w}`)
  if (plan.counts) {
    const c = plan.counts
    lines.push('', `Selected ${c.selected} of ${c.universe} test files (${((100 * c.selected) / Math.max(1, c.universe)).toFixed(1)}%): changed ${c.changedTests}, related ${c.related}, text readers ${c.textReaders}, scan ${c.scanTests}, sql-arms deps ${c.sqlArmsDeps}, always-run (unresolved reach) ${c.alwaysRunUnresolved}.`)
  }
  lines.push('', 'Shadow only: the full Vitest shards still run and still prove `unit`; the nightly comparer checks this plan against their results.')
  return `${lines.join('\n')}\n`
}

// ── CLI ──────────────────────────────────────────────────────────────────────
function git(args) {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  return r.error || r.status !== 0 ? null : r.stdout
}

function flag(argv, name) {
  const i = argv.indexOf(name)
  return i === -1 ? undefined : argv[i + 1]
}

/** Vitest's own `related` resolution, listing the files without running a test. */
async function vitestRelated(files, root) {
  const { createVitest } = await import('vitest/node')
  const v = await createVitest('test', { watch: false, run: true, related: files, passWithNoTests: true, reporters: [] })
  try {
    const specs = await v.getRelevantTestSpecifications()
    return [...new Set(specs.map((s) => relative(root, s.moduleId).split('\\').join('/')))]
  } finally {
    await v.close()
  }
}

async function main(argv) {
  const out = flag(argv, '--out') ?? 'unit-plan.json'
  const summary = flag(argv, '--summary')
  const base = flag(argv, '--base') ?? ''
  const head = flag(argv, '--head') ?? ''
  const num = (n) => (n !== undefined && /^\d+$/.test(n) ? Number(n) : null)
  let plan
  try {
    const top = git(['rev-parse', '--show-toplevel'])?.trim()
    if (top) process.chdir(top)
    const root = process.cwd()
    const readSource = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null)
    const sha = (s) => (SHA.test(s) ? s : null)
    const diff = sha(base) && sha(head) ? git(['diff', '--name-status', '-z', '-M', '--no-ext-diff', `${base}...${head}`]) : null
    const tracked = (git(['ls-files', '-z']) ?? '').split('\0').filter(Boolean)
    plan = await buildPlan({
      base,
      head,
      diff,
      expectedCount: num(flag(argv, '--expected-count')),
      tracked,
      read: readSource,
      exists: existsSync,
      related: (files) => vitestRelated(files, root),
      plannerVersion: computePlannerVersion(readSource),
      meta: {
        workspace: root, // lets the comparer turn Vitest's absolute test paths into repo paths
        runId: flag(argv, '--run-id') ?? null,
        runAttempt: num(flag(argv, '--run-attempt')),
        pr: num(flag(argv, '--pr')),
        eventBase: flag(argv, '--event-base') ?? null,
        prHead: flag(argv, '--pr-head') ?? null,
      },
    })
  } catch (err) {
    plan = { plannerVersion: 'unknown', base, head, mode: 'full', changed: [], tests: [], why: [`planner error: ${err?.message ?? String(err)}`], meta: {} }
  }
  mkdirSync(dirname(resolve(out)), { recursive: true })
  writeFileSync(out, `${JSON.stringify(plan, null, 2)}\n`)
  const md = summaryMarkdown(plan)
  console.log(md)
  if (summary) appendFileSync(summary, `${md}\n`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then(
    () => process.exit(0),
    (err) => {
      console.error(`ci-unit-plan: ${err?.message ?? err}`)
      process.exit(0) // a shadow planner never fails a job
    },
  )
}

