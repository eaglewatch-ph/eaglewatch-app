// Behavioural truth tables for the PR workflows whose concurrency group must mirror the job `if`:
//   e2e.yml            — `run-e2e` opts a PR in; no draft event starts the suite; ready_for_review starts it (Phase 5).
//                        A push (synchronize) no longer starts it (2026-11-11: the merge queue re-tests the tree that lands).
//                        Two skipped events take the REAL group so they cancel a running suite: converted_to_draft, and a push
//                        to a labelled ready PR (the suite in flight is now stale).
//   pipeline-guards.yml — only labels the pipeline acts on start a run (claude-pipeline #131, re-vendored in Phase 5).
//   checks.yml, migration-replay.yml, embed-probe.yml, datetime-webkit.yml — every PR event shares the PR's group; converted_to_draft cancels a running run
//                        and every one of its jobs skips (the payload has draft: true).
// An event the job skips MUST land in its own no-op group (except converted_to_draft above): a shared group with
// cancel-in-progress would let a skipped event (another label, a draft push, a title edit) cancel a real run that is still
// going. String checks alone miss a precedence change or a swapped noop/real branch, so each expression is evaluated
// against event payloads.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseYaml } from '../pipeline/lib/yaml.mjs'

const ROOT = join(__dirname, '..', '..')
const load = (file: string) => parseYaml(readFileSync(join(ROOT, '.github', 'workflows', file), 'utf8')) as any

type Ev = {
  name: string; action?: string; draft?: boolean; label?: string; labels?: string[]; baseChanged?: boolean; number?: number
  // Job-level `if`s only: the result every `needs.<job>.result` reads as, and the value of every `vars.X`.
  needsResult?: string; varValue?: string; needsOutput?: string
  ref?: string // defaults to 'REF' (the concurrency groups); job-level `if`s on the main ref are tried with the real one
}

// The subset of GitHub's expression language these two workflows use, translated to JS. An unknown `github.` context makes
// the test throw instead of silently evaluating to undefined, so a new term in the workflow forces this table to grow.
function toJs(expr: string): string {
  const js = expr
    .replace(/github\.event\.pull_request\.labels\.\*\.name/g, 'ev.labels')
    .replace(/github\.event\.pull_request\.draft/g, 'ev.draft')
    .replace(/github\.event\.pull_request\.number/g, 'ev.number')
    .replace(/github\.event\.changes\.base/g, 'ev.baseChanged')
    .replace(/github\.event\.label\.name/g, 'ev.label')
    .replace(/github\.event\.action/g, 'ev.action')
    .replace(/github\.event_name/g, 'ev.name')
    // Job-level contexts. All `needs.<job>.result` read as one value (the caller evaluates 'failure' and 'success'), every
    // `vars.X` as one non-'off' value; both stay on `ev.` so the comparison-shape check below still applies to them.
    .replace(/needs\.[\w-]+\.result/g, 'ev.needsResult')
    // `needs.<job>.outputs.<x>` (datetime-webkit's decide gate): one non-'false' lower-case value, i.e. "the job is needed".
    .replace(/needs\.[\w-]+\.outputs\.\w+/g, 'ev.needsOutput')
    .replace(/vars\.\w+/g, 'ev.varValue')
    // Status functions, evaluated so the job is as likely as possible to RUN (a skip proven here is a skip in any state).
    .replace(/\b(always|success|failure)\(\)/g, 'true')
    .replace(/\bcancelled\(\)/g, 'false')
    .replace(/github\.run_id/g, "'RUN'")
    .replace(/github\.ref/g, 'ev.ref')
    .replace(/fromJSON\('([^']*)'\)/g, '$1')
    .replace(/format\('([^']*)\{0\}', ('[A-Z]+'|ev\.ref)\)/g, "('$1' + $2)")
    .replace(/contains\(/g, 'has(')
    .replace(/([!=])=/g, '$1==')
  if (/github\./.test(js)) throw new Error(`untranslated context in: ${js}`)
  // GitHub's == / != coerce types (false == '' is true there) and compare strings case-insensitively; JS's === does
  // neither. They agree only for "context value vs a lower-case string literal" with lower-case fixtures, so any other
  // comparison shape is refused rather than evaluated with the wrong semantics.
  const comparisons = js.match(/[!=]==/g) ?? []
  const supported = js.match(/ev\.\w+ [!=]== '[a-z0-9_[\]/-]+'/g) ?? []
  if (comparisons.length !== supported.length) throw new Error(`unsupported comparison shape (GitHub coerces, JS does not) in: ${js}`)
  return js
}
// contains() on an array: GitHub compares items case-insensitively.
const has = (list: unknown, x: unknown) =>
  Array.isArray(list) && typeof x === 'string' && list.some((i) => typeof i === 'string' && i.toLowerCase() === x.toLowerCase())
// Test-only: the evaluated text is the repo's own workflow file after toJs, never outside input.
const evalExpr = (expr: string, ev: Ev): unknown => new Function('ev', 'has', `return (${toJs(expr)})`)({ varValue: 'on', needsResult: 'success', needsOutput: 'true', ref: 'REF', ...ev }, has)
// A value with `${{ }}` segments (a concurrency group): literal text plus each segment's value.
const evalTemplate = (tpl: string, ev: Ev): string =>
  tpl.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, e: string) => { const v = evalExpr(e, ev); return v === false || v == null ? '' : String(v) })
// A job `if` may be written bare or wrapped in `${{ }}`.
const evalIf = (cond: string, ev: Ev) => Boolean(evalExpr(cond.replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, '$1'), ev))
// A job whose `needs` may have ended in either state: it only counts as skipped if it skips for BOTH results.
const jobRuns = (cond: string, ev: Ev) => ['failure', 'success'].some((needsResult) => evalIf(cond, { ...ev, needsResult, ref: 'refs/heads/main' }))

const pr = (over: Partial<Ev>): Ev => ({ name: 'pull_request', draft: false, labels: [], number: 7, ...over })

describe('e2e.yml', () => {
  const doc = load('e2e.yml')
  const decide = String(doc.jobs.decide.if)
  const group = String(doc.concurrency.group)
  const REAL = 'e2e-REF'

  it('subscribes to labeled, synchronize (cancel-only), ready_for_review and converted_to_draft, and cancels a superseded run', () => {
    expect(doc.on.pull_request.types).toEqual(['labeled', 'synchronize', 'ready_for_review', 'converted_to_draft'])
    expect(doc.concurrency['cancel-in-progress']).toBe(true)
  })

  const NOOP = 'e2e-noop-RUN'
  // [name, event, decide runs, expected group]. A skipped event gets the NOOP group (cancels nothing) — except
  // converted_to_draft and a push to a labelled ready PR, which skip but take the REAL group so cancel-in-progress
  // stops a suite already running (on a draft, or on a head the push just made stale).
  const cases: [string, Ev, boolean, string][] = [
    ['nightly schedule', { name: 'schedule' }, true, REAL],
    ['manual dispatch', { name: 'workflow_dispatch' }, true, REAL],
    ['run-e2e added to a ready PR', pr({ action: 'labeled', label: 'run-e2e', labels: ['run-e2e'] }), true, REAL],
    ['run-e2e added to a draft', pr({ action: 'labeled', label: 'run-e2e', labels: ['run-e2e'], draft: true }), false, NOOP],
    ['another label on a labelled ready PR', pr({ action: 'labeled', label: 'needs-human', labels: ['run-e2e', 'needs-human'] }), false, NOOP],
    ['push to a labelled ready PR (no re-run; cancels a stale in-flight suite)', pr({ action: 'synchronize', labels: ['run-e2e'] }), false, REAL],
    ['push to an unlabelled ready PR', pr({ action: 'synchronize' }), false, NOOP],
    ['push to a labelled draft', pr({ action: 'synchronize', labels: ['run-e2e'], draft: true }), false, NOOP],
    ['labelled draft marked ready', pr({ action: 'ready_for_review', labels: ['run-e2e'] }), true, REAL],
    ['unlabelled draft marked ready', pr({ action: 'ready_for_review' }), false, NOOP],
    ['labelled PR converted to draft', pr({ action: 'converted_to_draft', draft: true, labels: ['run-e2e'] }), false, REAL],
    ['unlabelled PR converted to draft (run-e2e removed mid-run)', pr({ action: 'converted_to_draft', draft: true }), false, REAL],
  ]
  it.each(cases)('%s: decide and the concurrency group', (_, ev, runs, expectedGroup) => {
    expect(evalIf(decide, ev)).toBe(runs)
    expect(evalTemplate(group, ev)).toBe(expectedGroup)
  })
})

describe('pipeline-guards.yml', () => {
  const doc = load('pipeline-guards.yml')
  const job = String(doc.jobs.guards.if)
  const group = String(doc.concurrency.group)
  const ACTED = ['human-approved', 'test-change-approved', 'pipeline-recheck', 'awaiting-review', 'needs-human', 'pipeline-blocked', 'pipeline-pause', 'pipeline-rollback']

  it('keeps the local branches: [main] edit and cancels a superseded evaluation', () => {
    expect(doc.on.pull_request_target.branches).toEqual(['main'])
    expect(doc.on.pull_request_target.types).toEqual(['opened', 'synchronize', 'reopened', 'ready_for_review', 'labeled', 'unlabeled', 'edited'])
    expect(doc.concurrency['cancel-in-progress']).toBe(true)
  })

  const ev = (over: Partial<Ev>): Ev => ({ name: 'pull_request_target', number: 7, ...over })
  const cases: [string, Ev, boolean][] = [
    ...ACTED.flatMap((label): [string, Ev, boolean][] => [
      [`${label} added`, ev({ action: 'labeled', label }), true],
      [`${label} removed`, ev({ action: 'unlabeled', label }), true],
    ]),
    ['an unrelated label added', ev({ action: 'labeled', label: 'agent-build' }), false],
    ['an unrelated label removed', ev({ action: 'unlabeled', label: 'run-e2e' }), false],
    ['base branch changed', ev({ action: 'edited', baseChanged: true }), true],
    ['title/body edited', ev({ action: 'edited' }), false],
    ...(['opened', 'synchronize', 'reopened', 'ready_for_review'] as const).map((action): [string, Ev, boolean] => [action, ev({ action }), true]),
  ]
  it.each(cases)('%s: the job and the concurrency group agree (-noop only when skipped)', (_, e, runs) => {
    expect(evalIf(job, e)).toBe(runs)
    expect(evalTemplate(group, e)).toBe(runs ? 'pipeline-guards-7' : 'pipeline-guards-7-noop')
  })

  it('two PRs never share a group (a hard-coded prefix would let them cancel each other)', () => {
    const a = evalTemplate(group, ev({ action: 'synchronize', number: 7 }))
    const b = evalTemplate(group, ev({ action: 'synchronize', number: 8 }))
    expect([a, b]).toEqual(['pipeline-guards-7', 'pipeline-guards-8'])
  })
})

// checks.yml, migration-replay.yml, embed-probe.yml, datetime-webkit.yml, tap-target-smoke-auto.yml: every PR event is in the PR's own
// group; converted_to_draft must cancel a running run (so it has to be subscribed to) while every job skips it. `peer` is the event that
// starts a real run of the workflow: a push to a ready PR, except tap-target-smoke-auto.yml, which has no `synchronize` by design (#1681).
const PUSH_TYPES = ['opened', 'synchronize', 'reopened', 'ready_for_review', 'converted_to_draft']
describe.each([
  { file: 'checks.yml', prefix: 'checks', runningJobs: ['unit', 'checks'], types: PUSH_TYPES, peer: 'synchronize' },
  { file: 'migration-replay.yml', prefix: 'migration-replay', runningJobs: ['replay'], types: PUSH_TYPES, peer: 'synchronize' },
  { file: 'embed-probe.yml', prefix: 'embed-probe', runningJobs: ['probe'], types: PUSH_TYPES, peer: 'synchronize' },
  { file: 'datetime-webkit.yml', prefix: 'datetime-webkit', runningJobs: ['decide', 'parity-macos', 'parity'], types: PUSH_TYPES, peer: 'synchronize' },
  {
    file: 'tap-target-smoke-auto.yml', prefix: 'tap-target-smoke-auto', runningJobs: ['measure'],
    types: ['opened', 'reopened', 'ready_for_review', 'converted_to_draft'], peer: 'ready_for_review',
  },
])('$file converted_to_draft', ({ file, prefix, runningJobs, types, peer }) => {
  const doc = load(file)
  const group = String(doc.concurrency.group)
  const cancel = doc.concurrency['cancel-in-progress']
  const toDraft = pr({ action: 'converted_to_draft', draft: true })
  const push = pr({ action: peer })

  it(`subscribes to ${types.join(', ')}`, () => {
    expect(doc.on.pull_request.types).toEqual(types)
  })

  it(`lands in the same group as a ${peer} of the PR, and cancel-in-progress is true for a pull_request`, () => {
    expect(evalTemplate(group, toDraft)).toBe(`${prefix}-7`)
    expect(evalTemplate(group, push)).toBe(`${prefix}-7`)
    expect(cancel === true || evalTemplate(String(cancel), toDraft) === 'true').toBe(true)
  })

  // No job may lack an `if` (a job without one would run for the draft event). A job that only `needs` a skipped job
  // is covered by the same rule: every job here carries its own `if`, and `needs.*.result` is tried as both outcomes.
  it('skips EVERY job for the event (each job has its own if)', () => {
    const jobs = Object.entries(doc.jobs) as [string, any][]
    expect(jobs.length).toBeGreaterThan(0)
    for (const [name, job] of jobs) {
      expect(job.if, `job ${name} has no if`).toBeDefined()
      expect(jobRuns(String(job.if), toDraft), `job ${name} would run for converted_to_draft`).toBe(false)
    }
  })

  it(`still runs its main job(s) for a ${peer} of a ready PR (the evaluator is not vacuously false)`, () => {
    for (const name of runningJobs) expect(jobRuns(String(doc.jobs[name].if), push), name).toBe(true)
  })
})

describe('the evaluator itself', () => {
  it('refuses comparison shapes whose GitHub semantics (type coercion) JS would get wrong', () => {
    expect(() => evalIf("github.event.pull_request.draft == ''", pr({}))).toThrow(/unsupported comparison/)
    expect(() => evalIf('github.event.pull_request.number == 7', pr({}))).toThrow(/unsupported comparison/)
    expect(() => evalIf("github.event.pull_request.title == 'x'", pr({}))).toThrow(/untranslated context/)
  })
  it('contains() matches labels case-insensitively, as GitHub does', () => {
    expect(evalIf("contains(github.event.pull_request.labels.*.name, 'run-e2e')", pr({ labels: ['Run-E2E'] }))).toBe(true)
  })
})
