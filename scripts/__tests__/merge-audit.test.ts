import { describe, it, expect } from 'vitest'
import { runMergeAudit } from '../lib/merge-audit.mjs'
import { withMergedPrBinding } from '../lib/checks-read.mjs'
import { REVIEW_CHECK, expectedFor } from '../lib/expected-checks.mjs'
import { checkQueueVerdict, queueVerdictArtifactName, zipEntryText } from '../pipeline/lib/guard-provenance.mjs'

type Res = { ok: boolean; out: string; err?: string }
const ok = (out = ''): Res => ({ ok: true, out })
const fail = (err: string): Res => ({ ok: false, out: '', err })

const HEAD = 'a'.repeat(40)
const BASE = 'c'.repeat(40)
// A pipeline.yml the guard run's own parser accepts (parseYaml + validateConfig), carrying main's ci.review_check.
const policyYml = (reviewCheck: boolean) => `version: 1\nproject: test\nverify:\n  full: x\n  quick: y\nci:\n  guard_checks: true\n  review_check: ${reviewCheck}\n`
const PARENT = 'd'.repeat(40) // main just before the merge: the first parent of the merge commit
const BRANCH = 'agent/some-change'
const PR = { number: 77, title: 'Some change', mergedAt: '2026-10-09T09:00:00Z', mergeCommit: { oid: 'b'.repeat(40) }, headRefOid: HEAD,
  headRefName: BRANCH, baseRefName: 'main', baseRefOid: BASE, isCrossRepository: false }
const PR_VIEW = JSON.stringify(PR)

// The genuine pipeline-guards run (id 1) AFTER the merge: GitHub has emptied pull_requests
// (measured on #1413 / #1419 once their branches were deleted).
// head_sha = the PR head: what GitHub records for a pull_request_target run (the vendored check reads it since #1421).
const RUN = { path: '.github/workflows/pipeline-guards.yml', event: 'pull_request_target', head_sha: HEAD, run_attempt: 1,
  created_at: '2026-10-09T08:00:00Z', updated_at: '2026-10-09T08:05:00Z', pull_requests: [] as unknown[] }
const RUN_HEAD = { head_branch: BRANCH, head_sha: HEAD, head_repo: 'o/r' }
const files = ['README.md']
const greenRuns = () => expectedFor(files).filter((c: { reportedBy?: string }) => c.reportedBy !== 'status')
  .map((c: { name: string }, id: number) => JSON.stringify({ id, name: c.name, head_sha: HEAD, status: 'completed', conclusion: 'success',
    started_at: '2026-10-09T08:00:00Z', completed_at: '2026-10-09T08:05:00Z', details_url: 'https://github.com/o/r/actions/runs/2/job/2' }))
  .join('\n')
const pipelineStatuses = () => expectedFor(files).filter((c: { reportedBy?: string }) => c.reportedBy === 'status')
  .map((c: { name: string }) => c.name)
  .map((context: string, id: number) => JSON.stringify({ id: 100 + id, context, state: 'success', created_at: '2026-10-09T08:03:00Z',
    target_url: 'https://github.com/o/r/actions/runs/1', creator: { login: 'github-actions[bot]' } }))
  .join('\n')

/** A fake `gh` answering the audit's reads; override any one of them with a failure. */
type Over = { reviewState?: string; parent?: Res; policyYml?: Res; view?: Res; files?: Res; checkRuns?: Res; statuses?: Res; prList?: Res; events?: Res; siblingEvents?: Res; run?: object; runHead?: object; runHeadRead?: Res }
function fakeGh(over: Over = {}) {
  const calls: string[][] = []
  const gh = (args: string[]): Res => {
    calls.push(args)
    const a = args.join(' ')
    if (args[0] === 'pr' && args[1] === 'view') return over.view ?? ok(PR_VIEW)
    if (args[0] === 'pr' && args[1] === 'list') return over.prList ?? ok(JSON.stringify([{ number: 77, baseRefName: 'main' }]))
    if (a.includes('/issues/77/events')) return over.events ?? ok('labeled\nclosed\nmerged\nhead_ref_deleted\n')
    if (/\/issues\/\d+\/events/.test(a)) return over.siblingEvents ?? ok('closed\n')
    // The review-check policy in force when it merged: the merge commit's first parent, then that commit's pipeline.yml.
    if (a.startsWith(`api repos/{owner}/{repo}/commits/${PR.mergeCommit.oid} `)) return over.parent ?? ok(`${PARENT}\n`)
    if (a.startsWith(`api repos/{owner}/{repo}/contents/.claude/pipeline.yml?ref=${PARENT} `)) return over.policyYml ?? ok(policyYml(REVIEW_CHECK))
    if (a.startsWith('api repos/{owner}/{repo} ')) return ok('o/r')
    if (a.startsWith('api repos/o/r --jq')) return ok('main')
    if (a.startsWith('api repos/o/r/actions/runs/1/artifacts')) return ok(`pipeline-verdict_v2_${HEAD}_success_success_${over.reviewState ?? (REVIEW_CHECK ? 'success' : 'off')}`)
    if (a.startsWith('api repos/o/r/actions/runs/1 ')) return (a.includes('head_repository') ? (over.runHeadRead ?? ok(JSON.stringify(over.runHead ?? RUN_HEAD))) : ok(JSON.stringify(over.run ?? RUN)))
    if (a.startsWith('api repos/o/r/compare/')) return ok('ahead')
    if (a.includes('/pulls/77/files')) return over.files ?? ok('"README.md"\n')
    if (a.includes('/check-runs')) return over.checkRuns ?? ok('')
    if (a.includes('/statuses')) return over.statuses ?? ok('')
    return fail(`unexpected gh ${a}`)
  }
  return { gh, calls }
}

function run(over: Over = {}) {
  const { gh, calls } = fakeGh(over)
  const lines: string[] = []
  const io = { log: (...x: unknown[]) => lines.push(x.join(' ')), warn: (...x: unknown[]) => lines.push(x.join(' ')), error: (...x: unknown[]) => lines.push(x.join(' ')) }
  const res = runMergeAudit({ prNumber: '77', gh, sleepSync: () => {}, io })
  return { ...res, text: lines.join('\n'), calls }
}

describe('runMergeAudit — a read that cannot answer is "unaudited", never a silent clean', () => {
  it('an unreadable PR is unaudited and carries gh\'s own error', () => {
    const r = run({ view: fail('GraphQL: Resource not accessible by integration (repository.pullRequest)') })
    expect(r.outcome).toBe('unaudited')
    expect(r.outputs.unaudited).toBe('true')
    expect(r.outputs.bypassed).toBe('false')
    expect(r.outputs.detail).toContain('#77')
    expect(r.outputs.detail).toContain('Resource not accessible by integration')
    expect(r.text).toContain('Resource not accessible by integration')
  })

  it('a failed view that still printed nothing usable is unaudited, not parsed', () => {
    const r = run({ view: { ok: false, out: '', err: '' } })
    expect(r.outcome).toBe('unaudited')
    expect(r.outputs.detail).toContain('gh exited non-zero with no message')
  })

  it('unparseable view output is unaudited', () => {
    const r = run({ view: ok('not json') })
    expect(r.outcome).toBe('unaudited')
  })

  it('an unreadable file list is unaudited and carries gh\'s error', () => {
    const r = run({ files: fail('HTTP 403: Resource not accessible by integration') })
    expect(r.outcome).toBe('unaudited')
    expect(r.outputs.detail).toContain('HTTP 403')
  })

  it('an unreadable check list is retried once, then unaudited (never a bypass)', () => {
    const r = run({ checkRuns: fail('HTTP 502: Bad Gateway') })
    expect(r.outcome).toBe('unaudited')
    expect(r.outputs.bypassed).toBe('false')
    expect(r.outputs.detail).toContain('HTTP 502')
    expect(r.calls.filter((c) => c.join(' ').includes('/check-runs'))).toHaveLength(2)
  })
})

describe('runMergeAudit — a readable PR is judged', () => {
  it('an open PR (a hand-dispatched run) is not judged at all', () => {
    const r = run({ view: ok(JSON.stringify({ ...JSON.parse(PR_VIEW), mergedAt: null })) })
    expect(r.outcome).toBe('not-merged')
    expect(r.outputs).toEqual({ bypassed: 'false', unaudited: 'false', summary: '', detail: '' })
    expect(r.calls).toHaveLength(1)
  })

  it('no guard reported on the head ⇒ bypassed, and NOT unaudited', () => {
    const r = run()
    expect(r.outcome).toBe('bypassed')
    expect(r.outputs.bypassed).toBe('true')
    expect(r.outputs.unaudited).toBe('false')
    expect(r.outputs.summary).toBe('PR #77 merged without green guards')
    expect(r.outputs.detail).toContain('Static guards')
  })
})

describe('runMergeAudit — guard statuses of a merged PR whose run no longer lists it', () => {
  const green = { checkRuns: ok(greenRuns()), statuses: ok(pipelineStatuses()) }

  it('re-binds the genuine run and reports a CLEAN merge (it used to accuse every merge)', () => {
    const r = run(green)
    expect(r.outcome).toBe('clean')
    expect(r.outputs.bypassed).toBe('false')
    expect(r.calls.some((c) => c.join(' ') === `pr list --head ${BRANCH} --state all --limit 1000 --json number,baseRefName`)).toBe(true)
  })

  it('refuses when another PR from the same branch targets a side branch (the downgrade spoof)', () => {
    const r = run({ ...green, prList: ok(JSON.stringify([{ number: 77, baseRefName: 'main' }, { number: 90, baseRefName: 'x' }])) })
    expect(r.outcome).toBe('bypassed')
    expect(r.text).toContain('targets a base other than main')
  })

  it('refuses when the merged PR was ever retargeted (ran against a side branch, then pointed at main)', () => {
    const r = run({ ...green, events: ok('labeled\nbase_ref_changed\nmerged\n') })
    expect(r.outcome).toBe('bypassed')
    expect(r.text).toContain('PR #77 was retargeted')
  })

  it('an unreadable event history is unaudited, not a bypass', () => {
    const r = run({ ...green, events: fail('HTTP 502: Bad Gateway') })
    expect(r.outcome).toBe('unaudited')
    expect(r.outputs.detail).toContain('Could not read the event history of PR #77')
  })

  it('refuses a run from another branch, another repository, or another head', () => {
    for (const [runHead, said] of [
      [{ ...RUN_HEAD, head_branch: 'other' }, 'its head branch is other'],
      [{ ...RUN_HEAD, head_repo: 'fork/r' }, 'its head repository is fork/r'],
      [{ ...RUN_HEAD, head_sha: 'd'.repeat(40) }, 'its head is ddddddd'],
    ] as const) {
      const r = run({ ...green, runHead })
      expect(r.outcome).toBe('bypassed')
      expect(r.text).toContain(said)
    }
  })

  it('never re-binds a fork PR', () => {
    const r = run({ ...green, view: ok(JSON.stringify({ ...PR, isCrossRepository: true })) })
    expect(r.outcome).toBe('bypassed')
    expect(r.calls.some((c) => c[0] === 'pr' && c[1] === 'list')).toBe(false)
  })

  // A sibling PR from the same branch could have run the edited guard against a side branch and
  // then been pointed at main and closed: its CURRENT base is main, so only its history shows it (Codex recheck P1).
  it('refuses when ANOTHER PR from the same branch was ever retargeted', () => {
    const prList = ok(JSON.stringify([{ number: 77, baseRefName: 'main' }, { number: 90, baseRefName: 'main' }]))
    const r = run({ ...green, prList, siblingEvents: ok('base_ref_changed\nclosed\n') })
    expect(r.outcome).toBe('bypassed')
    expect(r.text).toContain('PR #90 was retargeted')
  })

  it('a sibling PR into main that was never retargeted still re-binds (its history was read)', () => {
    const prList = ok(JSON.stringify([{ number: 77, baseRefName: 'main' }, { number: 90, baseRefName: 'main' }]))
    const r = run({ ...green, prList })
    expect(r.outcome).toBe('clean')
    expect(r.calls.some((c) => c.join(' ').includes('/issues/90/events'))).toBe(true)
  })

  it('an unreadable sibling history is unaudited, not a bypass', () => {
    const prList = ok(JSON.stringify([{ number: 77, baseRefName: 'main' }, { number: 90, baseRefName: 'main' }]))
    const r = run({ ...green, prList, siblingEvents: fail('HTTP 502: Bad Gateway') })
    expect(r.outcome).toBe('unaudited')
    expect(r.outputs.detail).toContain('Could not read the event history of PR #90')
  })

  it('a PR list that hit the 1000 limit is unaudited: a PR into another base could be past it', () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({ number: i === 0 ? 77 : 1000 + i, baseRefName: 'main' }))
    const r = run({ ...green, prList: ok(JSON.stringify(many)) })
    expect(r.outcome).toBe('unaudited')
    expect(r.outputs.detail).toContain('1000')
  })

  it('a failed read of the run to re-bind is unaudited, not a bypass', () => {
    const r = run({ ...green, runHeadRead: fail('HTTP 502: Bad Gateway') })
    expect(r.outcome).toBe('unaudited')
    expect(r.outputs.detail).toContain('HTTP 502')
  })

  it('an unreadable PR list is unaudited, not a bypass', () => {
    const r = run({ ...green, prList: fail('HTTP 502: Bad Gateway') })
    expect(r.outcome).toBe('unaudited')
    expect(r.outputs.detail).toContain('Could not list the PRs from branch')
  })
})

describe('withMergedPrBinding', () => {
  const mergedPr = { number: 77, headSha: HEAD, headRef: BRANCH, baseRef: 'main', baseSha: BASE, branchIntoOtherBase: false, retargeted: null, notes: [] as string[] }
  const reader = (run: object) => (path: string, jq: string) => JSON.stringify(jq.includes('head_repository') ? RUN_HEAD : run)

  it('is the plain reader when there is no merged PR (the merge gate)', () => {
    const read = reader(RUN)
    expect(withMergedPrBinding(read, null)).toBe(read)
  })

  it('never overrides a pull_requests list GitHub filled in', () => {
    const listed = { ...RUN, pull_requests: [{ number: 90, head: { sha: HEAD }, base: { ref: 'x', sha: BASE } }] }
    const out = JSON.parse(withMergedPrBinding(reader(listed), { ...mergedPr, notes: [] })('repos/o/r/actions/runs/1', 'RUN_JQ'))
    expect(out.pull_requests).toEqual(listed.pull_requests)
  })

  it('only touches the run read, not its artifacts', () => {
    const read = (path: string) => (path.endsWith('/artifacts?per_page=100') ? 'name' : '{}')
    expect(withMergedPrBinding(read, { ...mergedPr, notes: [] })('repos/o/r/actions/runs/1/artifacts?per_page=100', 'x')).toBe('name')
  })

  it('puts back exactly the PR entry GitHub dropped', () => {
    const out = JSON.parse(withMergedPrBinding(reader(RUN), { ...mergedPr, notes: [] })('repos/o/r/actions/runs/1', 'RUN_JQ'))
    expect(out.pull_requests).toEqual([{ number: 77, head: { sha: HEAD }, base: { ref: 'main', sha: BASE } }])
    expect(out.path).toBe(RUN.path)
  })
})

describe('runMergeAudit — a check still pending at the merge is a bypass, except the audit\'s own run', () => {
  // PR.mergedAt is 09:00:00Z. The audit runs on `pull_request: closed`, so its own job is a check run
  // on the PR head that is in progress while it reads — issue #1434 accused every merge of it.
  const AFTER = '2026-10-09T09:00:30Z'
  const BEFORE = '2026-10-09T08:59:00Z'
  const OWN_RUN = '555'
  const pendingRun = (name: string, over: object = {}) =>
    JSON.stringify({ id: 900 + name.length, name, head_sha: HEAD, status: 'in_progress', conclusion: null, started_at: AFTER,
      completed_at: null, details_url: `https://github.com/o/r/actions/runs/${OWN_RUN}/job/9`, ...over })
  const withPending = (extra: string) => ({ checkRuns: ok(`${greenRuns()}\n${extra}`), statuses: ok(pipelineStatuses()) })
  const runWith = (over: Over, env: Record<string, string> = { GITHUB_RUN_ID: OWN_RUN }) => {
    const { gh } = fakeGh(over)
    const lines: string[] = []
    const io = { log: (...x: unknown[]) => lines.push(x.join(' ')), warn: (...x: unknown[]) => lines.push(x.join(' ')), error: (...x: unknown[]) => lines.push(x.join(' ')) }
    const res = runMergeAudit({ prNumber: '77', gh, sleepSync: () => {}, io, env })
    return { ...res, text: lines.join('\n') }
  }

  it('#1434: the audit\'s own in-progress run is not a bypass', () => {
    const r = runWith(withPending(pendingRun('Audit merged PR')))
    expect(r.outcome).toBe('clean')
    expect(r.text).toContain('ignored "Audit merged PR"')
  })

  it('the own run is ignored by GITHUB_RUN_ID even when queued (no started_at yet) or started before the merge', () => {
    for (const startedAt of [null, BEFORE]) {
      const r = runWith(withPending(pendingRun('Audit merged PR', { status: 'queued', started_at: startedAt })))
      expect(r.outcome).toBe('clean')
      expect(r.text).toContain('ignored "Audit merged PR": this audit\'s own run')
    }
  })

  it('without GITHUB_RUN_ID the own-run exemption does not apply (a queued run is still a bypass)', () => {
    const r = runWith(withPending(pendingRun('Audit merged PR', { status: 'queued', started_at: null })), {})
    expect(r.outcome).toBe('bypassed')
    expect(r.outputs.detail).toContain('check "Audit merged PR" was still running when this PR was merged.')
  })

  it('another check pending that STARTED BEFORE the merge is still a bypass', () => {
    const r = runWith(withPending(pendingRun('Typecheck + Vitest', { started_at: BEFORE, details_url: 'https://github.com/o/r/actions/runs/7/job/1' })))
    expect(r.outcome).toBe('bypassed')
    expect(r.outputs.detail).toContain('check "Typecheck + Vitest" was still running when this PR was merged.')
  })

  it('a non-own run started after the merge still counts (R1-B2: queued before, started after)', () => {
    const r = runWith(withPending(pendingRun('Vercel Preview', { details_url: 'https://github.com/o/r/actions/runs/8/job/1' })))
    expect(r.outcome).toBe('bypassed')
    expect(r.outputs.detail).toContain('check "Vercel Preview" was still running when this PR was merged.')
  })

  it('a pending check that is not the own run is a bypass whatever its started_at (null, unparseable)', () => {
    for (const startedAt of [null, 'not a date']) {
      const r = runWith(withPending(pendingRun('Typecheck + Vitest', { status: 'queued', started_at: startedAt, details_url: 'https://github.com/o/r/actions/runs/7/job/1' })))
      expect(r.outcome).toBe('bypassed')
      expect(r.outputs.detail).toContain('check "Typecheck + Vitest" was still running')
    }
  })

  it('a pending status posted after the merge still counts (R1-B1: may hide an earlier failure)', () => {
    const status = (createdAt: string) => JSON.stringify({ id: 300, context: 'Vercel', state: 'pending', created_at: createdAt, target_url: 'https://vercel.com/x', creator: { login: 'vercel[bot]' } })
    for (const at of [AFTER, BEFORE]) {
      const r = runWith({ checkRuns: ok(greenRuns()), statuses: ok(`${pipelineStatuses()}\n${status(at)}`) })
      expect(r.outcome).toBe('bypassed')
    }
  })

  it('the own-run id must match the whole run segment (run 55 is not run 555)', () => {
    const r = runWith(withPending(pendingRun('Audit merged PR', { status: 'queued', started_at: null })), { GITHUB_RUN_ID: '55' })
    expect(r.outcome).toBe('bypassed')
  })
})

// The review obligation follows the policy main had JUST BEFORE the merge (the merge commit's first parent), not the
// local REVIEW_CHECK: pipeline-guards.yml runs from the base branch and reads its ci.review_check.
describe('runMergeAudit — the Cross-model review is owed per the policy in force at merge', () => {
  const withoutReview = (statuses: string) => statuses.split('\n').filter((l) => !l.includes('Cross-model review')).join('\n')
  const REVIEW_STATUS = 'Cross-model review'
  const ymlOn = ok(policyYml(true))
  const ymlOff = ok(policyYml(false))
  // An ON switch written after an unindented comment inside ci (Codex R2: a hand-rolled reader read it as off).
  const ymlOnAfterComment = ok(policyYml(true).replace('  guard_checks: true\n', '  guard_checks: true\n# Review remains enabled\n'))
  const greenWith = (statuses: string) => ({ checkRuns: ok(greenRuns()), statuses: ok(statuses) })
  // Every status the local policy would owe, so the review one is present only when REVIEW_CHECK is on.
  const allStatuses = () => pipelineStatuses()

  it('a PR merged while the parent policy was OFF and has no Cross-model review is CLEAN, not a bypass', () => {
    const r = run({ ...greenWith(withoutReview(allStatuses())), policyYml: ymlOff, reviewState: 'off' })
    expect(r.outcome).toBe('clean')
    expect(r.outputs.bypassed).toBe('false')
    expect(r.text).toContain(`review check in force at merge: off (${PARENT.slice(0, 8)})`)
    expect(r.text).not.toContain(REVIEW_STATUS)
  })

  it('the parent policy ON and no Cross-model review status is a bypass naming it', () => {
    const r = run({ ...greenWith(withoutReview(allStatuses())), policyYml: ymlOn, reviewState: 'off' })
    expect(r.outcome).toBe('bypassed')
    expect(r.outputs.detail).toContain(REVIEW_STATUS)
    expect(r.text).toContain(`review check in force at merge: on (${PARENT.slice(0, 8)})`)
  })

  it('the parent policy ON with the status green is clean', () => {
    const statuses = allStatuses().includes(REVIEW_STATUS)
      ? allStatuses()
      : [allStatuses(), JSON.stringify({ id: 199, context: REVIEW_STATUS, state: 'success', created_at: '2026-10-09T08:03:00Z',
          target_url: 'https://github.com/o/r/actions/runs/1', creator: { login: 'github-actions[bot]' } })].filter(Boolean).join('\n')
    const r = run({ ...greenWith(statuses), policyYml: ymlOn, reviewState: 'success' })
    expect(r.outcome).toBe('clean')
  })

  it('an ON switch after an unindented comment inside ci is read as ON (Codex R2): no status is a bypass', () => {
    const r = run({ ...greenWith(withoutReview(allStatuses())), policyYml: ymlOnAfterComment, reviewState: 'off' })
    expect(r.outcome).toBe('bypassed')
    expect(r.outputs.detail).toContain(REVIEW_STATUS)
    expect(r.text).toContain(`review check in force at merge: on (${PARENT.slice(0, 8)})`)
  })

  it('a policy read that fails is unaudited (never a bypass), and says why', () => {
    const r = run({ ...greenWith(withoutReview(allStatuses())), policyYml: fail('HTTP 404: Not Found') })
    expect(r.outcome).toBe('unaudited')
    expect(r.outputs.bypassed).toBe('false')
    expect(r.outputs.detail).toContain('Cross-model review')
    expect(r.outputs.detail).toContain('HTTP 404')
  })

  it('a pipeline.yml with no readable ci.review_check is unaudited', () => {
    const r = run({ ...greenWith(allStatuses()), policyYml: ok('hello: world\n') })
    expect(r.outcome).toBe('unaudited')
  })

  it('an unreadable merge-commit parent is unaudited', () => {
    expect(run({ ...greenWith(allStatuses()), parent: fail('HTTP 502: Bad Gateway') }).outcome).toBe('unaudited')
    expect(run({ ...greenWith(allStatuses()), parent: ok('\n') }).outcome).toBe('unaudited')
  })

  it('reads the policy at the FIRST PARENT of the merge commit, not at the PR head or base', () => {
    const r = run({ ...greenWith(withoutReview(allStatuses())), policyYml: ymlOff, reviewState: 'off' })
    expect(r.calls.some((c) => c.join(' ').includes(`/contents/.claude/pipeline.yml?ref=${PARENT}`))).toBe(true)
    expect(r.calls.some((c) => c.join(' ').includes(`pipeline.yml?ref=${HEAD}`))).toBe(false)
    expect(r.calls.some((c) => c.join(' ').includes(`pipeline.yml?ref=${BASE}`))).toBe(false)
  })
})

// ── Queue merges: each PR is judged on its OWN queue commit (Task 12) ─────────────────────────────────────────────────
type Row = Record<string, unknown>
type QPr = { number: number; q: string; head: string; parent: string }
type World = {
  prs: QPr[]
  events: Record<number, Res | Row[]> // merge-queue timeline nodes per PR
  checkRuns: Record<string, Row[]> // by queue commit
  statuses: Record<string, Row[]>
  runs: Record<string, Row> // workflow runs by id
  files: Record<string, string | null | Res> // `${file}@${ref}` -> blob sha | null (404) | a failing Res
  policy?: boolean
  repoName?: Res
}

const QMERGED = '2026-10-09T09:00:00Z'
const Q = PR.mergeCommit.oid
const BLOB = '9'.repeat(40)
const QUEUE_REGISTRY = [
  { name: 'Typecheck + Vitest', workflow: '.github/workflows/checks.yml' },
  { name: 'Static guards', workflow: '.github/workflows/static-guards.yml' },
  { name: 'Queue gate', workflow: '.github/workflows/queue-gate.yml', since: 'queue-gate.yml' },
]
const GATE_WORKFLOWS: Record<string, string> = {
  'Typecheck + Vitest': '.github/workflows/checks.yml',
  'Static guards': '.github/workflows/static-guards.yml',
  'Queue gate': '.github/workflows/queue-gate.yml',
}

/** A world where every PR was merged by the queue with all the evidence on its own queue commit. */
function goodWorld(prs: QPr[] = [{ number: 77, q: Q, head: HEAD, parent: PARENT }]): World {
  const w: World = { prs, events: {}, checkRuns: {}, statuses: {}, runs: {}, files: {} }
  for (const p of prs) {
    w.events[p.number] = [{ reason: 'MERGED', beforeCommit: { oid: p.q } }]
    w.checkRuns[p.q] = Object.keys(GATE_WORKFLOWS).map((name, i) => {
      const runId = String(p.number * 100 + i)
      w.runs[runId] = { path: GATE_WORKFLOWS[name], event: 'merge_group', head_sha: p.q }
      return qCheck(p.q, 900 + p.number * 10 + i, name, runId)
    })
    w.statuses[p.q] = ['Test integrity', 'Hard-stop scan'].map((context, i) => qStatus(p.number * 10 + i, context))
    for (const f of ['queue-gate.yml', 'checks.yml', 'static-guards.yml', ...QUEUE_CALLEES]) {
      w.files[`.github/workflows/${f}@${p.q}`] = BLOB
      w.files[`.github/workflows/${f}@${p.parent}`] = BLOB
    }
  }
  return w
}
// The workflows queue-gate.yml calls by local path, and the intake: GitHub resolves them at the queue commit too (Residual 2).
const QUEUE_CALLEES = ['migration-replay.yml', 'embed-probe.yml', 'datetime-webkit.yml', 'e2e.yml', 'queue-intake.yml', 'queue-sweep.yml']
const qCheck = (q: string, id: number, name: string, runId: string, o: Row = {}): Row => ({
  id, name, status: 'completed', conclusion: 'success', head_sha: q, started_at: '2026-10-09T08:40:00Z', completed_at: '2026-10-09T08:50:00Z',
  app: { slug: 'github-actions' }, details_url: `https://github.com/o/r/actions/runs/${runId}/job/${id}`, ...o,
})
const qStatus = (id: number, context: string, o: Row = {}): Row => ({
  id, context, state: 'success', created_at: '2026-10-09T08:55:00Z', target_url: 'https://github.com/o/r/actions/runs/900', creator: { login: 'github-actions[bot]' }, ...o,
})
const ndjson = (rows: Row[]) => rows.map((r) => JSON.stringify(r)).join('\n')

/** A fake gh for a queue world; anything it does not model goes to `base` (the direct-audit fake). */
function queueGh(w: World, base?: (args: string[]) => Res) {
  const calls: string[][] = []
  const gh = (args: string[]): Res => {
    calls.push(args)
    const a = args.join(' ')
    const view = /^pr view (\d+) /.exec(a)
    if (view && w.prs.some((p) => String(p.number) === view[1])) {
      const p = w.prs.find((x) => String(x.number) === view[1])!
      return ok(JSON.stringify({ ...PR, number: p.number, mergedAt: QMERGED, mergeCommit: { oid: p.q }, headRefOid: p.head }))
    }
    if (args[0] === 'api' && args[1] === 'graphql') {
      const n = Number(args.find((x) => x.startsWith('number='))!.replace('number=', ''))
      const ev = w.events[n]
      if (ev && !Array.isArray(ev)) return ev
      return ok(JSON.stringify({ data: { repository: { pullRequest: { timelineItems: { nodes: ev ?? [] } } } } }))
    }
    const commit = /^api repos\/\{owner\}\/\{repo\}\/commits\/([0-9a-f]{40}) --jq \.parents\[0\]\.sha$/.exec(a)
    if (commit && w.prs.some((p) => p.q === commit[1])) return ok(`${w.prs.find((p) => p.q === commit[1])!.parent}\n`)
    if (a.startsWith('api repos/{owner}/{repo} --jq .full_name')) return w.repoName ?? ok('o/r\n')
    const policy = /contents\/\.claude\/pipeline\.yml\?ref=/.exec(a)
    if (policy && w.prs.some((p) => a.includes(`ref=${p.parent} `))) return ok(policyYml(w.policy ?? false))
    const cr = /commits\/([0-9a-f]{40})\/check-runs/.exec(a)
    if (cr && cr[1] in w.checkRuns) return ok(ndjson(w.checkRuns[cr[1]]))
    const st = /commits\/([0-9a-f]{40})\/statuses/.exec(a)
    if (st && st[1] in w.statuses) return ok(ndjson(w.statuses[st[1]]))
    const run = /^api repos\/o\/r\/actions\/runs\/(\d+) --jq/.exec(a)
    if (run && run[1] in w.runs) return ok(JSON.stringify(w.runs[run[1]]))
    const file = /contents\/(\.github\/workflows\/[\w.-]+)\?ref=([0-9a-f]{40}) --jq \.sha$/.exec(a)
    if (file) {
      const v = w.files[`${file[1]}@${file[2]}`]
      if (v === null) return fail('gh: Not Found (HTTP 404)')
      if (v === undefined) return fail(`unexpected file read ${file[1]}@${file[2]}`)
      return typeof v === 'string' ? ok(`${v}\n`) : v
    }
    return base ? base(args) : fail(`unexpected gh ${a}`)
  }
  return { gh, calls }
}

type VerdictArgs = { read: unknown; readArtifact: (a: { repo: string; id: string; name: string }) => string; repo: string; url: string; queueSha: string; pr: number; head: string; expect: { check: string } }
function auditQueue(w: World, o: { number?: number; queue?: Row | null; base?: (args: string[]) => Res; sleepSync?: (ms: number) => void; verdict?: (a: VerdictArgs) => { ok: boolean; reason?: string } } = {}) {
  const { gh, calls } = queueGh(w, o.base)
  const lines: string[] = []
  const io = { log: (...x: unknown[]) => lines.push(x.join(' ')), warn: (...x: unknown[]) => lines.push(x.join(' ')), error: (...x: unknown[]) => lines.push(x.join(' ')) }
  const verdicts: VerdictArgs[] = []
  const queue = o.queue === null ? undefined : {
    registry: QUEUE_REGISTRY,
    checkQueueVerdict: (a: VerdictArgs) => { verdicts.push(a); return (o.verdict ?? (() => ({ ok: true })))(a) },
    zipEntryText: (_zip: Buffer, _entry: string) => '{}',
    fetchArtifactZip: () => Buffer.from('zip'),
    ...(o.queue ?? {}),
  }
  const res = runMergeAudit({ prNumber: String(o.number ?? 77), gh, sleepSync: o.sleepSync ?? (() => {}), io, queue })
  return { ...res, text: lines.join('\n'), calls, verdicts }
}

describe('runMergeAudit — a merge-queue merge is judged on its own queue commit', () => {
  it('clean when the queue commit carries every check run and status, and the head checks are not read at all', () => {
    const r = auditQueue(goodWorld())
    expect(r.outcome).toBe('clean')
    expect(r.outputs).toEqual({ bypassed: 'false', unaudited: 'false', summary: '', detail: '' })
    // the verdict is checked per status, bound to the queue commit, this PR and its exact head
    expect(r.verdicts.map((v) => [v.queueSha, v.pr, v.head, v.expect.check, v.repo])).toEqual([
      [Q, 77, HEAD, 'integrity', 'o/r'],
      [Q, 77, HEAD, 'hardstops', 'o/r'],
    ])
    expect(r.calls.some((c) => c.join(' ').includes(`commits/${HEAD}/`))).toBe(false)
    expect(r.calls.some((c) => c.join(' ').includes('/pulls/77/files'))).toBe(false)
  })

  it('also owes the Cross-model review status while the policy at the merge base has the review check on', () => {
    const on = goodWorld()
    on.policy = true
    const missing = auditQueue(on)
    expect(missing.outcome).toBe('bypassed')
    expect(missing.outputs.detail).toContain('Cross-model review')
    on.statuses[Q].push(qStatus(30, 'Cross-model review'))
    const r = auditQueue(on)
    expect(r.outcome).toBe('clean')
    expect(r.verdicts.map((v) => v.expect.check)).toEqual(['integrity', 'hardstops', 'review'])
  })

  it('"Queue gate" success from a workflow_dispatch run (acceptance at ref Q) is not evidence ⇒ bypassed', () => {
    const w = goodWorld()
    w.runs['7702'] = { path: '.github/workflows/queue-gate.yml', event: 'workflow_dispatch', head_sha: Q } // run 7702 is the Queue gate job's run
    const r = auditQueue(w)
    expect(r.outcome).toBe('bypassed')
    expect(r.outputs.bypassed).toBe('true')
    expect(r.outputs.detail).toContain('Queue gate')
    expect(r.outputs.detail).toContain('workflow_dispatch')
  })

  it('a required check from a merge_group run of ANOTHER workflow path ⇒ bypassed', () => {
    const w = goodWorld()
    w.runs['7701'] = { path: '.github/workflows/something-else.yml', event: 'merge_group', head_sha: Q }
    const r = auditQueue(w)
    expect(r.outcome).toBe('bypassed')
    expect(r.outputs.detail).toContain('something-else.yml')
    expect(r.outputs.detail).toContain('Static guards')
  })

  it('a merge_group run on ANOTHER sha does not count', () => {
    const w = goodWorld()
    w.runs['7700'] = { path: '.github/workflows/checks.yml', event: 'merge_group', head_sha: 'f'.repeat(40) }
    expect(auditQueue(w).outcome).toBe('bypassed')
  })

  it('a spoofed run is ignored when a genuine merge_group run of the same check also exists', () => {
    const w = goodWorld()
    w.runs['7777'] = { path: '.github/workflows/queue-gate.yml', event: 'workflow_dispatch', head_sha: Q }
    w.checkRuns[Q].push(qCheck(Q, 999, 'Queue gate', '7777', { completed_at: '2026-10-09T08:59:00Z' }))
    expect(auditQueue(w).outcome).toBe('clean')
  })

  it('a check run from another app, or pointing at another repository, is not evidence', () => {
    const a = goodWorld()
    a.checkRuns[Q] = a.checkRuns[Q].map((c) => (c.name === 'Queue gate' ? { ...c, app: { slug: 'evil-app' } } : c))
    expect(auditQueue(a).outcome).toBe('bypassed')
    const b = goodWorld()
    b.checkRuns[Q] = b.checkRuns[Q].map((c) => (c.name === 'Queue gate' ? { ...c, details_url: 'https://github.com/other/repo/actions/runs/7702/job/1' } : c))
    expect(auditQueue(b).outcome).toBe('bypassed')
  })

  it('"Queue gate" missing on Q ⇒ bypassed, naming it', () => {
    const w = goodWorld()
    w.checkRuns[Q] = w.checkRuns[Q].filter((c) => c.name !== 'Queue gate')
    const r = auditQueue(w)
    expect(r.outcome).toBe('bypassed')
    expect(r.outputs.detail).toContain('"Queue gate"')
  })

  it('a red or a post-merge required check run ⇒ bypassed', () => {
    const red = goodWorld()
    red.checkRuns[Q] = red.checkRuns[Q].map((c) => (c.name === 'Static guards' ? { ...c, conclusion: 'failure' } : c))
    const r = auditQueue(red)
    expect(r.outcome).toBe('bypassed')
    expect(r.outputs.detail).toContain('failure')
    const late = goodWorld()
    late.checkRuns[Q] = late.checkRuns[Q].map((c) => (c.name === 'Static guards' ? { ...c, completed_at: '2026-10-09T09:00:01Z' } : c))
    expect(auditQueue(late).outcome).toBe('bypassed')
    const running = goodWorld()
    running.checkRuns[Q] = running.checkRuns[Q].map((c) => (c.name === 'Static guards' ? { ...c, status: 'in_progress', conclusion: null, completed_at: null } : c))
    expect(auditQueue(running).outcome).toBe('bypassed')
  })

  it('a guard status created after merged_at ⇒ bypassed; so is one that was never posted or not green', () => {
    const late = goodWorld()
    late.statuses[Q] = late.statuses[Q].map((s) => (s.context === 'Test integrity' ? { ...s, created_at: '2026-10-09T09:00:05Z' } : s))
    const r = auditQueue(late)
    expect(r.outcome).toBe('bypassed')
    expect(r.outputs.detail).toContain('"Test integrity"')
    const none = goodWorld()
    none.statuses[Q] = none.statuses[Q].filter((s) => s.context !== 'Hard-stop scan')
    expect(auditQueue(none).outcome).toBe('bypassed')
    const red = goodWorld()
    red.statuses[Q] = red.statuses[Q].map((s) => (s.context === 'Hard-stop scan' ? { ...s, state: 'failure' } : s))
    expect(auditQueue(red).outcome).toBe('bypassed')
    const other = goodWorld()
    other.statuses[Q] = other.statuses[Q].map((s) => (s.context === 'Hard-stop scan' ? { ...s, creator: { login: 'mallory' } } : s))
    expect(auditQueue(other).outcome).toBe('bypassed')
  })

  it('a status whose queue-guards run artifact does not list this PR and head ⇒ bypassed, with the checker\'s reason', () => {
    const r = auditQueue(goodWorld(), {
      verdict: (a) => (a.expect.check === 'hardstops' ? { ok: false, reason: `the artifact's manifest does not list #77 at ${HEAD.slice(0, 7)}` } : { ok: true }),
    })
    expect(r.outcome).toBe('bypassed')
    expect(r.outputs.detail).toContain('"Hard-stop scan"')
    expect(r.outputs.detail).toContain('manifest does not list #77')
  })

  it('downloads the artifact as bytes and reads verdict.json from the zip (binary-safe wiring)', () => {
    const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0x00, 0x80])
    const seen: { entry?: string; zip?: Buffer; id?: string } = {}
    const r = auditQueue(goodWorld(), {
      queue: {
        fetchArtifactZip: ({ id }: { id: string }) => { seen.id = id; return bytes },
        zipEntryText: (zip: Buffer, entry: string) => { seen.zip = zip; seen.entry = entry; return JSON.stringify({ members: [{ pr: 77, head: HEAD }] }) },
      },
      verdict: (a) => {
        const body = JSON.parse(a.readArtifact({ repo: 'o/r', id: '55', name: 'queue-verdict_v1_x' }))
        return body.members.some((m: { pr: number; head: string }) => m.pr === a.pr && m.head === a.head) ? { ok: true } : { ok: false, reason: 'not listed' }
      },
    })
    expect(r.outcome).toBe('clean')
    expect(seen.entry).toBe('verdict.json')
    expect(Buffer.isBuffer(seen.zip)).toBe(true)
    expect(seen.zip!.equals(bytes)).toBe(true)
    expect(seen.id).toBe('55')
  })

  it('an artifact that cannot be downloaded, unzipped or is not bytes ⇒ unaudited, never clean or bypassed', () => {
    const readsArtifact = (a: VerdictArgs) => {
      try {
        JSON.parse(a.readArtifact({ repo: 'o/r', id: '55', name: 'n' }))
        return { ok: true }
      } catch (e) {
        // the real checkQueueVerdict swallows a throw into { ok: false }
        return { ok: false, reason: `the queue verdict could not be verified (${String((e as Error).message)})` }
      }
    }
    const download = auditQueue(goodWorld(), { queue: { fetchArtifactZip: () => { throw new Error('HTTP 410: expired') } }, verdict: readsArtifact })
    expect(download.outcome).toBe('unaudited')
    expect(download.outputs.bypassed).toBe('false')
    expect(download.outputs.detail).toContain('HTTP 410')
    const unzip = auditQueue(goodWorld(), { queue: { zipEntryText: () => { throw new Error('verdict.json is not in the zip') } }, verdict: readsArtifact })
    expect(unzip.outcome).toBe('unaudited')
    const text = auditQueue(goodWorld(), { queue: { fetchArtifactZip: () => 'a string, not bytes' }, verdict: readsArtifact })
    expect(text.outcome).toBe('unaudited')
  })

  // A single 503 on the artifact download used to leave the PR unaudited with no retry (the direct-merge path retries an unreadable check list once).
  it('a queue read that fails once is retried once after a pause: clean when the second try answers, unaudited only when it fails again', () => {
    const readsArtifact = (a: VerdictArgs) => {
      try {
        JSON.parse(a.readArtifact({ repo: 'o/r', id: '55', name: 'n' }))
        return { ok: true }
      } catch (e) {
        return { ok: false, reason: `the queue verdict could not be verified (${String((e as Error).message)})` }
      }
    }
    let fetches = 0
    const sleeps: number[] = []
    const flaky = auditQueue(goodWorld(), {
      queue: { fetchArtifactZip: () => { if (fetches++ === 0) throw new Error('HTTP 503'); return Buffer.from('zip') } },
      verdict: readsArtifact,
      sleepSync: (ms) => sleeps.push(ms),
    })
    expect(flaky.outcome).toBe('clean')
    expect(sleeps).toEqual([5_000])
    const always: number[] = []
    const down = auditQueue(goodWorld(), {
      queue: { fetchArtifactZip: () => { throw new Error('HTTP 503') } },
      verdict: readsArtifact,
      sleepSync: (ms) => always.push(ms),
    })
    expect(down.outcome).toBe('unaudited')
    expect(always).toEqual([5_000])
  })

  it('a gh read the verdict checker needs failing ⇒ unaudited', () => {
    const r = auditQueue(goodWorld(), {
      verdict: (a) => {
        try {
          ;(a.read as (p: string, jq: string) => string)('repos/o/r/actions/runs/900', '.path')
          return { ok: true }
        } catch {
          return { ok: false, reason: 'the queue verdict could not be verified (read failed)' }
        }
      },
      base: () => fail('HTTP 502: Bad Gateway'),
    })
    expect(r.outcome).toBe('unaudited')
    expect(r.outputs.detail).toContain('HTTP 502')
  })

  it('changing queue-gate.yml / checks.yml / static-guards.yml between Q and its first parent warns, naming the PR (not bypassed)', () => {
    const w = goodWorld()
    w.files[`.github/workflows/queue-gate.yml@${Q}`] = '8'.repeat(40)
    const r = auditQueue(w)
    expect(r.outcome).toBe('clean')
    expect(r.outputs.bypassed).toBe('false')
    expect(r.text).toContain('WARNING')
    expect(r.text).toContain('PR #77')
    expect(r.text).toContain('queue-gate.yml')
    expect((r as { warnings?: string[] }).warnings).toHaveLength(1)
    // a file ADDED by the PR (absent in the parent) is a change too
    const added = goodWorld()
    added.files[`.github/workflows/static-guards.yml@${PARENT}`] = null
    expect(auditQueue(added).text).toContain('static-guards.yml')
    // untouched ⇒ no warning
    expect(auditQueue(goodWorld()).text).not.toContain('WARNING')
  })

  it.each(QUEUE_CALLEES)('changing %s (a workflow Queue gate calls, or the intake) between Q and its first parent warns too (R1-F3)', (file) => {
    const w = goodWorld()
    w.files[`.github/workflows/${file}@${Q}`] = '7'.repeat(40)
    const r = auditQueue(w)
    expect(r.outcome).toBe('clean')
    expect(r.text).toContain('WARNING')
    expect(r.text).toContain(file)
    expect((r as { warnings?: string[] }).warnings).toHaveLength(1)
  })

  it('a workflow-file read that fails ⇒ unaudited', () => {
    const w = goodWorld()
    w.files[`.github/workflows/checks.yml@${Q}`] = fail('HTTP 502: Bad Gateway')
    expect(auditQueue(w).outcome).toBe('unaudited')
  })

  it('a PR whose merge base has no queue-gate.yml owes no "Queue gate"', () => {
    const w = goodWorld()
    w.files[`.github/workflows/queue-gate.yml@${PARENT}`] = null
    w.checkRuns[Q] = w.checkRuns[Q].filter((c) => c.name !== 'Queue gate')
    expect(auditQueue(w).outcome).toBe('clean')
  })

  it('a batch of 3: each member is audited against its OWN queue commit', () => {
    const prs: QPr[] = [
      { number: 77, q: Q, head: HEAD, parent: PARENT },
      { number: 78, q: '1'.repeat(40), head: '2'.repeat(40), parent: Q },
      { number: 79, q: '3'.repeat(40), head: '4'.repeat(40), parent: '1'.repeat(40) },
    ]
    const w = goodWorld(prs)
    for (const p of prs) {
      const r = auditQueue(w, { number: p.number })
      expect(r.outcome).toBe('clean')
      expect(r.verdicts.every((v) => v.queueSha === p.q && v.pr === p.number && v.head === p.head)).toBe(true)
      // never another member's queue commit
      for (const other of prs.filter((x) => x !== p)) expect(r.calls.some((c) => c.join(' ').includes(`commits/${other.q}/check-runs`))).toBe(false)
    }
    // member 2's evidence missing on its own Q is its own bypass, even though members 1 and 3 are fine
    w.checkRuns[prs[1].q] = []
    expect(auditQueue(w, { number: 77 }).outcome).toBe('clean')
    expect(auditQueue(w, { number: 78 }).outcome).toBe('bypassed')
    expect(auditQueue(w, { number: 79 }).outcome).toBe('clean')
  })

  it('an earlier failed attempt\'s queue commit is ignored: only the merge commit is read', () => {
    const w = goodWorld()
    const failedQ = '5'.repeat(40)
    w.events[77] = [
      { reason: 'QUEUE_CONFLICT', beforeCommit: { oid: failedQ } },
      { reason: 'MERGED', beforeCommit: { oid: Q } },
    ]
    w.checkRuns[failedQ] = [qCheck(failedQ, 1, 'Queue gate', '7700', { conclusion: 'failure' })]
    const r = auditQueue(w)
    expect(r.outcome).toBe('clean')
    expect(r.calls.some((c) => c.join(' ').includes(failedQ))).toBe(false)
  })

  it('dequeued then merged directly ⇒ today\'s direct audit (head checks), not the queue audit', () => {
    const w = goodWorld()
    w.events[77] = [{ reason: 'REMOVED_BY_USER', beforeCommit: { oid: '6'.repeat(40) } }]
    const { gh: base } = fakeGh({ checkRuns: ok(greenRuns()), statuses: ok(pipelineStatuses()) })
    const r = auditQueue(w, { base })
    expect(r.outcome).toBe('clean')
    expect(r.calls.some((c) => c.join(' ').includes(`commits/${HEAD}/check-runs`))).toBe(true)
    expect(r.verdicts).toEqual([])
    // a MERGED event for a commit that is NOT the merge commit does not make it a queue merge either
    w.events[77] = [{ reason: 'MERGED', beforeCommit: { oid: '6'.repeat(40) } }]
    const again = auditQueue(w, { base })
    expect(again.verdicts).toEqual([])
    expect(again.calls.some((c) => c.join(' ').includes(`commits/${HEAD}/check-runs`))).toBe(true)
  })

  it('a direct merge with queue support on still reports the same bypass the direct audit does', () => {
    const w = goodWorld()
    w.events[77] = []
    const { gh: base } = fakeGh()
    const r = auditQueue(w, { base })
    expect(r.outcome).toBe('bypassed')
    expect(r.outputs.detail).toContain('Static guards')
  })

  it('without queue support nothing queue-related is read: the direct audit is untouched', () => {
    const { gh, calls } = fakeGh({ checkRuns: ok(greenRuns()), statuses: ok(pipelineStatuses()) })
    const res = runMergeAudit({ prNumber: '77', gh, sleepSync: () => {}, io: { log() {}, warn() {}, error() {} } })
    expect(res.outcome).toBe('clean')
    expect(calls.some((c) => c.includes('graphql'))).toBe(false)
  })

  // The CLI passes `queue` for every merged PR, so one transient failure of the queue-events read used to file a blind-audit issue with no second try.
  it('the queue-events read failing once is retried once after a pause: the audit proceeds', () => {
    const w = goodWorld()
    const rows = w.events[77]
    let reads = 0
    Object.defineProperty(w.events, 77, { get: () => (reads++ === 0 ? fail('HTTP 502: Bad Gateway') : rows) })
    const sleeps: number[] = []
    const r = auditQueue(w, { sleepSync: (ms) => sleeps.push(ms) })
    expect(r.outcome).toBe('clean')
    expect(sleeps).toEqual([5_000])
  })

  it('unreadable queue records are unaudited, never clean or bypassed', () => {
    const events = goodWorld()
    events.events[77] = fail('HTTP 502: Bad Gateway')
    expect(auditQueue(events).outcome).toBe('unaudited')
    const garbled = goodWorld()
    garbled.events[77] = ok('not json')
    expect(auditQueue(garbled).outcome).toBe('unaudited')
    const runs = goodWorld()
    delete runs.checkRuns[Q]
    expect(auditQueue(runs, { base: () => fail('HTTP 500') }).outcome).toBe('unaudited')
    const run = goodWorld()
    delete run.runs['7700']
    expect(auditQueue(run, { base: () => fail('HTTP 404: no such run') }).outcome).toBe('unaudited')
    const repoName = goodWorld()
    repoName.repoName = fail('HTTP 500')
    expect(auditQueue(repoName).outcome).toBe('unaudited')
    const parent = goodWorld()
    parent.prs[0] = { ...parent.prs[0], parent: 'nope' }
    expect(auditQueue(parent).outcome).toBe('unaudited')
  })

  it('a queue merge with no verdict checker available (vendored copy missing) is unaudited, not clean', () => {
    const r = auditQueue(goodWorld(), { queue: { checkQueueVerdict: undefined } })
    expect(r.outcome).toBe('unaudited')
    expect(r.outputs.detail).toContain('queue verdict checker')
    expect(r.outputs.bypassed).toBe('false')
  })

  it('the registry must name each required check\'s workflow (unregistered ⇒ unaudited)', () => {
    const r = auditQueue(goodWorld(), { queue: { registry: QUEUE_REGISTRY.filter((e) => e.name !== 'Queue gate') } })
    expect(r.outcome).toBe('unaudited')
    expect(r.outputs.detail).toContain('Queue gate')
  })
})

// The vendored checkQueueVerdict + zipEntryText, with only gh and the artifact download faked.
describe('runMergeAudit — a queue merge through the real checkQueueVerdict and zipEntryText', () => {
  /** A one-entry zip, store method (no compression), as GitHub's artifact download is shaped. */
  function storedZip(name: string, text: string) {
    const data = Buffer.from(text)
    const nm = Buffer.from(name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nm.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nm.length, 28)
    const localPart = Buffer.concat([local, nm, data])
    const cd = Buffer.concat([central, nm])
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(1, 8)
    eocd.writeUInt16LE(1, 10)
    eocd.writeUInt32LE(cd.length, 12)
    eocd.writeUInt32LE(localPart.length, 16)
    return Buffer.concat([localPart, cd, eocd])
  }
  const ARTIFACT = queueVerdictArtifactName({ queueSha: Q, integrity: 'success', hardstops: 'success', review: 'off' })
  const verdictJson = (members: Row[]) => JSON.stringify({ version: 1, queueSha: Q, checks: { integrity: { state: 'success' }, hardstops: { state: 'success' }, review: { state: 'off' } }, members })
  // Everything the real checker reads about its run: the poster run on main, the default branch, ancestry, the artifact listing.
  const posterReads = (args: string[]): Res => {
    const a = args.join(' ')
    if (a.startsWith('api repos/o/r/actions/runs/900 --jq')) {
      return ok(JSON.stringify({ path: '.github/workflows/queue-guards.yml', event: 'workflow_run', status: 'completed', head_sha: 'a'.repeat(40), head_branch: 'main', run_attempt: 1 }))
    }
    if (a.startsWith('api repos/o/r --jq .default_branch')) return ok('main\n')
    if (a.startsWith(`api repos/o/r/compare/${'a'.repeat(40)}...main`)) return ok('ahead\n')
    if (a.startsWith('api repos/o/r/actions/runs/900/artifacts')) return ok(`55 ${ARTIFACT}\n`)
    return fail(`unexpected gh ${a}`)
  }
  const real = (zip: Buffer | (() => Buffer)) => ({ checkQueueVerdict, zipEntryText, fetchArtifactZip: () => (typeof zip === 'function' ? zip() : zip) })
  const withVerdict = (members: Row[]) => storedZip('verdict.json', verdictJson(members))

  it('clean when the zipped verdict.json lists this PR at its exact head', () => {
    const r = auditQueue(goodWorld(), { base: posterReads, queue: real(withVerdict([{ pr: 77, head: HEAD }])) })
    expect(r.outputs.detail).toBe('')
    expect(r.outcome).toBe('clean')
  })

  it('bypassed when the zipped manifest lists another head for this PR, or another PR', () => {
    const otherHead = auditQueue(goodWorld(), { base: posterReads, queue: real(withVerdict([{ pr: 77, head: 'e'.repeat(40) }])) })
    expect(otherHead.outcome).toBe('bypassed')
    expect(otherHead.outputs.detail).toContain('manifest does not list #77')
    expect(auditQueue(goodWorld(), { base: posterReads, queue: real(withVerdict([{ pr: 78, head: HEAD }])) }).outcome).toBe('bypassed')
  })

  it('unaudited when the download is not a zip, lacks verdict.json, or cannot be fetched', () => {
    for (const zip of [() => Buffer.from('<html>not a zip</html>'), () => storedZip('other.json', '{}'), () => { throw new Error('HTTP 410: expired') }]) {
      const r = auditQueue(goodWorld(), { base: posterReads, queue: real(zip) })
      expect(r.outcome).toBe('unaudited')
      expect(r.outputs.bypassed).toBe('false')
    }
  })
})
