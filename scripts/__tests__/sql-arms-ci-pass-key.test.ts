import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TRUST_FILES, firstDigest, findPass, memoApi, passDigest } from '../sql-arms-ci-pass-key.mjs'

// The CI pass lookup (scripts/sql-arms-ci-pass-key.mjs). A shard is skipped on a hit, so the digest must move with every
// dependency byte and nothing else, any doubt must yield no skip, and a hit must rest only on GitHub's record of a real run.

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function repo(files: Record<string, string>) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pass-key-'))
  dirs.push(root)
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, p)), { recursive: true })
    writeFileSync(path.join(root, p), body)
  }
  return { root, tracked: Object.keys(files) }
}

const base = {
  'supabase/migrations/20260101000000_a.sql': 'select 1;',
  'scripts/sql-arms/x.mjs': 'export default {}',
  'app/page.tsx': 'export default 1',
}

describe('passDigest', () => {
  it('is a 64-hex digest over the dependency files only', () => {
    const r = repo(base)
    const d = passDigest({ ...r, node: 'v24.0.0' })
    expect(d).toMatchObject({ digest: expect.stringMatching(/^[0-9a-f]{64}$/), files: 2 })
  })

  it('moves with a dependency byte, the Node version or a new dependency file — not with an app file', () => {
    const d0 = passDigest({ ...repo(base), node: 'v24.0.0' }).digest
    expect(passDigest({ ...repo({ ...base, 'app/page.tsx': 'changed' }), node: 'v24.0.0' }).digest).toBe(d0)
    expect(passDigest({ ...repo({ ...base, 'scripts/sql-arms/x.mjs': 'export default { a: 1 }' }), node: 'v24.0.0' }).digest).not.toBe(d0)
    expect(passDigest({ ...repo(base), node: 'v24.1.0' }).digest).not.toBe(d0)
    expect(passDigest({ ...repo({ ...base, 'scripts/sql-arms/y.mjs': '' }), node: 'v24.0.0' }).digest).not.toBe(d0)
  })

  it('ignores the order git lists files in', () => {
    const r = repo(base)
    expect(passDigest({ ...r, tracked: [...r.tracked].reverse(), node: 'v' }).digest).toBe(passDigest({ ...r, node: 'v' }).digest)
  })

  it('fails closed: no dependency file, or one that is listed but missing, gives no key', () => {
    expect(passDigest({ ...repo({ 'app/page.tsx': '' }), node: 'v' })).toEqual({ digest: '', why: expect.stringContaining('no tracked file') })
    const r = repo(base)
    expect(passDigest({ ...r, tracked: [...r.tracked, 'supabase/migrations/gone.sql'], node: 'v' })).toEqual({ digest: '', why: expect.stringContaining('missing') })
  })
})

describe('firstDigest', () => {
  const d1 = 'a'.repeat(64), d2 = 'b'.repeat(64)
  it('reads the first digest line only (a later forged line cannot win)', () => {
    expect(firstDigest(`2026-10-19T00:00:00Z sql-arms-ci-pass-key: digest ${d1} (3 files)\n... sql-arms-ci-pass-key: digest ${d2}`)).toBe(d1)
    expect(firstDigest('no line here')).toBeNull()
  })
})

describe('findPass', () => {
  const D = 'c'.repeat(64)
  const blob = (n: number) => String(n).repeat(40).slice(0, 40)
  const blobs = Object.fromEntries(TRUST_FILES.map((f, i) => [f, blob(i + 1)]))
  const HEAD = 'd'.repeat(40)
  const base = { digest: D, pr: 7, shard: 2, shards: 3, runner: 'ubicloud-standard-2-ubuntu-2404', branch: 'agent/x', blobs }
  const goodJob = {
    id: 99, name: 'SQL arms (shard 2/3)', conclusion: 'success', labels: ['ubicloud-standard-2-ubuntu-2404'],
    steps: [{ name: 'SQL arms pass lookup', conclusion: 'success' }, { name: "SQL arms (this shard's specs, frozen proofs skipped when unchanged)", conclusion: 'success' }],
  }
  const goodRun = { id: 5, path: '.github/workflows/migration-replay.yml', event: 'pull_request', pull_requests: [{ number: 7 }], head_sha: HEAD }
  function world(over: { run?: object, job?: object, log?: string, contents?: Record<string, string>, fail?: string } = {}) {
    const calls: string[] = []
    const api = async (p: string) => {
      calls.push(p)
      if (over.fail && p.includes(over.fail)) throw new Error('HTTP 500')
      if (p.startsWith('/actions/workflows/')) return { workflow_runs: [{ ...goodRun, ...over.run }] }
      if (p.startsWith('/actions/runs/')) return { total_count: 1, jobs: [{ ...goodJob, ...over.job }] }
      if (p.endsWith('/logs')) return over.log ?? `x sql-arms-ci-pass-key: digest ${D} (9 files)\n`
      if (p.startsWith('/contents/')) {
        const file = p.slice('/contents/'.length, p.indexOf('?ref='))
        return { sha: over.contents?.[file] ?? blobs[file] }
      }
      throw new Error(`unexpected ${p}`)
    }
    return { api, calls }
  }

  it('hits on an earlier green, really-run job of this shard with the same digest and trust files', async () => {
    const { api, calls } = world()
    const r = await findPass({ ...base, api })
    expect(r).toEqual({ hit: true, proof: expect.stringContaining('run 5 job 99') })
    expect(calls[0]).toContain('branch=agent%2Fx')
    expect(calls.some((c) => c === `/contents/.github/workflows/migration-replay.yml?ref=${HEAD}`)).toBe(true)
  })

  it.each([
    ['another digest first in the log (a forged later line does not count)', { log: `sql-arms-ci-pass-key: digest ${'e'.repeat(64)}\nsql-arms-ci-pass-key: digest ${D}` }],
    ['a job that skipped instead of running the arms', { job: { steps: [{ name: 'Skipped — this shard already passed on identical inputs', conclusion: 'success' }, { name: "SQL arms (this shard's specs, nothing skipped)", conclusion: 'skipped' }] } }],
    ['a red job', { job: { conclusion: 'failure' } }],
    ['another shard', { job: { name: 'SQL arms (shard 1/3)' } }],
    ['another runner', { job: { labels: ['ubuntu-latest'] } }],
    ['another PR', { run: { pull_requests: [{ number: 8 }] } }],
    ['another workflow', { run: { path: '.github/workflows/checks.yml' } }],
    ['a head whose workflow differed (a reverted fake-green commit)', { contents: { '.github/workflows/migration-replay.yml': 'f'.repeat(40) } }],
    ['a head whose key script differed', { contents: { 'scripts/sql-arms-ci-pass-key.mjs': 'f'.repeat(40) } }],
    ['a head whose dependency list differed', { contents: { 'scripts/lib/sql-arms-deps.mjs': 'f'.repeat(40) } }],
  ])('misses on %s', async (_label, over) => {
    const { api } = world(over)
    expect(await findPass({ ...base, api })).toMatchObject({ hit: false })
  })

  it('with fullOnly, a proof that frozen-skipped is not enough; a full-run proof is', async () => {
    const { api } = world() // goodJob ran the frozen-skip step
    expect(await findPass({ ...base, fullOnly: true, api })).toMatchObject({ hit: false })
    const full = world({ job: { steps: [{ name: "SQL arms (this shard's specs, nothing skipped)", conclusion: 'success' }] } })
    expect(await findPass({ ...base, fullOnly: true, api: full.api })).toMatchObject({ hit: true })
    expect(await findPass({ ...base, api: full.api })).toMatchObject({ hit: true }) // a full run also proves a frozen-skip request
  })

  // T5: a failing execution on the same inputs revokes the pass, whatever came before or after it. Real shapes (run
  // 39284667167, gh api .../jobs?filter=all): a cancelled shard job is {conclusion:'cancelled', run_attempt:1, labels:[runner],
  // steps:[... {name:"SQL arms (this shard's specs, frozen proofs skipped when unchanged)", conclusion:'cancelled'},
  // {name:"SQL arms (this shard's specs, nothing skipped)", conclusion:'skipped'} ...]}; a timed_out job looks the same with
  // job conclusion 'timed_out'. Several runs / attempts per world here: runs[] newest first, jobs by run id.
  describe('a failing execution on the same digest revokes the pass', () => {
    const ARMS = "SQL arms (this shard's specs, frozen proofs skipped when unchanged)"
    const FULL = "SQL arms (this shard's specs, nothing skipped)"
    const job = (id: number, conclusion: string, armsStep: string, extra: object = {}) => ({
      id, name: 'SQL arms (shard 2/3)', conclusion, run_attempt: 1, labels: ['ubicloud-standard-2-ubuntu-2404'],
      steps: [{ name: 'SQL arms pass lookup', conclusion: 'success' }, { name: ARMS, conclusion: armsStep }, { name: FULL, conclusion: 'skipped' }],
      ...extra,
    })
    const green = (id: number) => job(id, 'success', 'success')
    const run = (id: number) => ({ ...goodRun, id })
    function multi(runs: { id: number, jobs: object[] }[], logs: Record<number, string> = {}, counts: Record<number, unknown> = {}) {
      const calls: string[] = []
      const api = async (p: string) => {
        calls.push(p)
        if (p.startsWith('/actions/workflows/')) return { workflow_runs: runs.map((r) => run(r.id)) }
        const j = p.match(/^\/actions\/runs\/(\d+)\/jobs\?filter=all/)
        if (j) { const jobs = runs.find((r) => r.id === Number(j[1]))?.jobs ?? []; return { ...(Number(j[1]) in counts ? (counts[Number(j[1])] === undefined ? {} : { total_count: counts[Number(j[1])] }) : { total_count: jobs.length }), jobs } }
        const l = p.match(/^\/actions\/jobs\/(\d+)\/logs$/)
        if (l) return logs[Number(l[1])] ?? `x sql-arms-ci-pass-key: digest ${D} (9 files)\n`
        if (p.startsWith('/contents/')) return { sha: blobs[p.slice('/contents/'.length, p.indexOf('?ref='))] }
        throw new Error(`unexpected ${p}`)
      }
      return { api, calls }
    }
    const other = `x sql-arms-ci-pass-key: digest ${'e'.repeat(64)} (9 files)\n`

    it('a green run, then a later run that failed on the same digest ⇒ miss (the failure is not papered over)', async () => {
      const { api } = multi([{ id: 6, jobs: [job(60, 'failure', 'failure', { run_attempt: 2 })] }, { id: 5, jobs: [green(50)] }])
      expect(await findPass({ ...base, api })).toEqual({ hit: false, why: 'run 6 attempt 2 failed on this digest' })
    })

    it('a timed_out job whose arms step shows cancelled ⇒ miss', async () => {
      const { api } = multi([{ id: 6, jobs: [job(60, 'timed_out', 'cancelled')] }, { id: 5, jobs: [green(50)] }])
      expect(await findPass({ ...base, api })).toMatchObject({ hit: false, why: expect.stringContaining('run 6 attempt 1 failed') })
    })

    it('a job cancelled by cancel-in-progress after its runner step failed ⇒ miss', async () => {
      const { api } = multi([{ id: 6, jobs: [job(60, 'cancelled', 'failure')] }, { id: 5, jobs: [green(50)] }])
      expect(await findPass({ ...base, api })).toMatchObject({ hit: false, why: expect.stringContaining('failed on this digest') })
    })

    it('a failure of the full-run step counts too', async () => {
      const failedFull = job(60, 'cancelled', 'skipped', { steps: [{ name: FULL, conclusion: 'failure' }] })
      const { api } = multi([{ id: 6, jobs: [failedFull] }, { id: 5, jobs: [green(50)] }])
      expect(await findPass({ ...base, api })).toMatchObject({ hit: false })
    })

    it('failure first, then success — including a cross-run rerun (run 10 attempt 2 fails after run 11 passed) ⇒ miss', async () => {
      const a = multi([{ id: 5, jobs: [job(50, 'failure', 'failure')] }, { id: 4, jobs: [green(40)] }])
      expect(await findPass({ ...base, api: a.api })).toMatchObject({ hit: false })
      // run 11 attempt 1 passed; run 10 attempt 2 (executed after it) failed. Listed newest-by-number first.
      const b = multi([{ id: 11, jobs: [green(110)] }, { id: 10, jobs: [job(101, 'failure', 'failure', { run_attempt: 2 }), green(100)] }])
      expect(await findPass({ ...base, api: b.api })).toEqual({ hit: false, why: 'run 10 attempt 2 failed on this digest' })
    })

    it('revokes without the trust-file or runner-label checks (fail closed)', async () => {
      const wrongLabel = job(60, 'failure', 'failure', { labels: ['ubuntu-latest'] })
      const { api, calls } = multi([{ id: 6, jobs: [wrongLabel] }, { id: 5, jobs: [green(50)] }])
      expect(await findPass({ ...base, api })).toMatchObject({ hit: false })
      expect(calls.some((c) => c.startsWith('/contents/'))).toBe(false)
    })

    it('a failure on a DIFFERENT digest does not revoke', async () => {
      const { api } = multi([{ id: 6, jobs: [job(60, 'failure', 'failure')] }, { id: 5, jobs: [green(50)] }], { 60: other })
      expect(await findPass({ ...base, api })).toMatchObject({ hit: true, proof: expect.stringContaining('run 5 job 50') })
    })

    it('a failed job with no digest line (died before the key step) is ignored', async () => {
      const { api } = multi([{ id: 6, jobs: [job(60, 'failure', 'skipped')] }, { id: 5, jobs: [green(50)] }], { 60: 'Error: runner lost\n' })
      expect(await findPass({ ...base, api })).toMatchObject({ hit: true })
    })

    it('a same-digest job cancelled or skipped with no failed runner step is ignored (superseded, not red)', async () => {
      const { api } = multi([
        { id: 7, jobs: [job(70, 'cancelled', 'cancelled')] },
        { id: 6, jobs: [job(60, 'skipped', 'skipped')] },
        { id: 5, jobs: [green(50)] },
      ])
      expect(await findPass({ ...base, api })).toMatchObject({ hit: true })
    })

    it('a failing job of ANOTHER shard does not revoke', async () => {
      const { api } = multi([{ id: 6, jobs: [job(60, 'failure', 'failure', { name: 'SQL arms (shard 1/3)' })] }, { id: 5, jobs: [green(50)] }])
      expect(await findPass({ ...base, api })).toMatchObject({ hit: true })
    })

    it('with fullOnly a frozen-skip success still does not count, even with an unrelated failure on another digest', async () => {
      const { api } = multi([{ id: 6, jobs: [job(60, 'failure', 'failure')] }, { id: 5, jobs: [green(50)] }], { 60: other })
      expect(await findPass({ ...base, fullOnly: true, api })).toMatchObject({ hit: false })
    })

    it('a jobs page that is not the whole listing (total_count above the jobs returned) ⇒ miss, even though a green job is visible', async () => {
      // 100 jobs fit on page 1 (a green one among them); the same-digest failure would be on page 2 of 101
      const page1 = [green(50), ...Array.from({ length: 99 }, (_, i) => ({ ...job(200 + i, 'success', 'success'), name: 'SQL arms (shard 1/3)' }))]
      const { api } = multi([{ id: 5, jobs: page1 }], {}, { 5: 101 })
      expect(await findPass({ ...base, api })).toEqual({ hit: false, why: 'run 5 jobs listing incomplete' })
    })

    it.each([[undefined], [null], ['101'], [1.5], [-1], [0]])('a missing, non-integer or mismatching total_count (%s) ⇒ miss', async (bad) => {
      const { api } = multi([{ id: 5, jobs: [green(50)] }], {}, { 5: bad })
      expect(await findPass({ ...base, api })).toEqual({ hit: false, why: 'run 5 jobs listing incomplete' })
    })

    it('control: a complete listing (total_count equals the jobs returned) still hits', async () => {
      const { api } = multi([{ id: 5, jobs: [green(50)] }])
      expect(await findPass({ ...base, api })).toMatchObject({ hit: true })
    })

    it('fetches each job log at most once', async () => {
      const { api, calls } = multi([
        { id: 6, jobs: [job(60, 'failure', 'failure'), job(61, 'failure', 'failure')] },
        { id: 5, jobs: [green(50)] },
      ], { 60: other, 61: other })
      expect(await findPass({ ...base, api })).toMatchObject({ hit: true })
      const logs = calls.filter((c) => c.endsWith('/logs'))
      expect(new Set(logs).size).toBe(logs.length)
      expect(logs).toHaveLength(3) // two failed candidates + the green proof
    })
  })

  it('misses without a digest, a PR number, a branch or local blobs — before any API call', async () => {
    for (const bad of [{ digest: '' }, { pr: NaN }, { branch: '' }, { blobs: {} }]) {
      const { api, calls } = world()
      expect(await findPass({ ...base, ...bad, api })).toMatchObject({ hit: false })
      expect(calls).toEqual([])
    }
  })

  // Failure caught: every shard re-listing the same runs and jobs (8 shards x ~11 requests) would blow the lookup job's timeout.
  it('a multi-shard lookup over memoApi lists the runs and each run\'s jobs once, with unchanged per-shard verdicts', async () => {
    const jobFor = (id: number, shard: number, conclusion: string, armsStep: string) => ({
      id, name: `SQL arms (shard ${shard}/3)`, conclusion, run_attempt: 1, labels: ['ubicloud-standard-2-ubuntu-2404'],
      steps: [{ name: "SQL arms (this shard's specs, frozen proofs skipped when unchanged)", conclusion: armsStep }],
    })
    const runs = [{ ...goodRun, id: 6 }, { ...goodRun, id: 5 }]
    const jobsByRun: Record<number, object[]> = {
      6: [jobFor(61, 1, 'failure', 'failure'), jobFor(62, 2, 'success', 'success')],
      5: [jobFor(51, 1, 'success', 'success'), jobFor(52, 2, 'success', 'success'), jobFor(53, 3, 'success', 'success')],
    }
    const calls: string[] = []
    const raw = async (p: string) => {
      calls.push(p)
      if (p.startsWith('/actions/workflows/')) return { workflow_runs: runs }
      const m = p.match(/^\/actions\/runs\/(\d+)\/jobs/)
      if (m) return { total_count: jobsByRun[Number(m[1])].length, jobs: jobsByRun[Number(m[1])] }
      if (p.endsWith('/logs')) return `x sql-arms-ci-pass-key: digest ${D} (9 files)\n`
      if (p.startsWith('/contents/')) return { sha: blobs[p.slice('/contents/'.length, p.indexOf('?ref='))] }
      throw new Error(`unexpected ${p}`)
    }
    const api = memoApi(raw)
    const verdicts = []
    for (const shard of [1, 2, 3]) verdicts.push(await findPass({ ...base, shard, api }))
    // shard 1 failed on this digest (revoked, though run 5 was green); shards 2 and 3 hit on their own green jobs
    expect(verdicts[0]).toEqual({ hit: false, why: 'run 6 attempt 1 failed on this digest' })
    expect(verdicts[1]).toMatchObject({ hit: true, proof: expect.stringContaining('run 6 job 62') })
    expect(verdicts[2]).toMatchObject({ hit: true, proof: expect.stringContaining('run 5 job 53') })
    expect(calls.filter((c) => c.startsWith('/actions/workflows/'))).toHaveLength(1)
    expect(calls.filter((c) => c.startsWith('/actions/runs/'))).toHaveLength(2) // once per run, not once per shard
    expect(new Set(calls).size).toBe(calls.length) // nothing at all fetched twice
  })

  it('an API error propagates (the CLI turns it into a miss)', async () => {
    const { api } = world({ fail: '/logs' })
    await expect(findPass({ ...base, api })).rejects.toThrow(/HTTP 500/)
  })
})
