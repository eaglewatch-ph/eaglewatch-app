// selectLatestRunPerCheck: the gate's own pick of ONE run per check name, made
// from every run on the head SHA instead of trusting `gh pr checks`' dedupe.
// The incident and the rule are written up at the function in
// scripts/lib/expected-checks.mjs (PR #1247, ae35c1a0, "SQL arms").
import { describe, it, expect } from 'vitest'
import { bucketForRun, selectLatestRunPerCheck, selectLatestStatusPerContext } from '../lib/expected-checks.mjs'
import { classifyCheckRunsRead, classifyStatusesRead, checkRunsArgs, statusesArgs } from '../lib/checks-read.mjs'

const HEAD = 'ae35c1a005871ccebbd7e9ed21473d04043edbed'
const OLD = '0'.repeat(40)

const run = (over: Record<string, unknown>) => ({
  id: 1,
  name: 'SQL arms',
  head_sha: HEAD,
  status: 'completed',
  conclusion: 'success',
  started_at: '2026-09-30T08:28:59Z',
  completed_at: '2026-09-30T08:31:27Z',
  details_url: 'https://github.com/o/r/actions/runs/1/job/1',
  ...over,
})

// The real #1247 pair, skipped listed first (the one gh handed back).
const DRAFT_SKIP = run({
  id: 900, // higher id than the pass: id must not be what saves us
  conclusion: 'skipped',
  completed_at: '2026-09-30T08:28:50Z',
  details_url: 'https://github.com/o/r/actions/runs/99362578153/job/101',
})
const READY_PASS = run({
  id: 5,
  conclusion: 'success',
  completed_at: '2026-09-30T08:31:27Z',
  details_url: 'https://github.com/o/r/actions/runs/99362608684/job/202',
})

describe('selectLatestRunPerCheck', () => {
  it('#1247: identical started_at, the later-completed success beats the earlier skip (either input order)', () => {
    for (const runs of [[DRAFT_SKIP, READY_PASS], [READY_PASS, DRAFT_SKIP]]) {
      expect(selectLatestRunPerCheck(runs, HEAD)).toEqual([
        {
          name: 'SQL arms',
          bucket: 'pass',
          state: 'SUCCESS',
          link: 'https://github.com/o/r/actions/runs/99362608684/job/202',
        },
      ])
    }
  })

  it('is not decided by started_at alone: a later completion wins even from an earlier start', () => {
    const early = run({ id: 1, started_at: '2026-09-30T08:00:00Z', completed_at: '2026-09-30T09:00:00Z' })
    const late = run({ id: 2, conclusion: 'failure', started_at: '2026-09-30T08:10:00Z', completed_at: '2026-09-30T08:20:00Z' })
    expect(selectLatestRunPerCheck([early, late], HEAD)[0].bucket).toBe('pass')
  })

  it('a later failing re-run beats an earlier pass', () => {
    const pass = run({ id: 1, completed_at: '2026-09-30T08:10:00Z' })
    const fail = run({ id: 2, conclusion: 'failure', started_at: '2026-09-30T08:30:00Z', completed_at: '2026-09-30T08:40:00Z' })
    expect(selectLatestRunPerCheck([pass, fail], HEAD)[0]).toMatchObject({ bucket: 'fail', state: 'FAILURE' })
  })

  it('a newer in-progress run beats the older completed pass: pending', () => {
    const pass = run({ id: 1, started_at: '2026-09-30T08:00:00Z', completed_at: '2026-09-30T08:10:00Z' })
    const rerun = run({ id: 2, status: 'in_progress', conclusion: null, started_at: '2026-09-30T08:20:00Z', completed_at: null })
    expect(selectLatestRunPerCheck([pass, rerun], HEAD)[0]).toMatchObject({ bucket: 'pending', state: 'IN_PROGRESS' })
  })

  it('a queued run with no started_at yet is the newest word: pending', () => {
    const queued = run({ id: 2, status: 'queued', conclusion: null, started_at: null, completed_at: null })
    expect(selectLatestRunPerCheck([READY_PASS, queued], HEAD)[0]).toMatchObject({ bucket: 'pending', state: 'QUEUED' })
  })

  it('a stale in-progress record that started BEFORE the latest completed run is ignored', () => {
    const zombie = run({ id: 1, status: 'in_progress', conclusion: null, started_at: '2026-09-30T07:00:00Z', completed_at: null })
    expect(selectLatestRunPerCheck([zombie, READY_PASS], HEAD)[0].bucket).toBe('pass')
  })

  it('ignores runs for any other SHA, even a newer pass', () => {
    const oldGreen = run({ id: 9, head_sha: OLD, completed_at: '2026-09-30T09:59:00Z' })
    const mine = run({ id: 10, conclusion: 'failure' })
    expect(selectLatestRunPerCheck([oldGreen, mine], HEAD)[0].bucket).toBe('fail')
    expect(selectLatestRunPerCheck([oldGreen], HEAD)).toEqual([])
  })

  it('judges each check name on its own', () => {
    const rows = selectLatestRunPerCheck([DRAFT_SKIP, READY_PASS, run({ id: 5, name: 'Static guards', conclusion: 'failure' })], HEAD)
    expect(Object.fromEntries(rows.map((r) => [r.name, r.bucket]))).toEqual({ 'SQL arms': 'pass', 'Static guards': 'fail' })
  })
})

describe('selectLatestRunPerCheck: a skip never shadows a real result', () => {
  const skipLater = run({ id: 7, conclusion: 'skipped', started_at: '2026-09-30T08:50:00Z', completed_at: '2026-09-30T08:50:01Z' })

  it('an earlier failure plus a later skip is still a failure', () => {
    const fail = run({ id: 1, conclusion: 'failure', completed_at: '2026-09-30T08:31:00Z' })
    expect(selectLatestRunPerCheck([fail, skipLater], HEAD)[0]).toMatchObject({ bucket: 'fail' })
  })

  it('an earlier pass plus a later skip is still a pass', () => {
    expect(selectLatestRunPerCheck([READY_PASS, skipLater], HEAD)[0]).toMatchObject({ bucket: 'pass' })
  })

  it('a neutral run is a skip for this purpose', () => {
    const neutral = run({ id: 8, conclusion: 'neutral', completed_at: '2026-09-30T08:55:00Z' })
    expect(selectLatestRunPerCheck([READY_PASS, neutral], HEAD)[0]).toMatchObject({ bucket: 'pass' })
  })

  it('a fail then a later real pass (a re-run) is a pass: latest wins WITHIN the real tier', () => {
    const fail = run({ id: 1, conclusion: 'failure', completed_at: '2026-09-30T08:31:00Z' })
    const pass = run({ id: 2, conclusion: 'success', completed_at: '2026-09-30T08:40:00Z' })
    expect(selectLatestRunPerCheck([fail, pass, skipLater], HEAD)[0]).toMatchObject({ bucket: 'pass' })
  })

  it('only skips: the latest skip is reported as skipping', () => {
    expect(selectLatestRunPerCheck([DRAFT_SKIP], HEAD)[0]).toMatchObject({ bucket: 'skipping' })
  })
})

describe('selectLatestRunPerCheck: a skip can have started_at after completed_at', () => {
  it('an in-progress ready run that started after the skip COMPLETED is pending, not a zombie', () => {
    // Real: the draft skip has started_at 08:28:59 but completed_at 08:28:50.
    const ready = run({ id: 2, status: 'in_progress', conclusion: null, started_at: '2026-09-30T08:28:55Z', completed_at: null })
    expect(selectLatestRunPerCheck([DRAFT_SKIP, ready], HEAD)[0]).toMatchObject({ bucket: 'pending' })
  })
})

describe('selectLatestStatusPerContext (legacy commit statuses, e.g. Vercel)', () => {
  const st = (over: Record<string, unknown>) => ({
    id: 1,
    context: 'Vercel',
    state: 'success',
    created_at: '2026-09-30T08:31:22Z',
    target_url: 'https://vercel.com/x',
    ...over,
  })

  it('takes the latest per context and maps success/pending/failure/error to gh buckets', () => {
    expect(selectLatestStatusPerContext([st({ id: 1, state: 'pending', created_at: '2026-09-30T08:28:48Z' }), st({})])).toEqual([
      { name: 'Vercel', bucket: 'pass', state: 'SUCCESS', link: 'https://vercel.com/x' },
    ])
    const b = (state: string) => selectLatestStatusPerContext([st({ state })])[0].bucket
    expect([b('success'), b('pending'), b('failure'), b('error')]).toEqual(['pass', 'pending', 'fail', 'fail'])
  })

  it('a later pending beats an earlier success (a redeploy), and ties break on id', () => {
    const rows = selectLatestStatusPerContext([st({ id: 1 }), st({ id: 2, state: 'pending' })])
    expect(rows[0].bucket).toBe('pending')
  })

  it('reads NDJSON, and a non-zero exit is unreadable', () => {
    expect(classifyStatusesRead({ ok: true, out: JSON.stringify(st({ state: 'failure' })) }).checks[0]).toMatchObject({ bucket: 'fail' })
    expect(classifyStatusesRead({ ok: false, err: 'HTTP 502' }).verdict).toBe('unreadable')
    expect(statusesArgs(HEAD).join(' ')).toContain(`commits/${HEAD}/statuses?per_page=100`)
  })
})

describe('a malformed run row is unreadable, not silently dropped', () => {
  it('a run without a string name makes the whole read unreadable', () => {
    const read = classifyCheckRunsRead({ ok: true, out: JSON.stringify({ ...READY_PASS, name: null }) }, HEAD)
    expect(read.verdict).toBe('unreadable')
    expect(read.detail).toContain('name')
  })
  it('so does a status without a context', () => {
    expect(classifyStatusesRead({ ok: true, out: JSON.stringify({ state: 'success' }) }).verdict).toBe('unreadable')
  })
})

describe('bucketForRun matches gh\'s buckets', () => {
  it.each([
    ['completed', 'success', 'pass'],
    ['completed', 'skipped', 'skipping'],
    ['completed', 'neutral', 'skipping'],
    ['completed', 'cancelled', 'cancel'],
    ['completed', 'failure', 'fail'],
    ['completed', 'timed_out', 'fail'],
    ['completed', 'action_required', 'fail'],
    ['completed', 'something_new', 'fail'],
    ['in_progress', null, 'pending'],
    ['queued', null, 'pending'],
    ['waiting', null, 'pending'],
  ])('%s/%s -> %s', (status, conclusion, bucket) => {
    expect(bucketForRun({ status, conclusion })).toBe(bucket)
  })
})

describe('classifyCheckRunsRead', () => {
  const lines = (rs: unknown[]) => rs.map((r) => JSON.stringify(r)).join('\n')

  it('reads NDJSON (what gh api --paginate --jq prints) and picks per name', () => {
    const read = classifyCheckRunsRead({ ok: true, out: lines([DRAFT_SKIP, READY_PASS]) }, HEAD)
    expect(read.verdict).toBe('read')
    expect(read.checks).toHaveLength(1)
    expect(read.checks[0]).toMatchObject({ bucket: 'pass' })
  })

  it('an empty list is a real "none"; a non-zero exit or a bad line is "unreadable"', () => {
    expect(classifyCheckRunsRead({ ok: true, out: '' }, HEAD).verdict).toBe('none')
    expect(classifyCheckRunsRead({ ok: false, out: '', err: 'HTTP 502' }, HEAD)).toMatchObject({ verdict: 'unreadable', detail: 'HTTP 502' })
    expect(classifyCheckRunsRead({ ok: true, out: '{oops' }, HEAD).verdict).toBe('unreadable')
  })

  it('asks for filter=all so superseded runs are present to be judged', () => {
    expect(checkRunsArgs(HEAD).join(' ')).toContain(`commits/${HEAD}/check-runs?per_page=100&filter=all`)
  })
})
