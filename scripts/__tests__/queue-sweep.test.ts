// scripts/queue-sweep.mjs, end to end against an in-memory `gh`. The fixtures are API-shaped rows modelled on the two real
// incidents the sweep exists for (2026-12-10 Incident A: #3465 ejected, #3466/#3445 rebuilt behind it; 2026-12-10 15:43-16:06Z:
// #3480 rebuilt, #3482 removed and re-added). Ids, times and sha PREFIXES are the measured ones; shas are padded to 40 hex.
// Every test names the production failure it would catch: nearly all of them are "a wrong group was cancelled" (the PR leaves the
// queue and spends its one automatic re-queue) or "a zombie kept burning CI minutes".
import { describe, it, expect } from 'vitest'
import {
  runSweep,
  canonicalQueueRef,
  parseMode,
  parseTarget,
  parseLimit,
  compareToDefault,
  summaryLines,
  DEADLINE_MS,
  MIN_POST_MS,
  GH_CALL_TIMEOUT_MS,
  spawnGh,
  POLL_MAX,
} from '../queue-sweep.mjs'

const REPO = 'eaglewatch-ph/eaglewatch'
const h = (prefix: string) => (prefix + '0'.repeat(40)).slice(0, 40)
const MAIN_TIP = h('7737c424')
const short = (pr: number, base: string) => `gh-readonly-queue/main/pr-${pr}-${base}`
const full = (pr: number, base: string) => `refs/heads/${short(pr, base)}`

type Row = Record<string, any>
interface World {
  rate: number[]
  gqlRate: number
  enqueuedFail: boolean
  ownRun: Row
  entries: Row[]
  entriesFail: boolean
  entriesNextPage: boolean
  tips: { ref: string; sha: string }[]
  ownRefSha: string | null
  runs: Row[]
  timeline: Record<number, Row | 'fail'>
  commit: Record<string, string | 'fail'>
  compare: Record<string, string>
  checkRuns: Row[]
  refuse: Set<number>
  onRead?: (path: string, w: World) => void
  onPost?: (id: number, w: World) => void
  reads: string[]
  posts: number[]
}

const entry = (id: string, pr: number, headCommit: string | null, baseCommit: string | null, o: Row = {}): Row => ({
  id, state: 'AWAITING_CHECKS', headCommit, baseCommit, pr, head: h(`ab${pr}`), prBase: 'main', ...o,
})
const run = (id: number, pr: number, base: string, sha: string, created: string, o: Row = {}): Row => ({
  id, run_attempt: 1, head_branch: short(pr, base), head_sha: sha, status: 'in_progress', conclusion: null, created_at: created, name: 'Checks', event: 'merge_group', ...o,
})
const added = (createdAt: string) => ({ __typename: 'AddedToMergeQueueEvent', createdAt })
const removed = (createdAt: string, before: string, reason = 'failed_checks') => ({ __typename: 'RemovedFromMergeQueueEvent', createdAt, reason, beforeCommit: { oid: before } })
const timeline = (nodes: Row[], hasPreviousPage = false) => ({ nodes, hasPreviousPage })

function fakeGh(w: World) {
  const ok = (out: unknown) => ({ ok: true, out: typeof out === 'string' ? out : JSON.stringify(out), err: '' })
  const fail = (err: string) => ({ ok: false, out: '', err })
  const runById = (id: number) => (id === w.ownRun.id ? w.ownRun : w.runs.find((r) => r.id === id))
  return (args: string[]) => {
    if (args[0] !== 'api') return fail('not an api call')
    if (args[1] === 'graphql') {
      const query = args.find((a) => a.startsWith('query='))!
      if (query.includes('enqueuedAt')) {
        if (w.enqueuedFail) return fail('HTTP 502')
        return ok({ data: { repository: { mergeQueue: { entries: { pageInfo: { hasNextPage: false }, nodes: w.entries.map((e) => ({ id: e.id, enqueuedAt: e.enqueuedAt ?? null })) } } } } })
      }
      if (query.includes('mergeQueue')) {
        if (w.entriesFail) return fail('HTTP 502')
        const nodes = w.entries.map((e) => ({
          id: e.id, state: e.state, headCommit: e.headCommit ? { oid: e.headCommit } : null, baseCommit: e.baseCommit ? { oid: e.baseCommit } : null,
          pullRequest: { number: e.pr, headRefOid: e.head, baseRefName: e.prBase },
        }))
        return ok({ data: { repository: { mergeQueue: { entries: { pageInfo: { hasNextPage: w.entriesNextPage }, nodes } } } } })
      }
      const number = Number(args.find((a) => a.startsWith('number='))!.slice(7))
      const t = w.timeline[number]
      if (t === undefined || t === 'fail') return fail('HTTP 502')
      return ok({ data: { repository: { pullRequest: { timelineItems: { pageInfo: { hasPreviousPage: t.hasPreviousPage }, nodes: t.nodes } } } } })
    }
    if (args[1] === '--method') {
      const id = Number(/actions\/runs\/(\d+)\/cancel$/.exec(args[3])![1])
      w.posts.push(id)
      if (w.refuse.has(id)) return fail('gh: Cannot cancel a workflow run that is completed. (HTTP 409)')
      w.onPost?.(id, w)
      const r = w.runs.find((x) => x.id === id)
      if (r && !w.onPost) Object.assign(r, { status: 'completed', conclusion: 'cancelled' })
      return ok({})
    }
    const path = args[1]
    const jq = args[2] === '--jq' ? args[3] : null
    w.reads.push(path)
    w.onRead?.(path, w)
    let m: RegExpExecArray | null
    if (path === 'rate_limit') return ok({ resources: { core: { remaining: w.rate.length > 1 ? w.rate.shift() : w.rate[0] }, graphql: { remaining: w.gqlRate } } })
    if ((m = /^repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)$/.exec(path))) {
      const r = runById(Number(m[1]))
      return r ? ok(r) : fail('HTTP 404')
    }
    if ((m = /\/actions\/runs\?event=merge_group&status=(\w+)&per_page=100&page=(\d+)$/.exec(path))) {
      if (m[2] !== '1') return ok({ workflow_runs: [] })
      return ok({ workflow_runs: w.runs.filter((r) => (r.listedAs ?? [r.status]).includes(m![1])) })
    }
    if ((m = /\/actions\/runs\?head_sha=([0-9a-f]+)&event=merge_group&per_page=100$/.exec(path))) return ok({ workflow_runs: w.runs.filter((r) => r.head_sha === m![1]) })
    if (path.includes('/git/matching-refs/heads/gh-readonly-queue/')) return ok(w.tips.map((t) => ({ ref: t.ref, object: { sha: t.sha } })))
    if ((m = /\/git\/ref\/heads\/(.+)$/.exec(path))) return w.ownRefSha === null ? fail('gh: Not Found (HTTP 404)') : ok({ ref: `refs/heads/${m[1]}`, object: { sha: w.ownRefSha } })
    if (/\/commits\/[0-9a-f]+\/check-runs/.test(path)) return ok({ check_runs: w.checkRuns })
    if ((m = /\/commits\/([0-9a-f]+)$/.exec(path)) && jq === '.commit.committer.date') {
      const d = w.commit[m[1]]
      return d === undefined || d === 'fail' ? fail('HTTP 404') : ok(`${d}\n`)
    }
    if ((m = /\/compare\/([^.]+)\.\.\.main$/.exec(path)) && jq === '.status') {
      const s = w.compare[m[1]]
      return s === 'fail' ? fail('HTTP 404') : ok(`${s ?? ''}\n`)
    }
    return fail(`unexpected read ${path}`)
  }
}

interface Who { pr: number; sha: string; base: string; runId: number }
function env(who: Who, o: Record<string, string> = {}) {
  return { QUEUE_SWEEP: 'on', REPO, DEFAULT_BRANCH: 'main', OWN_RUN_ID: String(who.runId), OWN_REF: full(who.pr, who.base), OWN_SHA: who.sha, ...o }
}
async function sweep(w: World, who: Who, o: Record<string, string> = {}, extra: { now?: () => number; runGh?: (args: string[], timeoutMs?: number) => unknown } = {}) {
  const log: string[] = []
  const out = await runSweep({ env: env(who, o), runGh: fakeGh(w), sleep: async () => {}, log: (l: string) => log.push(l), ...extra })
  return { ...out, log }
}

// ── Incident A, 2026-12-10: #3465 (red) ejected 11:42:20; #3466 and #3445 rebuilt behind it ─────────────────────────────────────
const A_OLD = h('91ae18d9') // #3466's zombie group, built on #3465's failed group
const A_NEW = h('d53d1b68') // #3466's rebuilt group (the sweeper's own)
const A_3465 = h('6f81e355') // #3465's own failed group
const A_3445_NEW = h('e3445001')
const A_3466: Who = { pr: 3466, sha: A_NEW, base: MAIN_TIP, runId: 48537000001 }

function incidentA(): World {
  const ownRun = run(A_3466.runId, 3466, MAIN_TIP, A_NEW, '2026-12-10T11:42:24Z')
  return {
    rate: [4000], gqlRate: 5000, enqueuedFail: false, reads: [], posts: [], refuse: new Set(), entriesFail: false, entriesNextPage: false, ownRefSha: A_NEW, checkRuns: [],
    ownRun,
    entries: [entry('MQE_3466', 3466, A_NEW, MAIN_TIP, { enqueuedAt: '2026-12-10T11:28:15Z' }), entry('MQE_3445', 3445, A_3445_NEW, A_NEW)],
    tips: [{ ref: full(3466, MAIN_TIP), sha: A_NEW }, { ref: full(3445, A_NEW), sha: A_3445_NEW }],
    runs: [
      // the zombie: four workflows of one group, created 11:28:2x (the group was built 11:28:15)
      run(48535718513, 3466, A_3465, A_OLD, '2026-12-10T11:28:20Z', { name: 'Checks' }),
      run(48535718514, 3466, A_3465, A_OLD, '2026-12-10T11:28:21Z', { name: 'Static guards' }),
      run(48535718515, 3466, A_3465, A_OLD, '2026-12-10T11:28:22Z', { name: 'Queue gate workflow', status: 'queued' }),
      run(48535718516, 3466, A_3465, A_OLD, '2026-12-10T11:28:23Z', { name: 'Queue intake' }),
      // the sweeper's own (live) group and the follower's rebuilt group
      ownRun,
      run(48537000002, 3466, MAIN_TIP, A_NEW, '2026-12-10T11:42:25Z', { name: 'Static guards' }),
      run(48537000010, 3445, A_NEW, A_3445_NEW, '2026-12-10T11:42:26Z', { name: 'Checks' }),
      // #3445's own zombie and #3465's failed group: other PRs, never this sweeper's business
      run(48536999560, 3445, A_OLD, h('2c3445aa'), '2026-12-10T11:35:10Z'),
      run(48534581514, 3465, MAIN_TIP, A_3465, '2026-12-10T11:21:30Z', { name: 'E2E' }),
    ],
    timeline: { 3466: timeline([added('2026-12-10T11:28:15Z')]) },
    commit: { [A_OLD]: '2026-12-10T11:28:15Z' },
    compare: { [A_OLD]: 'diverged' },
  }
}
const ZOMBIE_RUNS = [48535718513, 48535718514, 48535718515, 48535718516]

describe('Incident A: the rebuilt group stops its own zombie', () => {
  it('T4 `on`: every run of the old group is cancelled, the rebuilt group, the follower and other PRs are not (the zombie lives on, or a live group dies)', async () => {
    const w = incidentA()
    const r = await sweep(w, A_3466)
    expect(w.posts.sort()).toEqual(ZOMBIE_RUNS)
    expect(r.counters).toMatchObject({ candidates: 4, candidateShas: 1, cancelAccepted: 4, cancelConfirmed: 4, cancelRefused: 0, cancelPendingAtDeadline: 0, selfSuperseded: false })
    expect(r.counters.keptLive).toEqual({ own: 2, otherPr: 1, inQueue: 0 })
    expect(r.counters.otherPrRuns).toBe(2)
  })

  it('T5 the failed predecessor beside its rebuilt follower: #3465\'s runs are never cancelled, even from its follower\'s sweeper (its failure record must survive)', async () => {
    const w = incidentA()
    const r = await sweep(w, A_3466)
    expect(w.posts).not.toContain(48534581514)
    const follower = await sweep(incidentA(), { pr: 3445, sha: A_3445_NEW, base: A_NEW, runId: 48537000010 })
    expect(follower.posts).toEqual([])
    expect(r.counters.otherPrRuns).toBeGreaterThan(0)
  })

  it('T1 the short run branch and the full ref / OWN_REF map to one canonical name: either spelling of OWN_REF anchors (a literal compare calls the live group absent)', async () => {
    expect(canonicalQueueRef(short(3466, MAIN_TIP), 'main')?.name).toBe(canonicalQueueRef(full(3466, MAIN_TIP), 'main')?.name)
    for (const ownRef of [short(3466, MAIN_TIP), full(3466, MAIN_TIP)]) {
      const w = incidentA()
      const r = await sweep(w, A_3466, { OWN_REF: ownRef })
      expect(r.counters.selfSuperseded, ownRef).toBe(false)
      expect(w.posts, ownRef).toHaveLength(4)
    }
  })
})

describe('eligibility', () => {
  it('T2 ineligible runs are never candidates: null branch, a non-grammar branch, another base, a 39-hex or uppercase sha, a completed run', async () => {
    const w = incidentA()
    w.runs = [
      run(1, 3466, A_3465, A_OLD, '2026-12-10T11:28:20Z', { head_branch: null }),
      run(2, 3466, A_3465, A_OLD, '2026-12-10T11:28:20Z', { head_branch: 'gh-readonly-queue/main/pr-1-a' }),
      run(3, 3466, A_3465, A_OLD, '2026-12-10T11:28:20Z', { head_branch: `gh-readonly-queue/release/pr-3466-${A_3465}` }),
      run(4, 3466, A_3465, A_OLD.slice(0, 39), '2026-12-10T11:28:20Z'),
      run(5, 3466, A_3465, A_OLD.toUpperCase(), '2026-12-10T11:28:20Z'),
      run(6, 3466, A_3465, A_OLD, '2026-12-10T11:28:20Z', { status: 'completed', conclusion: 'success', listedAs: ['in_progress'] }),
      run(7, 3445, A_3465, h('2c3445aa'), '2026-12-10T11:28:20Z'),
    ]
    const r = await sweep(w, A_3466)
    expect(w.posts).toEqual([])
    expect(r.counters.candidates).toBe(0)
    expect(r.counters.ineligible).toBe(6)
    expect(r.counters.otherPrRuns).toBe(1)
  })

  it('T12 a run listed under two statuses is handled once (a double cancel and a double count)', async () => {
    const w = incidentA()
    w.runs = w.runs.filter((x) => x.id === 48535718513 || x.head_sha === A_NEW)
    w.runs[0].listedAs = ['queued', 'in_progress']
    const r = await sweep(w, A_3466)
    expect(w.posts).toEqual([48535718513])
    expect(r.counters.candidates).toBe(1)
  })
})

describe('the anchor: a stale or foreign sweeper cancels nothing', () => {
  const cases: [string, (w: World) => void][] = [
    ['the entry is on another sha', (w) => { w.entries[0].headCommit = h('beef0001') }],
    ['the own queue ref is not a live tip', (w) => { w.tips = w.tips.slice(1) }],
    ['the own entry is still waiting (no group commit)', (w) => { w.entries[0].headCommit = null; w.entries[0].baseCommit = null }],
    ['the entry reads fail', (w) => { w.entriesFail = true }],
    ['the queue is empty', (w) => { w.entries = [] }],
    ['the queue spans a second page', (w) => { w.entriesNextPage = true }],
    ['the entry is UNMERGEABLE', (w) => { w.entries[0].state = 'UNMERGEABLE' }],
    ['the entry is based on another commit', (w) => { w.entries[0].baseCommit = h('beef0002') }],
    ['the entry is queued into another branch', (w) => { w.entries[0].prBase = 'release' }],
    ['the PR has two entries', (w) => { w.entries.push(entry('MQE_dup', 3466, h('beef0003'), MAIN_TIP)) }],
    ['the queue refs cannot be read', (w) => { w.tips = Array.from({ length: 100 }, (_, i) => ({ ref: full(1000 + i, MAIN_TIP), sha: h(`c${i}`) })) }],
  ]
  it.each(cases)('T3 %s => no cancel call at all', async (_label, edit) => {
    const w = incidentA()
    edit(w)
    const r = await sweep(w, A_3466)
    expect(w.posts).toEqual([])
    expect(r.counters.aborted).toBeTruthy()
  })

  it('malformed own inputs (non-grammar ref, short sha, no run id) abort before any read', async () => {
    const bad: Record<string, string>[] = [{ OWN_REF: 'gh-readonly-queue/main/pr-1-a' }, { OWN_SHA: 'abc' }, { OWN_RUN_ID: '' }]
    for (const o of bad) {
      const w = incidentA()
      const r = await sweep(w, A_3466, o)
      expect(w.posts).toEqual([])
      expect(w.reads).toEqual([])
      expect(r.counters.unreadable).toBe(1)
    }
  })

  it('own group not yet in the run listing still anchors by entry + tip (the sweeper starts before its own runs are listed)', async () => {
    const w = incidentA()
    w.runs = w.runs.filter((x) => x.head_sha !== A_NEW)
    w.ownRun = run(A_3466.runId, 3466, MAIN_TIP, A_NEW, '2026-12-10T11:42:24Z')
    const r = await sweep(w, A_3466)
    expect(r.counters.selfSuperseded).toBe(false)
    expect(w.posts).toHaveLength(4)
  })
})

describe('ordering: a sweeper that is itself superseded must not cancel', () => {
  it('own queue ref moved to a successor group before the cancel => zero cancels (the sweeper is the zombie; a successor C is live)', async () => {
    const w = incidentA()
    w.onRead = (path, world) => { if (path.includes('/git/ref/heads/')) world.ownRefSha = h('ccc00001') }
    const r = await sweep(w, A_3466)
    expect(w.posts).toEqual([])
    expect(r.counters.selfSuperseded).toBe(true)
  })

  it('own ref deleted after the first cancel: the second run is not cancelled (own ref is read before EACH cancel, not once)', async () => {
    const w = incidentA()
    let refReads = 0
    w.onRead = (path, world) => { if (path.includes('/git/ref/heads/') && ++refReads === 2) world.ownRefSha = null }
    const r = await sweep(w, A_3466)
    expect(w.posts).toHaveLength(1)
    expect(refReads).toBe(2)
    expect(r.counters.selfSuperseded).toBe(true)
  })

  it('a changed entry id with every other field matching (removed and re-added with a tied timestamp) => zero cancels', async () => {
    const w = incidentA()
    let tipReads = 0
    w.onRead = (path, world) => { if (path.includes('matching-refs') && ++tipReads === 2) world.entries[0].id = 'MQE_3466_readded' }
    const r = await sweep(w, A_3466)
    expect(w.posts).toEqual([])
    expect(r.counters.selfSuperseded).toBe(true)
  })

  it('a successor C visible in Actions before the queue read shows it: C\'s runs are created after the sweeper\'s run, so they are never cancelled', async () => {
    const w = incidentA()
    const C = h('ccc00002')
    w.runs.push(run(48537999999, 3466, h('abc12345'), C, '2026-12-10T11:50:00Z'))
    const r = await sweep(w, A_3466)
    expect(w.posts).not.toContain(48537999999)
    expect(r.counters.rules.age).toBe(1)
  })

  it('a tip carrying the candidate sha that appears between the first read and the cancel => skipped (a live group cancelled by a reappearing ref)', async () => {
    const w = incidentA()
    let tipReads = 0
    w.onRead = (path, world) => { if (path.includes('matching-refs') && ++tipReads === 2) world.tips.push({ ref: full(3466, h('abc12345')), sha: A_OLD }) }
    const r = await sweep(w, A_3466)
    expect(w.posts).toEqual([])
    expect(r.counters.rules.P1).toBe(4)
  })
})

describe('proofs', () => {
  it('T9 a live entry carrying the candidate sha (a reused sha) is a kept-live control, not a candidate', async () => {
    const w = incidentA()
    w.entries.push(entry('MQE_other', 3501, A_OLD, A_3465))
    const r = await sweep(w, A_3466)
    expect(w.posts).toEqual([])
    expect(r.counters.keptLive.otherPr).toBe(5)
  })

  it('T9 the ref NAME is not proof: an old group whose branch repeats the live name is judged by its sha (cancelled), never kept for the name', async () => {
    const w = incidentA()
    for (const r of w.runs.filter((x) => x.head_sha === A_OLD)) r.head_branch = short(3466, MAIN_TIP)
    await sweep(w, A_3466)
    expect(w.posts).toHaveLength(4)
  })

  const compare: [string, string, 'cancel' | 'skip'][] = [
    ['identical', 'identical', 'skip'], ['ahead', 'ahead', 'skip'], ['behind', 'behind', 'cancel'], ['diverged', 'diverged', 'cancel'],
    ['a read error', 'fail', 'skip'], ['an empty answer', '', 'skip'], ['an unknown word', 'garbage', 'skip'],
  ]
  it.each(compare)('T10 compare = %s => %s (on the default branch, or unreadable, is never cancelled)', async (_label, status, outcome) => {
    const w = incidentA()
    w.compare[A_OLD] = status
    const r = await sweep(w, A_3466)
    expect(w.posts).toHaveLength(outcome === 'cancel' ? 4 : 0)
    if (outcome === 'skip') expect(r.counters.rules.P2).toBe(1)
    expect(w.reads).toContain(`repos/${REPO}/compare/${A_OLD}...main`)
  })

  it('R1-B1 an entry re-added while the timeline read still ends at the OLD add: the old group (whose commit date equals that stale add) is not cancelled', async () => {
    // Failure caught: the timeline lags a remove + re-add, so P3-P5 prove the group against the PREVIOUS entry, and a dead
    // entry's group is cancelled on behalf of the new entry (the live entry's own enqueuedAt disagrees with the timeline).
    const w = incidentA()
    w.entries[0].enqueuedAt = '2026-12-10T11:43:55Z'
    const r = await sweep(w, A_3466)
    expect(w.posts).toEqual([])
    expect(r.counters.rules.P3).toBe(1)
  })

  it('R1-B1 an unreadable enqueuedAt cancels nothing (the entry cannot be tied to the timeline)', async () => {
    const w = incidentA()
    w.enqueuedFail = true
    const r = await sweep(w, A_3466)
    expect(w.posts).toEqual([])
    expect(r.counters.unreadable).toBeGreaterThan(0)
  })

  it('T10 a malformed sha or an unreadable compare is unknown, never "off the default branch"', () => {
    const read = () => { throw new Error('boom') }
    expect(compareToDefault({ read, repo: REPO, defaultBranch: 'main', sha: A_OLD })).toBe('unknown')
    expect(compareToDefault({ read: () => 'diverged', repo: REPO, defaultBranch: 'main', sha: 'abc' })).toBe('unknown')
    expect(compareToDefault({ read: () => 'diverged', repo: REPO, defaultBranch: 'main', sha: A_OLD })).toBe('off-default')
  })

  it.each([
    ['the PR was removed after its newest add', (w: World) => { w.timeline[3466] = timeline([added('2026-12-10T11:28:15Z'), removed('2026-12-10T11:40:00Z', h('beef0004'))]) }, 'P3'],
    ['an add and a removal share the newest second', (w: World) => { w.timeline[3466] = timeline([removed('2026-12-10T11:28:15Z', h('beef0004')), added('2026-12-10T11:28:15Z')]) }, 'P3'],
    ['the timeline is truncated', (w: World) => { w.timeline[3466] = timeline([added('2026-12-10T11:28:15Z')], true) }, 'P3'],
    ['the timeline cannot be read', (w: World) => { w.timeline[3466] = 'fail' }, 'P3'],
    ['the group commit cannot be read', (w: World) => { w.commit[A_OLD] = 'fail' }, 'P5'],
  ])('P3/P5 %s => rule %s skips the group, nothing is cancelled', async (_label, edit, rule) => {
    const w = incidentA()
    edit(w)
    const r = await sweep(w, A_3466)
    expect(w.posts).toEqual([])
    expect(r.counters.rules[rule]).toBeGreaterThan(0)
  })
})

// ── #3465 re-queued: the old group is a removed entry's group ───────────────────────────────────────────────────────────────
describe('T6 a failed predecessor that was re-queued (#3465 re-added 11:43:55): its old group is never cancelled', () => {
  const B_3465: Who = { pr: 3465, sha: h('a3465001'), base: MAIN_TIP, runId: 48538000001 }
  function requeued(): World {
    const w = incidentA()
    w.ownRun = run(B_3465.runId, 3465, MAIN_TIP, B_3465.sha, '2026-12-10T11:44:00Z')
    w.entries = [entry('MQE_3465_2', 3465, B_3465.sha, MAIN_TIP, { enqueuedAt: '2026-12-10T11:43:55Z' })]
    w.tips = [{ ref: full(3465, MAIN_TIP), sha: B_3465.sha }]
    w.ownRefSha = B_3465.sha
    w.runs = [run(48534581514, 3465, MAIN_TIP, A_3465, '2026-12-10T11:21:30Z', { name: 'E2E' })]
    w.timeline = { 3465: timeline([added('2026-12-10T11:21:10Z'), removed('2026-12-10T11:42:20Z', A_3465), added('2026-12-10T11:43:55Z')]) }
    w.compare = { [A_3465]: 'diverged' }
    return w
  }
  it('P5 alone blocks it (P4 made permissive: the removal names another commit): the commit date is the OLD entry\'s add time', async () => {
    const w = requeued()
    w.timeline[3465] = timeline([added('2026-12-10T11:21:10Z'), removed('2026-12-10T11:42:20Z', h('beef0005')), added('2026-12-10T11:43:55Z')])
    w.commit = { [A_3465]: '2026-12-10T11:21:10Z' }
    const r = await sweep(w, B_3465)
    expect(w.posts).toEqual([])
    expect(r.counters.rules.P5).toBe(1)
  })
  it('P4 alone blocks it (P5 made permissive: its commit date equals the new add time): it is the group a removal names', async () => {
    const w = requeued()
    w.commit = { [A_3465]: '2026-12-10T11:43:55Z' }
    const r = await sweep(w, B_3465)
    expect(w.posts).toEqual([])
    expect(r.counters.rules.P4).toBe(1)
  })
  it('control: the same fixture with an unrelated commit date and no removal naming it WOULD cancel (the two proofs are what stop it)', async () => {
    const w = requeued()
    w.timeline[3465] = timeline([added('2026-12-10T11:21:10Z'), removed('2026-12-10T11:42:20Z', h('beef0005')), added('2026-12-10T11:43:55Z')])
    w.commit = { [A_3465]: '2026-12-10T11:43:55Z' }
    await sweep(w, B_3465)
    expect(w.posts).toEqual([48534581514])
  })
})

// ── 2026-12-10 15:43-16:06Z: #3480 rebuilt (never removed); #3482 removed and re-added ───────────────────────────────────────────
describe('T7 live fixture 2026-12-10 15:43-16:06Z', () => {
  const M2 = h('a1b2c3d4') // the base #3480's live group was built on (irrelevant to the proofs)
  const L3480 = h('feffc8ed')
  const L3482 = h('c3482a01')
  const W3480: Who = { pr: 3480, sha: L3480, base: M2, runId: 48585182022 }
  const W3482: Who = { pr: 3482, sha: L3482, base: L3480, runId: 48586000001 }
  function live(): World {
    const w = incidentA()
    w.ownRun = run(W3480.runId, 3480, M2, L3480, '2026-12-10T15:51:02Z')
    w.entries = [entry('MQE_3480', 3480, L3480, M2, { enqueuedAt: '2026-12-10T15:47:14Z' }), entry('MQE_3482b', 3482, L3482, L3480, { enqueuedAt: '2026-12-10T15:52:41Z' })]
    w.tips = [{ ref: full(3480, M2), sha: L3480 }, { ref: full(3482, L3480), sha: L3482 }]
    w.ownRefSha = L3480
    w.runs = [
      run(48584778901, 3480, MAIN_TIP, h('7b05565f'), '2026-12-10T15:47:36Z'),
      run(48585173002, 3480, MAIN_TIP, h('9d7392b8'), '2026-12-10T15:50:55Z'),
      run(48585182022, 3480, M2, L3480, '2026-12-10T15:51:02Z'),
      run(48584095405, 3482, MAIN_TIP, h('d985eb2f'), '2026-12-10T15:44:20Z'),
      run(48584908910, 3482, MAIN_TIP, h('5cc1c197'), '2026-12-10T15:49:59Z'),
    ]
    w.timeline = {
      3480: timeline([added('2026-12-10T15:47:14Z')]),
      3482: timeline([added('2026-12-10T15:44:00Z'), removed('2026-12-10T15:49:00Z', h('5cc1c197'), 'manual'), added('2026-12-10T15:52:41Z')]),
    }
    w.commit = { [h('7b05565f')]: '2026-12-10T15:47:14Z', [h('9d7392b8')]: '2026-12-10T15:47:14Z', [h('d985eb2f')]: '2026-12-10T15:44:00Z', [h('5cc1c197')]: '2026-12-10T15:49:00Z' }
    w.compare = Object.fromEntries(['7b05565f', '9d7392b8', 'd985eb2f', '5cc1c197'].map((p) => [h(p), 'diverged']))
    return w
  }
  it('#3480 (never removed): both old groups are cancelled with LIMIT 2; #3482 (removed + re-added): neither of its two old groups is', async () => {
    const w = live()
    const a = await sweep(w, W3480, { QUEUE_SWEEP_LIMIT: '2' })
    expect(w.posts.sort()).toEqual([48584778901, 48585173002])
    expect(a.counters.cancelConfirmed).toBe(2)
    const w2 = live()
    w2.ownRun = run(W3482.runId, 3482, L3480, L3482, '2026-12-10T15:52:50Z')
    w2.ownRefSha = L3482
    const b = await sweep(w2, W3482, { QUEUE_SWEEP_LIMIT: '2' })
    expect(w2.posts).toEqual([])
    expect(b.counters.rules).toMatchObject({ P4: 1, P5: 1 })
  })
})

// ── accounting, races, modes, quota ─────────────────────────────────────────────────────────────────────────────────────────
describe('counters, races and the final look', () => {
  it('T11 a mixed sweep keeps every count separate (a broken sweeper must not look like a quiet queue)', async () => {
    const w = incidentA()
    const X = A_OLD
    const Y = h('beef0006')
    const Z = h('beef0007')
    w.runs = w.runs.filter((r) => r.head_sha !== A_OLD)
    w.runs.push(
      run(101, 3466, A_3465, X, '2026-12-10T11:28:20Z'), // accepted + confirmed
      run(102, 3466, A_3465, X, '2026-12-10T11:28:21Z'), // refused, still running
      run(103, 3466, A_3465, X, '2026-12-10T11:28:22Z'), // accepted, never confirmed
      run(104, 3466, A_3465, Y, '2026-12-10T11:28:23Z'), // P5: another entry's commit date
      run(105, 3466, A_3465, Z, '2026-12-10T11:28:24Z'), // commit unreadable
    )
    w.commit = { [X]: '2026-12-10T11:28:15Z', [Y]: '2026-12-10T10:00:00Z', [Z]: 'fail' }
    w.compare = { [X]: 'diverged', [Y]: 'diverged', [Z]: 'diverged' }
    w.refuse = new Set([102])
    w.onPost = (id, world) => { if (id !== 103) Object.assign(world.runs.find((r) => r.id === id)!, { status: 'completed', conclusion: 'cancelled' }) }
    const r = await sweep(w, A_3466, { QUEUE_SWEEP_LIMIT: '10' })
    expect(r.counters).toMatchObject({ candidates: 5, candidateShas: 3, cancelAccepted: 2, cancelConfirmed: 1, cancelRefused: 1, cancelPendingAtDeadline: 1, unreadable: 1, completedBeforePost: 0 })
    expect(r.counters.rules).toMatchObject({ P5: 2 })
    expect(r.log.some((l) => l.startsWith('::warning::'))).toBe(true)
    expect(summaryLines(r.counters, 'on').join('\n')).toMatch(/cancel-accepted: 2; cancel-confirmed: 1/)
  })

  it('T13 refused (409) while the run just finished = completed-before-post, not a failure; refused while running = cancel-refused and the sweep goes on', async () => {
    const w = incidentA()
    w.refuse = new Set([48535718513, 48535718514])
    let reads = 0
    // 48535718513: running at revalidation, finished by the time the refusal is investigated; 48535718514 keeps running
    w.onRead = (path, world) => {
      if (path.endsWith('/actions/runs/48535718513') && ++reads === 2) Object.assign(world.runs.find((r) => r.id === 48535718513)!, { status: 'completed', conclusion: 'success' })
    }
    const r = await sweep(w, A_3466)
    expect(w.posts).toHaveLength(4)
    expect(r.counters).toMatchObject({ completedBeforePost: 1, cancelRefused: 1, cancelAccepted: 2 })
  })

  it.each([
    ['the run is on another attempt', (r: Row) => { r.run_attempt = 2 }],
    ['the run already completed', (r: Row) => { r.status = 'completed'; r.conclusion = 'success' }],
    ['the run changed sha', (r: Row) => { r.head_sha = h('beef0008') }],
  ])('T13 revalidation: %s => that run is not cancelled', async (_label, mutate) => {
    const w = incidentA()
    w.onRead = (path, world) => { if (path.endsWith('/actions/runs/48535718513')) mutate(world.runs.find((r) => r.id === 48535718513)!) }
    await sweep(w, A_3466)
    expect(w.posts).not.toContain(48535718513)
    expect(w.posts).toHaveLength(3)
  })

  it('a deadline passed after the first cancel stops further cancels and says so (a sweeper must end inside the job timeout)', async () => {
    const w = incidentA()
    let t = 0
    w.onPost = (id, world) => { t = DEADLINE_MS + 1; Object.assign(world.runs.find((r) => r.id === id)!, { status: 'completed', conclusion: 'cancelled' }) }
    const r = await sweep(w, A_3466, {}, { now: () => t })
    expect(w.posts).toHaveLength(1)
    expect(r.counters.aborted).toMatch(/deadline/)
  })

  it('a completed required check on the sweeper\'s own sha older than its run warns (a cancelled group sha recurred: deterministic group commits)', async () => {
    const w = incidentA()
    w.checkRuns = [{ name: 'Typecheck + Vitest', status: 'completed', completed_at: '2026-12-10T11:30:00Z' }, { name: 'Static guards', status: 'in_progress', completed_at: null }]
    const r = await sweep(w, A_3466)
    expect(r.log.filter((l) => l.startsWith('::warning::') && l.includes('recurred'))).toHaveLength(1)
  })
})

describe('modes, limit, target and quota', () => {
  it('T14 unset and unknown modes make no gh call at all; a malformed mode is off, not "on"', async () => {
    for (const mode of ['', 'off', 'ON', 'yes', 'true']) {
      const w = incidentA()
      const r = await sweep(w, A_3466, { QUEUE_SWEEP: mode })
      expect(w.reads, mode).toEqual([])
      expect(w.posts, mode).toEqual([])
      expect(r.mode).toBe('off')
    }
    expect(parseMode('dry')).toBe('dry')
    expect(parseMode('on')).toBe('on')
  })

  it('T14 `dry` reads and reports would-cancel for every eligible run and posts nothing, after the same final reads as `on`', async () => {
    const w = incidentA()
    const r = await sweep(w, A_3466, { QUEUE_SWEEP: 'dry' })
    expect(w.posts).toEqual([])
    expect(r.counters.wouldCancel).toBe(4)
    expect(r.log.filter((l) => l.startsWith('would-cancel'))).toHaveLength(4)
    expect(w.reads.filter((p) => p.includes('/git/ref/heads/'))).toHaveLength(4)
  })

  it('T14 a low API budget at the start, or at the cancel loop (the Queue gate reserve), makes no cancel', async () => {
    const w = incidentA()
    w.rate = [150]
    expect((await sweep(w, A_3466)).counters.aborted).toMatch(/quota/)
    const w2 = incidentA()
    w2.rate = [4000, 180]
    const r2 = await sweep(w2, A_3466)
    expect(w2.posts).toEqual([])
    expect(r2.counters.aborted).toMatch(/quota/)
  })

  it('R1-B3 the GraphQL bucket is checked too: a drained GraphQL budget aborts (the sweep and the Queue gate both read the queue through it)', async () => {
    const w = incidentA()
    w.gqlRate = 50
    const r = await sweep(w, A_3466)
    expect(w.posts).toEqual([])
    expect(r.counters.aborted).toMatch(/quota/)
  })

  it('R1-B3 the cancel budget scales with the live groups that can sweep at once: 300 calls left is enough for 2 groups, not for 5', async () => {
    // Failure caught: every follower's sweeper passed the same balance check alone and together they spent into the Queue gate's reserve.
    const two = incidentA()
    two.rate = [4000, 300]
    await sweep(two, A_3466)
    expect(two.posts).toHaveLength(4)
    const five = incidentA()
    five.rate = [4000, 300]
    for (let i = 0; i < 3; i++) five.entries.push(entry(`MQE_x${i}`, 3600 + i, h(`fee${i}`), A_3445_NEW))
    const r = await sweep(five, A_3466)
    expect(five.posts).toEqual([])
    expect(r.counters.aborted).toMatch(/quota/)
  })

  it('R2-B1 the proofs are not started when the balance cannot cover every live group\'s discovery plus the Queue gate reserve', async () => {
    // Failure caught: N follower sweepers each saw the same 200+ calls, each spent its proof reads, and together they spent into the gate's reserve.
    const w = incidentA()
    w.rate = [4000, 160]
    const r = await sweep(w, A_3466)
    expect(r.counters.aborted).toMatch(/quota.*proofs/)
    expect(w.reads.filter((p) => /\/commits\/[0-9a-f]+$|\/compare\//.test(p))).toEqual([])
    expect(w.posts).toEqual([])
    const dry = incidentA()
    dry.rate = [4000, 160]
    await sweep(dry, A_3466, { QUEUE_SWEEP: 'dry' })
    expect(dry.reads.filter((p) => /\/commits\/[0-9a-f]+$|\/compare\//.test(p))).toEqual([])
  })

  it('R2-B2 each gh call is capped at the time left before the deadline, and none is made once it is spent', async () => {
    // Failure caught: every call got a fresh 30 s, so a revalidation started just before the deadline ran minutes past it into the job kill.
    const w = incidentA()
    const gh = fakeGh(w)
    let t = 0
    const asked: number[] = []
    const runGh = (args: string[], timeoutMs?: number) => {
      asked.push(timeoutMs as number)
      const res = gh(args)
      t = DEADLINE_MS - 5000
      return res
    }
    await sweep(w, A_3466, {}, { now: () => t, runGh })
    expect(asked[0]).toBe(GH_CALL_TIMEOUT_MS)
    expect(asked.slice(1).every((ms) => ms === 5000)).toBe(true)
    const spent = incidentA()
    const r = await sweep(spent, A_3466, {}, { now: (() => { const ticks = [0]; return () => ticks[0]++ === 0 ? 0 : DEADLINE_MS })() })
    expect(spent.reads).toEqual([])
    expect(r.calls).toBe(0)
  })

  it('R2-B2 a deadline that passes during the last revalidation read stops before the POST (and is not counted as a refused cancel)', async () => {
    const w = incidentA()
    let t = 0
    w.onRead = (p) => { if (p.includes('/git/ref/heads/')) t = DEADLINE_MS + 1 }
    const r = await sweep(w, A_3466, {}, { now: () => t })
    expect(w.posts).toEqual([])
    expect(r.counters.cancelRefused).toBe(0)
    expect(r.counters.aborted).toMatch(/deadline/)
  })

  it('R3-B1 the start floor scales with the live groups before any core discovery read: 210 calls pass one sweeper, not five', async () => {
    // Failure caught: five followers each started at the flat 200, spent ~12 listing calls, and left the Queue gate under its reserve
    // before any of them reached a later check (a sweeper with nothing to cancel never reached one).
    const five = incidentA()
    five.rate = [210]
    for (let i = 0; i < 3; i++) five.entries.push(entry(`MQE_x${i}`, 3600 + i, h(`fee${i}`), A_3445_NEW))
    const r = await sweep(five, A_3466)
    expect(r.counters.aborted).toMatch(/quota.*discovery/)
    expect(five.reads.filter((p) => p !== 'rate_limit')).toEqual([])
    expect(five.posts).toEqual([])
    const two = incidentA()
    two.rate = [210]
    const r2 = await sweep(two, A_3466)
    expect(r2.counters.aborted ?? '').not.toMatch(/discovery/)
    expect(two.reads.some((p) => p.includes('/actions/runs/'))).toBe(true)
  })

  it('R3-F1 a deadline reached before a budget re-read is reported as the deadline, not as an unreadable budget', async () => {
    // Failure caught: the spent-deadline throw looked like a failed rate read: `unreadable` + the "broken sweeper" warning on a normal slow sweep.
    const w = incidentA()
    let t = 0
    w.onRead = (p) => { if (/\/compare\//.test(p)) t = DEADLINE_MS + 1 }
    const r = await sweep(w, A_3466, {}, { now: () => t })
    expect(r.counters.aborted).toMatch(/^deadline/)
    expect(r.counters.unreadable).toBe(0)
    expect(r.log.filter((l) => l.startsWith('::warning::'))).toEqual([])
    expect(w.posts).toEqual([])
  })

  it('R3-F1 no POST is sent with under MIN_POST_MS left, and a POST the deadline kills is not a refused cancel', async () => {
    // Failure caught: a POST killed by the deadline fell into the refusal path: cancelRefused + a warning for a cancel whose outcome is unknown.
    const near = incidentA()
    let t = 0
    near.onRead = (p) => { if (p.includes('/git/ref/heads/')) t = DEADLINE_MS - (MIN_POST_MS - 1) }
    await sweep(near, A_3466, {}, { now: () => t })
    expect(near.posts).toEqual([])

    const w = incidentA()
    let t2 = 0
    const gh = fakeGh(w)
    const runGh = (args: string[]) => {
      if (args[1] === '--method') { t2 = DEADLINE_MS + 1; return { ok: false, out: '', err: 'spawnSync gh ETIMEDOUT' } }
      return gh(args)
    }
    w.onRead = (p) => { if (p.includes('/git/ref/heads/')) t2 = DEADLINE_MS - MIN_POST_MS - 1000 }
    const r = await sweep(w, A_3466, {}, { now: () => t2, runGh })
    expect(r.posts).toHaveLength(1)
    expect(r.counters.cancelRefused).toBe(0)
    expect(r.counters.aborted).toMatch(/deadline/)
    expect(r.log.filter((l) => l.startsWith('::warning::'))).toEqual([])
  })

  it('R4-B1 a sweeper whose own group is already replaced exits on the first queue read, before any core discovery read', async () => {
    // Failure caught: superseded sweepers started beside live ones spent ~12 core calls each before the anchor check sent them away.
    const w = incidentA()
    w.entries[0] = entry('MQE_3466', 3466, h('replaced'), MAIN_TIP, { enqueuedAt: '2026-12-10T11:28:15Z' })
    const r = await sweep(w, A_3466)
    expect(r.counters.selfSuperseded).toBe(true)
    expect(r.counters.aborted).toMatch(/self-superseded/)
    expect(w.reads.filter((p) => p !== 'rate_limit')).toEqual([])
  })

  it('R4-F1 a deadline that ends a revalidation read, a proof read or the timeline read is the deadline: nothing unreadable, no warning', async () => {
    // Failure caught: the capped call's failure was counted unreadable and warned, so a normal slow sweep looked like a broken sweeper.
    const quiet = (r: { counters: { unreadable: number; aborted: string | null }; log: string[] }) => {
      expect(r.counters.aborted).toMatch(/deadline/)
      expect(r.counters.unreadable).toBe(0)
      expect(r.log.filter((l) => l.startsWith('::warning::'))).toEqual([])
    }
    const reval = incidentA()
    let t1 = 0
    reval.onRead = (p) => { if (p.endsWith('/actions/runs/48535718515')) t1 = DEADLINE_MS + 1 }
    const r1 = await sweep(reval, A_3466, {}, { now: () => t1 })
    quiet(r1)
    expect(reval.posts).toEqual([])

    const proof = incidentA()
    let t2 = 0
    proof.onRead = (p) => { if (p.endsWith(`/commits/${A_OLD}`)) t2 = DEADLINE_MS + 1 }
    quiet(await sweep(proof, A_3466, {}, { now: () => t2 }))

    const tl = incidentA()
    let t3 = 0
    const gh = fakeGh(tl)
    const runGh = (args: string[]) => (args.some((a) => a.includes('timelineItems')) ? ((t3 = DEADLINE_MS + 1), { ok: false, out: '', err: 'spawnSync gh ETIMEDOUT' }) : gh(args))
    quiet(await sweep(tl, A_3466, {}, { now: () => t3, runGh }))
  })

  it('R1-S1 with two proven old groups and the default limit, dry says would-cancel for exactly what `on` cancels and labels the rest beyond-limit', async () => {
    const two = () => {
      const w = incidentA()
      const OLD2 = h('beef0009')
      w.runs.push(run(48535718600, 3466, A_3465, OLD2, '2026-12-10T11:30:00Z'))
      w.commit[OLD2] = '2026-12-10T11:28:15Z'
      w.compare[OLD2] = 'diverged'
      return w
    }
    const dryW = two()
    const dry = await sweep(dryW, A_3466, { QUEUE_SWEEP: 'dry' })
    const onW = two()
    await sweep(onW, A_3466)
    const would = dry.log.filter((l: string) => l.startsWith('would-cancel')).map((l: string) => Number(/^would-cancel (\d+):/.exec(l)![1]))
    expect(dryW.posts).toEqual([])
    expect(would.sort()).toEqual([...onW.posts].sort())
    expect(dry.counters.wouldCancel).toBe(4)
    expect(dry.counters.beyondLimit).toBe(1)
  })

  it('R1-B4 every gh call has a timeout (a hung gh must not outlive the internal deadline), and a timed-out call is a failed read', () => {
    const seen: Row[] = []
    const hung = (_cmd: string, _args: string[], opts: Row) => { seen.push(opts); return { status: null, stdout: '', stderr: '', error: new Error('spawnSync gh ETIMEDOUT') } }
    const res = spawnGh(['api', 'rate_limit'], GH_CALL_TIMEOUT_MS, hung)
    expect(seen[0].timeout).toBe(GH_CALL_TIMEOUT_MS)
    expect(res.ok).toBe(false)
  })

  it('T14 QUEUE_SWEEP_LIMIT caps distinct group shas: unset = 1, 2 = both, 99 = at most 10', async () => {
    const two = () => {
      const w = incidentA()
      const OLD2 = h('beef0009')
      w.runs.push(run(48535718600, 3466, A_3465, OLD2, '2026-12-10T11:30:00Z'))
      w.commit[OLD2] = '2026-12-10T11:28:15Z'
      w.compare[OLD2] = 'diverged'
      return w
    }
    const w1 = two()
    const r1 = await sweep(w1, A_3466)
    expect(w1.posts).toHaveLength(4)
    expect(r1.counters.beyondLimit).toBe(1)
    const w2 = two()
    await sweep(w2, A_3466, { QUEUE_SWEEP_LIMIT: '2' })
    expect(w2.posts).toHaveLength(5)
    expect(parseLimit('99')).toBe(10)
    expect(parseLimit('')).toBe(1)
    expect(parseLimit('0')).toBe(1)
    expect(parseLimit('x')).toBe(1)
  })

  it('T14 target mode (`dry` + <run_id>:<attempt>): with two eligible followers only the selected run is cancelled; the other is would-cancel', async () => {
    const w = incidentA()
    const r = await sweep(w, A_3466, { QUEUE_SWEEP: 'dry', QUEUE_SWEEP_TARGET: '48535718514:1' })
    expect(w.posts).toEqual([48535718514])
    expect(r.counters.wouldCancel).toBe(3)
    expect(r.counters.cancelAccepted).toBe(1)
  })

  it.each([['a run that is not among the candidates', '999:1'], ['the right run on another attempt', '48535718514:2'], ['a malformed target', 'abc']])(
    'T14 target %s => no cancel (a typo must not widen the trial)',
    async (_label, target) => {
      const w = incidentA()
      await sweep(w, A_3466, { QUEUE_SWEEP: 'dry', QUEUE_SWEEP_TARGET: target })
      expect(w.posts).toEqual([])
    },
  )

  it('the target is ignored under `on` (broad mode is a separate go) and parsed strictly', async () => {
    const w = incidentA()
    await sweep(w, A_3466, { QUEUE_SWEEP: 'on', QUEUE_SWEEP_TARGET: '48535718514:1' })
    expect(w.posts).toHaveLength(4)
    expect(parseTarget('12:3')).toEqual({ runId: 12, attempt: 3 })
    expect(parseTarget('0:1')).toBeNull()
    expect(parseTarget('12:3 ')).toEqual({ runId: 12, attempt: 3 })
    expect(parseTarget('12')).toBeNull()
  })

  it('polling asks one runs?head_sha= list per sha per round and stops after POLL_MAX rounds when a cancel never lands', async () => {
    const w = incidentA()
    w.onPost = () => {}
    const r = await sweep(w, A_3466)
    expect(r.counters.cancelPendingAtDeadline).toBe(4)
    expect(w.reads.filter((p) => p.includes('runs?head_sha='))).toHaveLength(POLL_MAX)
  })
})
