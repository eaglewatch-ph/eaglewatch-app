// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'

// These scan the whole repo (or run the analyzer over many sources); under machine load they pass alone but exceed the 15 s
// default, so the file gets a longer per-test timeout.
vi.setConfig({ testTimeout: 120_000 })

// Owner-requested contract (final wave M7): the PAID model call is reachable from exactly the routes we expect.
// Read from the real import graph (source text + a small resolver), not by regexing one file:
//   claude.ts  <- review.ts  <- pending.ts / the 'use server' actions file (allowModelCall:false only: apply / reject / counts views)
//   claude.ts  <- review.ts  <- lib/ai-grammar/review-entry.ts (getGrammarReview, allowModelCall:true) <- app/api/ai-grammar/review/route.ts
// getGrammarReview is ROUTE-ONLY (PR 3d-2 item g): no 'use server' file may export, name, import or (through any chain of plain
// modules) reach the review entry — a Server Action is callable by id and queues behind every other action on the page.
//   claude.ts  <- filing.ts  <- app/api/ai-grammar/filing/route.ts
//   claude.ts  <- app/api/cron/ai-grammar-batch-collect/route.ts   (classifyStopReason / classifyBatchError only, no model call)
// A new importer anywhere else fails here until someone decides, on purpose, that it may spend.

const ROOT = join(__dirname, '..', '..', '..')
const SOURCE_DIRS = ['app', 'lib', 'components', 'hooks', 'scripts']
const CLAUDE = 'lib/ai-grammar/claude.ts'
const ACTIONS = 'app/dashboard/reports/securityassistant/_shared/ai-grammar-actions.ts'
const PENDING_READERS = [
  'app/dashboard/reports/securityassistant/uir/actions.ts', 'app/dashboard/reports/securityassistant/uir/_section/QueueSection.tsx',
  'app/dashboard/reports/securityassistant/uir/page.tsx', 'app/dashboard/reports/securityassistant/other-clients/uir/page.tsx',
  'app/dashboard/reports/securityassistant/planet-sports/uir/page.tsx',
  // PR 3d-2 Task 13: Compliance "AI review" markers count stored suggestions via classifyPendingRows (facts only, no model call).
  'app/dashboard/reports/securityassistant/uir/_section/ComplianceSection.tsx',
  'app/dashboard/reports/securityassistant/uir/compliance/page.tsx',
  'app/dashboard/reports/securityassistant/other-clients/uir/compliance/page.tsx',
  'app/dashboard/reports/securityassistant/planet-sports/uir/compliance/page.tsx',
]
// Modules of the McDo auto-send that reach the model call on purpose (the pre-send and the type suggestion), plus whatever the
// sender, its cron route and the approve step add as they wire them in.
const MCDO_AUTOSEND = [
  'lib/mcdo-form/ai-presend.ts', 'lib/mcdo-form/ai-type-suggest.ts',
  'lib/mcdo-form/sender.ts', 'app/api/cron/mcdo-form-send/route.ts', // the cron run calls runAiPresend before it sends
  'lib/mcdo-form/approval.ts', // the approve step's prep-only kick runs the pre-send for the approved ids (uir/actions.ts already reaches claude.ts via pending.ts)
  'app/dashboard/admin/mcdo-uir-stats/actions.ts', // Test send (reaches the model through test-send.ts)
  'app/dashboard/admin/mcdo-uir-stats/test-send.ts', // admin Test send runs the pre-send for the chosen rows (no session user; billed like the sender)
]
const REVIEW_ENTRY = 'lib/ai-grammar/review-entry.ts'
const REVIEW_ROUTE = 'app/api/ai-grammar/review/route.ts'

type Sources = Record<string, string>

const isTest = (p: string) => /(^|\/)__tests__\//.test(p) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p)

function walk(dir: string, out: string[]) {
  for (const name of readdirSync(join(ROOT, dir))) {
    if (name === 'node_modules' || name === '.next' || name.startsWith('.')) continue
    const rel = posix.join(dir, name)
    if (statSync(join(ROOT, rel)).isDirectory()) walk(rel, out)
    else if (/\.[cm]?[jt]sx?$/.test(name) && !isTest(rel)) out.push(rel)
  }
}
function loadRepo(): Sources {
  const files: string[] = []
  for (const d of SOURCE_DIRS) { try { walk(d, files) } catch { /* directory absent */ } }
  return Object.fromEntries(files.map((f) => [f, readFileSync(join(ROOT, f), 'utf8')]))
}

/** Drop comments (not `://` inside strings) so a mention in prose is not an import or a call. */
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

/** Module specifiers a file imports at run time: `import type` is erased and does not count. */
function valueImports(src: string): string[] {
  const code = stripComments(src)
  const out: string[] = []
  const re = /(?:^|[\n;])\s*(?:import|export)\s+(type\s+)?(?:[\s\S]*?\sfrom\s*)?['"]([^'"\n]+)['"]|\bimport\(\s*['"]([^'"\n]+)['"]\s*\)|\brequire\(\s*['"]([^'"\n]+)['"]\s*\)/g
  for (let m = re.exec(code); m; m = re.exec(code)) {
    if (m[1]) continue
    out.push(m[2] ?? m[3] ?? m[4])
  }
  return out
}

function resolve(from: string, spec: string, files: Set<string>): string | null {
  let base: string
  if (spec.startsWith('@/')) base = spec.slice(2)
  else if (spec.startsWith('.')) base = posix.normalize(posix.join(dirname(from), spec))
  else return null
  for (const c of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.tsx`]) if (files.has(c)) return c
  return null
}

function importersOf(sources: Sources): Map<string, Set<string>> {
  const files = new Set(Object.keys(sources))
  const by = new Map<string, Set<string>>()
  for (const [f, src] of Object.entries(sources)) {
    for (const spec of valueImports(src)) {
      const target = resolve(f, spec, files)
      if (target) (by.get(target) ?? by.set(target, new Set()).get(target)!).add(f)
    }
  }
  return by
}

const isServerActionsFile = (src: string) => /^\s*(?:\/\/[^\n]*\n\s*)*['"]use server['"]/.test(src)

/** Everything that can reach `target` through run-time imports. A 'use server' file is a boundary (its importers get a
 *  network stub, not its code), so it is listed but not expanded. */
function reachersOf(sources: Sources, target: string): string[] {
  const by = importersOf(sources)
  const seen = new Set<string>()
  const queue = [target]
  while (queue.length) {
    const cur = queue.shift()!
    for (const imp of by.get(cur) ?? []) {
      if (seen.has(imp)) continue
      seen.add(imp)
      if (!isServerActionsFile(sources[imp])) queue.push(imp)
    }
  }
  return [...seen].sort()
}

const filesMatching = (sources: Sources, re: RegExp) =>
  Object.entries(sources).filter(([, src]) => re.test(stripComments(src))).map(([f]) => f).sort()

/** The whole contract as a list of human-readable violations (empty = holds). */
function violations(sources: Sources): string[] {
  const out: string[] = []
  const eq = (label: string, got: string[], want: string[]) => {
    if (JSON.stringify([...got].sort()) !== JSON.stringify([...want].sort())) out.push(`${label}: expected ${JSON.stringify(want)} but found ${JSON.stringify(got)}`)
  }
  const direct = [...(importersOf(sources).get(CLAUDE) ?? [])].sort()
  eq('direct importers of claude.ts', direct, [
    'app/api/cron/ai-grammar-batch-collect/route.ts', 'lib/ai-grammar/filing.ts', 'lib/ai-grammar/review.ts',
  ])
  eq('everything that reaches claude.ts', reachersOf(sources, CLAUDE), [
    ACTIONS, REVIEW_ENTRY, REVIEW_ROUTE, 'app/api/ai-grammar/filing/route.ts', 'app/api/cron/ai-grammar-batch-collect/route.ts',
    'lib/ai-grammar/filing.ts', 'lib/ai-grammar/pending.ts', 'lib/ai-grammar/review.ts',
    // listUirAiPendingIds (pending.ts, 3d-2 whole-section filter) is a read-only classifier: these import it, so they reach claude.ts
    // statically through pending.ts -> review.ts, but none can spend (allowModelCall:true is pinned to the review entry below).
    ...PENDING_READERS,
    // McDo auto-send (plan Task 8): the system pre-send tidies approved UIRs through review.ts's runModelAs / runStructuredModelAs
    // (no user session, budget reserved first, key pool applies). Only these two modules, and only the sender's chain below them.
    ...MCDO_AUTOSEND,
  ])
  eq('files that name the paid review entry getGrammarReview', filesMatching(sources, /\bgetGrammarReview\b/), [REVIEW_ENTRY, REVIEW_ROUTE])
  eq('files that pass allowModelCall: true', filesMatching(sources, /allowModelCall\s*:\s*true/), [REVIEW_ENTRY])
  eq('everything that reaches review-entry.ts', reachersOf(sources, REVIEW_ENTRY), [REVIEW_ROUTE])
  // Route-only: no 'use server' module (every file whose directive prologue says so) may name getGrammarReview, import the
  // review entry or the model client directly, or reach the review entry through plain modules.
  const actionFiles = Object.keys(sources).filter((f) => isServerActionsFile(sources[f]))
  const entryReachers = new Set(reachersOf(sources, REVIEW_ENTRY))
  const files = new Set(Object.keys(sources))
  for (const f of actionFiles) {
    const named = /\bgetGrammarReview\b/.test(stripComments(sources[f]))
    const direct = valueImports(sources[f]).map((spec) => resolve(f, spec, files)).filter((t) => t === REVIEW_ENTRY || t === CLAUDE)
    if (named || direct.length || entryReachers.has(f)) out.push(`getGrammarReview must be route-only: 'use server' file ${f} ${named ? 'names it' : direct.length ? 'imports ' + direct.join(', ') : 'reaches the review entry'}`)
  }
  return out
}

describe('the paid model call is reachable only from the expected entry points', () => {
  const repo = loadRepo()

  it('sanity: the scan sees the files the contract is about', () => {
    for (const f of [CLAUDE, ACTIONS, REVIEW_ROUTE, 'lib/ai-grammar/review.ts', 'lib/ai-grammar/filing.ts']) expect(repo[f], f).toBeTruthy()
    expect(isServerActionsFile(repo[ACTIONS])).toBe(true)
    expect(isServerActionsFile(repo[REVIEW_ENTRY])).toBe(false)
    expect(repo[REVIEW_ENTRY]).toMatch(/import 'server-only'/)
    // the 'use server' census must not be empty, or the route-only scan below proves nothing
    expect(Object.values(repo).filter(isServerActionsFile).length).toBeGreaterThan(100)
  })

  it('the real repo holds the contract', () => {
    expect(violations(repo)).toEqual([])
  })

  // MUTATION: add a stray importer of lib/ai-grammar/claude.ts (here: a fake app/ page) -> red. This test feeds the SAME checker such a file and
  // requires it to fail, so the guard cannot silently go vacuous (e.g. a resolver that stops matching).
  it('a stray importer of claude.ts anywhere is reported (app page, relative, aliased, dynamic)', () => {
    const stray = (src: string, at = 'app/dashboard/stray/page.tsx') => violations({ ...repo, [at]: src })
    expect(stray(`import { callGrammarModel } from '@/lib/ai-grammar/claude'`).join('\n')).toMatch(/direct importers of claude\.ts: .*app\/dashboard\/stray\/page\.tsx/)
    expect(stray(`import { callModelRaw } from '../../../lib/ai-grammar/claude'`).join('\n')).toMatch(/direct importers of claude\.ts: .*app\/dashboard\/stray\/page\.tsx/)
    expect(stray(`const m = await import('@/lib/ai-grammar/claude')`).join('\n')).toMatch(/direct importers of claude\.ts: .*app\/dashboard\/stray\/page\.tsx/)
    expect(stray(`export { callModelRaw } from '@/lib/ai-grammar/claude'`).join('\n')).toMatch(/direct importers of claude\.ts: .*app\/dashboard\/stray\/page\.tsx/)
  }, 180_000)
  // MUTATION: re-export getGrammarReview from the actions file (or import the review entry / model client from ANY 'use server' file, or
  // from a plain helper such a file imports) -> red. The checker must flag each shape.
  it("a 'use server' module that exports, imports or transitively reaches the paid review entry is reported", () => {
    const rel = '@/lib/ai-grammar/review-entry'
    const actions = repo[ACTIONS]
    const mut = (src: string, at = ACTIONS) => violations({ ...repo, [at]: src }).join('\n')
    expect(mut(`${actions}\nexport { getGrammarReview } from '${rel}'`)).toContain(`route-only: 'use server' file ${ACTIONS} names it`)
    expect(mut(`${actions}\nexport async function getGrammarReview() { return null }`)).toMatch(/route-only: .*names it/)
    expect(mut(`'use server'\nimport { x } from '${rel}'\nexport async function a() { return x }`, 'app/dashboard/stray/actions.ts')).toMatch(/route-only: 'use server' file app\/dashboard\/stray\/actions\.ts imports/)
    expect(mut(`'use server'\nimport { y } from '@/lib/ai-grammar/claude'\nexport async function a() { return y }`, 'app/dashboard/stray/actions.ts')).toMatch(/route-only: .*imports lib\/ai-grammar\/claude\.ts/)
    // through a plain helper: action -> helper -> review entry
    const v = violations({
      ...repo,
      'lib/ai-grammar/stray-helper.ts': `import { getGrammarReview as g } from '${rel}'\nexport const h = g`,
      'app/dashboard/stray/actions.ts': `'use server'\nimport { h } from '@/lib/ai-grammar/stray-helper'\nexport async function a() { return h }`,
    }).join('\n')
    expect(v).toMatch(/route-only: 'use server' file app\/dashboard\/stray\/actions\.ts reaches the review entry/)
  }, 180_000)
  // MUTATION: a second route (or page) imports the review chain (review.ts / pending.ts / the actions file) -> red
  it('a second entry into the review chain is reported', () => {
    const v = violations({ ...repo, 'app/api/other/route.ts': `import { getGrammarReview } from '@/lib/ai-grammar/review-entry'\nexport const POST = () => getGrammarReview('uir', 'x')` })
    expect(v.join('\n')).toMatch(/getGrammarReview: .*app\/api\/other\/route\.ts/)
    expect(violations({ ...repo, 'app/x/page.tsx': `import { buildGrammarReview } from '@/lib/ai-grammar/review'` }).join('\n')).toMatch(/everything that reaches claude\.ts: .*app\/x\/page\.tsx/)
  }, 180_000)
  it('type-only imports and mentions in comments do not count', () => {
    expect(violations({ ...repo, 'app/x/page.tsx': `import type { RawCallResult } from '@/lib/ai-grammar/claude'\n// see lib/ai-grammar/claude and getGrammarReview` })).toEqual([])
  })
})
