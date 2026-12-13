// scripts/lib/ci-unit-shadow.mjs + scripts/ci-unit-shadow-compare.mjs: the nightly check of the affected-unit shadow phase. Two ways it would
// mislead the owner's go / no-go: counting a plan as safe when a test that failed in the full run was not in it (a MISS the numbers hide), and
// counting a pair that proves nothing (a cancelled shard, a plan of another attempt) toward the "150 pairs, 0 misses" bar.
import { describe, expect, it } from 'vitest'
import { SHARDS, TARGET_PAIRS, buildReport, comparePair as comparePairN, mergePairs, reportMarkdown } from '../lib/ci-unit-shadow.mjs'
import { collectPairs as collectPairsN, retainPairs, runsToFetch } from '../ci-unit-shadow-compare.mjs'

// The fixtures below are two-shard runs; the production count (SHARDS, 4 since 2026-12-12) is passed explicitly here
// and exercised once at the end of this file.
const TWO = { shardCount: 2 }
const comparePair = (input: Parameters<typeof comparePairN>[0]) => comparePairN({ ...TWO, ...input })
const collectPairs = (runs: Parameters<typeof collectPairsN>[0], io: Parameters<typeof collectPairsN>[1]) => collectPairsN(runs, { ...TWO, ...io })

const WS = '/home/runner/work/eaglewatch/eaglewatch'
const file = (rel: string, status: 'passed' | 'failed' = 'passed', collect = false) => ({
  name: `${WS}/${rel}`,
  status,
  assertionResults: collect ? [] : [{ status, title: 't' }],
})
// ciOutcome is what the workflow writes into the shard's JSON from the `Run unit tests` step's own outcome (Vitest's JSON reporter does not
// know about an unhandled error or a crashed worker: its rows can all be 'passed' while the step is red)
const shard = (...files: ReturnType<typeof file>[]) => ({ testResults: files, ciOutcome: 'success' })
const redShard = (...files: ReturnType<typeof file>[]) => ({ testResults: files, ciOutcome: 'failure' })
const plan = (mode: 'affected' | 'full', tests: string[], extra = {}) => ({
  plannerVersion: '1-aaaa',
  mode,
  tests,
  counts: mode === 'affected' ? { universe: 3 } : undefined,
  base: 'a',
  head: 'b',
  changed: [],
  why: [],
  meta: { runId: 77, runAttempt: 1, workspace: WS },
  ...extra,
})

describe('comparePair', () => {
  it('MISS: a test that failed in the full run but is not in an affected plan', () => {
    const r = comparePair({
      plan: plan('affected', ['lib/a.test.ts']),
      shards: { 1: shard(file('lib/a.test.ts'), file('app/layout-text.test.ts', 'failed')), 2: shard(file('lib/z.test.ts')) },
      runId: 77,
      attempt: 1,
    })
    expect(r).toMatchObject({ verdict: 'complete', kind: 'affected-candidate', misses: ['app/layout-text.test.ts'], selected: 1, total: 3 })
  })

  it('no miss when the failing test was planned, and the failure is not hidden by the plan being affected', () => {
    const r = comparePair({ plan: plan('affected', ['lib/a.test.ts'], { counts: { universe: 2 } }), shards: { 1: shard(file('lib/a.test.ts', 'failed')), 2: shard(file('lib/z.test.ts')) } })
    expect(r).toMatchObject({ verdict: 'complete', kind: 'affected-candidate', misses: [] })
  })

  it('a full-fallback plan is a separate kind and can never miss', () => {
    const r = comparePair({ plan: plan('full', []), shards: { 1: shard(file('lib/a.test.ts', 'failed')), 2: shard(file('lib/z.test.ts')) } })
    expect(r).toMatchObject({ verdict: 'complete', kind: 'full-fallback', misses: [] })
  })

  it('INCONCLUSIVE, never a miss: a shard whose results are missing (cancelled or timed out)', () => {
    const r = comparePair({ plan: plan('affected', ['lib/a.test.ts']), shards: { 1: shard(file('x.test.ts', 'failed')), 2: null } })
    expect(r).toMatchObject({ verdict: 'inconclusive', kind: null, misses: [] })
    expect(r.reason).toMatch(/shard 2\/2 are missing/)
  })

  it('INCONCLUSIVE: the plan is missing, the results are not Vitest JSON, a file failed to collect, or the plan is another attempt\'s', () => {
    const ok = { 1: shard(file('a.test.ts')), 2: shard(file('b.test.ts')) }
    expect(comparePair({ plan: null, shards: ok }).reason).toMatch(/plan artifact is missing/)
    expect(comparePair({ plan: plan('affected', []), shards: { 1: { nope: 1 }, 2: ok[2] } }).reason).toMatch(/not a Vitest JSON report/)
    const c = comparePair({ plan: plan('affected', []), shards: { 1: shard(file('a.test.ts', 'failed', true)), 2: ok[2] } })
    expect(c).toMatchObject({ verdict: 'inconclusive', collectionFailures: ['a.test.ts'] })
    const other = comparePair({ plan: plan('affected', []), shards: ok, runId: 77, attempt: 2 })
    expect(other).toMatchObject({ verdict: 'inconclusive' })
    expect(other.reason).toMatch(/attempt 1, not 2/)
  })

  it('not-applicable when there is neither a plan nor results (docs-only PR)', () => {
    expect(comparePair({ plan: null, shards: { 1: null, 2: null } }).verdict).toBe('not-applicable')
  })

  // R1-B1: a worker or setup failure can leave the JSON with no (or fewer) test files; two empty reports used to be a clean complete pair that
  // counted toward the 150 with zero misses without ever testing the plan against the suite.
  it("INCONCLUSIVE: reports that do not cover the plan's whole test universe or every planned test never count", () => {
    const empty = comparePair({ plan: plan('affected', ['lib/a.test.ts']), shards: { 1: shard(), 2: shard() } })
    expect(empty).toMatchObject({ verdict: 'inconclusive', kind: null, misses: [] })
    expect(empty.reason).toMatch(/cover 0 test files, the plan's universe has 3/)
    const short = comparePair({ plan: plan('affected', ['lib/a.test.ts']), shards: { 1: shard(file('lib/a.test.ts')), 2: shard(file('lib/z.test.ts')) } })
    expect(short).toMatchObject({ verdict: 'inconclusive' })
    const unplanned = comparePair({ plan: plan('affected', ['lib/gone.test.ts'], { counts: { universe: 2 } }), shards: { 1: shard(file('lib/a.test.ts')), 2: shard(file('lib/z.test.ts')) } })
    expect(unplanned.reason).toMatch(/planned test file\(s\) have no result/)
    expect(comparePair({ plan: plan('full', []), shards: { 1: shard(), 2: shard() } }).verdict).toBe('inconclusive')
  })

  // R1-F1: Vitest's JSON success flag is computed from failed rows only, so an unhandled rejection or a crashed worker leaves every row
  // 'passed' while the shard is red: the exact full-red / affected-green case the shadow exists to count, filed as a clean pair with no miss.
  it('INCONCLUSIVE and listed: a red shard with no failed row, or a shard whose step outcome was not recorded', () => {
    const p = plan('affected', ['lib/a.test.ts'], { counts: { universe: 2 } })
    const red = comparePair({ plan: p, shards: { 1: redShard(file('lib/a.test.ts')), 2: shard(file('lib/z.test.ts')) } })
    expect(red).toMatchObject({ verdict: 'inconclusive', kind: null, misses: [], redWithoutFailedFile: ['shard 1/2'] })
    const unrecorded = comparePair({ plan: p, shards: { 1: { testResults: [file('lib/a.test.ts')] }, 2: shard(file('lib/z.test.ts')) } })
    expect(unrecorded).toMatchObject({ verdict: 'inconclusive' })
    expect(unrecorded.reason).toMatch(/step outcome was not recorded/)
    const ok = comparePair({ plan: p, shards: { 1: redShard(file('lib/a.test.ts', 'failed')), 2: shard(file('lib/z.test.ts')) } })
    expect(ok).toMatchObject({ verdict: 'complete', redWithoutFailedFile: [] })
  })

  // R1-F4: a collection failure outside an affected plan (a top-level read of a renamed file, an import the PR broke) is a miss candidate
  // that the pair's inconclusive verdict used to reduce to a count.
  it('a collection failure of a file the affected plan did not select is recorded for triage; one the plan selected is not', () => {
    const p = plan('affected', ['lib/a.test.ts'], { counts: { universe: 2 } })
    const out = comparePair({ plan: p, shards: { 1: shard(file('lib/a.test.ts')), 2: shard(file('lib/z.test.ts', 'failed', true)) } })
    expect(out).toMatchObject({ verdict: 'inconclusive', collectionFailures: ['lib/z.test.ts'], collectionOutsidePlan: ['lib/z.test.ts'] })
    const inside = comparePair({ plan: p, shards: { 1: shard(file('lib/a.test.ts', 'failed', true)), 2: shard(file('lib/z.test.ts')) } })
    expect(inside.collectionOutsidePlan).toEqual([])
  })

  // R2-F1: the incompleteness exits return before misses are computed, so a failed unplanned file in a shard that parsed fell off the report
  // (only "the results cover N test files" remained), where before it was a complete pair with a miss.
  it('an inconclusive pair still lists a failed test file outside the plan: a short result set, an unrecorded step outcome, a collection failure elsewhere', () => {
    const p = plan('affected', ['lib/a.test.ts'], { counts: { universe: 3 } })
    const shortSet = comparePair({ plan: p, shards: { 1: shard(file('lib/a.test.ts'), file('app/layout-text.test.ts', 'failed')), 2: shard() }, runId: 77, attempt: 1 })
    expect(shortSet).toMatchObject({ verdict: 'inconclusive', misses: [], failedOutsidePlan: ['app/layout-text.test.ts'] })
    expect(shortSet.reason).toMatch(/results cover 2 test files/)
    const unrecorded = comparePair({ plan: p, shards: { 1: shard(file('app/x.test.ts', 'failed')), 2: { testResults: [file('lib/z.test.ts')] } } })
    expect(unrecorded.failedOutsidePlan).toEqual(['app/x.test.ts'])
    const missingShard = comparePair({ plan: p, shards: { 1: shard(file('app/x.test.ts', 'failed')), 2: null } })
    expect(missingShard.failedOutsidePlan).toEqual(['app/x.test.ts'])
    // R3-B1: the bad shard comes FIRST; the failure sits in shard 2
    const firstBad = comparePair({ plan: p, shards: { 1: null, 2: shard(file('app/x.test.ts', 'failed')) } })
    expect(firstBad.reason).toMatch(/shard 1\/2 are missing/)
    expect(firstBad.failedOutsidePlan).toEqual(['app/x.test.ts'])
    expect(comparePair({ plan: p, shards: { 1: 'not json', 2: shard(file('app/x.test.ts', 'failed')) } }).failedOutsidePlan).toEqual(['app/x.test.ts'])
    expect(comparePair({ plan: p, shards: { 1: { testResults: [] }, 2: shard(file('app/x.test.ts', 'failed')) } }).failedOutsidePlan).toEqual(['app/x.test.ts'])
    // a failed file the plan selected is not a miss candidate
    expect(comparePair({ plan: p, shards: { 1: shard(file('lib/a.test.ts', 'failed')), 2: shard() } }).failedOutsidePlan).toEqual([])
    // the collection-failure exit also carries the red shard that has no failed file
    const both = comparePair({ plan: p, shards: { 1: redShard(file('lib/a.test.ts', 'failed', true)), 2: redShard(file('lib/z.test.ts')) } })
    expect(both).toMatchObject({ verdict: 'inconclusive', collectionFailures: ['lib/a.test.ts'], redWithoutFailedFile: ['shard 2/2'] })
  })

  // A missing shard used to return before the readable shard's collection failures and red-without-failed-file status were read, so a miss
  // candidate in the shard that did upload fell off the report.
  it('a missing shard does not hide the readable shard\'s unplanned collection failure or its red-without-failed-file status', () => {
    const p = plan('affected', ['lib/a.test.ts'], { counts: { universe: 3 } })
    const collect = comparePair({ plan: p, shards: { 1: null, 2: shard(file('app/x.test.ts', 'failed', true)) } })
    expect(collect).toMatchObject({ verdict: 'inconclusive', collectionFailures: ['app/x.test.ts'], collectionOutsidePlan: ['app/x.test.ts'] })
    expect(collect.reason).toMatch(/shard 1\/2 are missing/)
    const planned = comparePair({ plan: p, shards: { 1: null, 2: shard(file('lib/a.test.ts', 'failed', true)) } })
    expect(planned).toMatchObject({ collectionFailures: ['lib/a.test.ts'], collectionOutsidePlan: [] })
    const red = comparePair({ plan: p, shards: { 1: null, 2: redShard(file('lib/z.test.ts')) } })
    expect(red).toMatchObject({ verdict: 'inconclusive', redWithoutFailedFile: ['shard 2/2'] })
    expect(red.reason).toMatch(/shard 1\/2 are missing/)
  })

  it('finds the repo root from the plan tests when the workspace is not recorded', () => {
    const r = comparePair({
      plan: plan('affected', ['lib/a.test.ts'], { meta: { runId: 77, runAttempt: 1 }, counts: { universe: 2 } }),
      shards: { 1: shard(file('lib/a.test.ts', 'failed')), 2: shard(file('lib/z.test.ts')) },
    })
    expect(r.misses).toEqual([])
  })
})

describe('collectPairs: a plan is paired with the SAME run attempt only', () => {
  const run = { id: 77, html_url: 'https://github.com/o/r/actions/runs/77', created_at: '2026-11-19T00:00:00Z', run_attempt: 2 }
  const art = (id: number, name: string) => ({ id, name, expired: false })
  it('attempt 1 (plan + both shards) is complete; attempt 2 re-ran only a shard, so its plan is missing: inconclusive, not paired with attempt 1', async () => {
    const files: Record<string, unknown> = {
      1: plan('affected', ['lib/a.test.ts'], { counts: { universe: 2 } }),
      2: shard(file('lib/a.test.ts')),
      3: shard(file('lib/z.test.ts')),
      4: shard(file('lib/z.test.ts', 'failed')),
    }
    const pairs = await collectPairs([run], {
      listArtifacts: async () => [art(1, 'unit-plan-a1'), art(2, 'unit-results-a1-shard-1'), art(3, 'unit-results-a1-shard-2'), art(4, 'unit-results-a2-shard-2')],
      fetchJson: async (_id: number, a: { id: number }) => files[a.id] ?? null,
    })
    expect(pairs.map((p) => [p.key, p.verdict])).toEqual([['77:1', 'complete'], ['77:2', 'inconclusive']])
    expect(pairs[0].url).toBe('https://github.com/o/r/actions/runs/77/attempts/1')
  })

  // A failed file outside the plan that PASSES on a rerun of the same run (same head) was a flake, not a planner gap. A rerun of failed jobs
  // uploads only the red shard's results (`unit-results-a2-shard-1`), and no plan.
  describe('a failed unplanned file and a rerun of the same run', () => {
    const base: Record<string, unknown> = {
      1: plan('affected', ['lib/a.test.ts'], { counts: { universe: 3 } }),
      2: shard(file('lib/a.test.ts'), file('app/layout-text.test.ts', 'failed')),
      3: shard(file('lib/z.test.ts')),
    }
    const withRerun = async (rerun: Record<string, unknown>) => {
      const files = { ...base, ...rerun }
      const listed = [art(1, 'unit-plan-a1'), art(2, 'unit-results-a1-shard-1'), art(3, 'unit-results-a1-shard-2'), ...(rerun[4] ? [art(4, 'unit-results-a2-shard-1')] : [])]
      const pairs = await collectPairs([run], { listArtifacts: async () => listed, fetchJson: async (_id: number, a: { id: number }) => files[a.id] ?? null })
      return pairs.find((p) => p.key === '77:1')!
    }
    // Catches: a timing flake (it passed on the rerun of the same head) counted as a planner miss, which holds the 0-misses activation bar shut for the whole planner version.
    it('failed in attempt 1, passed in attempt 2 => flaky, not a miss', async () => {
      const p = await withRerun({ 4: shard(file('lib/a.test.ts'), file('app/layout-text.test.ts')) })
      expect(p).toMatchObject({ verdict: 'complete', kind: 'affected-candidate', misses: [], flaky: ['app/layout-text.test.ts'] })
      const r = buildReport([p as never]).byPlannerVersion['1-aaaa']
      expect(r).toMatchObject({ missPairs: 0, flakyPairs: 1 })
      expect(r.flaky[0]).toMatchObject({ runId: 77, attempt: 1, tests: ['app/layout-text.test.ts'] })
      expect(reportMarkdown(buildReport([p as never]))).toMatch(/### Flaky, planner 1-aaaa[\s\S]*layout-text/)
    })
    // Catches: a real planner gap hidden because nobody reran the run (or its rerun results are gone).
    it('failed in attempt 1 and there is no attempt 2 => still a miss', async () => {
      const p = await withRerun({})
      expect(p).toMatchObject({ misses: ['app/layout-text.test.ts'], flaky: [] })
    })
    // Catches: a deterministic planner gap excused because a rerun happened (it failed again).
    it('failed in attempt 1 and again in attempt 2 => a miss', async () => {
      const p = await withRerun({ 4: shard(file('lib/a.test.ts'), file('app/layout-text.test.ts', 'failed')) })
      expect(p).toMatchObject({ misses: ['app/layout-text.test.ts'], flaky: [] })
    })
    // Catches: a miss recorded the night before the rerun existed staying a miss forever (the settled pair is never fetched again, and never replaced).
    it('the nightly carry-over: a settled pair holding a miss is fetched again and replaced once a rerun turns it into a flake', async () => {
      const old = await withRerun({})
      expect(runsToFetch([{ id: 77, run_attempt: 2 }], [old as never, { key: '77:2', runId: 77 }]).map((r) => r.id)).toEqual([77])
      const fresh = await withRerun({ 4: shard(file('lib/a.test.ts'), file('app/layout-text.test.ts')) })
      const merged = mergePairs([old as never], [fresh as never])
      expect(merged[0]).toMatchObject({ key: '77:1', misses: [], flaky: ['app/layout-text.test.ts'] })
    })

    // Attempts 2 and 3 as separate artifacts (ids 4 and 5); a null entry is an artifact whose download fails.
    const withAttempts = async (a2: unknown, a3?: unknown) => {
      const files: Record<number, unknown> = { ...base, 4: a2, ...(a3 === undefined ? {} : { 5: a3 }) }
      const listed = [art(1, 'unit-plan-a1'), art(2, 'unit-results-a1-shard-1'), art(3, 'unit-results-a1-shard-2'), art(4, 'unit-results-a2-shard-1'), ...(a3 === undefined ? [] : [art(5, 'unit-results-a3-shard-1')])]
      const pairs = await collectPairs([{ ...run, run_attempt: a3 === undefined ? 2 : 3 }], {
        listArtifacts: async () => listed,
        fetchJson: async (_id: number, a: { id: number }) => {
          if (files[a.id] === null) throw new Error('download failed')
          return files[a.id] ?? null
        },
      })
      return pairs.find((p) => p.key === '77:1')!
    }
    const pass = shard(file('lib/a.test.ts'), file('app/layout-text.test.ts'))
    const fail = shard(file('lib/a.test.ts'), file('app/layout-text.test.ts', 'failed'))
    // Catches: a rerun artifact that cannot be downloaded turning a confirmed miss into an inconclusive pair with no misses (R1-B1; the bar could then read 0 misses).
    it('the rerun artifact cannot be downloaded => the miss stays and the pair stays complete', async () => {
      const p = await withAttempts(null)
      expect(p).toMatchObject({ verdict: 'complete', misses: ['app/layout-text.test.ts'], flaky: [] })
      expect(p).not.toHaveProperty('retry')
    })
    // Catches: a rerun that skipped the file (no executed test) or has no assertions clearing the miss (R1-B2).
    it('a rerun row that ran no test (skipped / no assertions) does not clear the miss', async () => {
      const skipped = { name: `${WS}/app/layout-text.test.ts`, status: 'passed', assertionResults: [{ status: 'skipped', title: 't' }] }
      const empty = { name: `${WS}/app/layout-text.test.ts`, status: 'passed', assertionResults: [] }
      for (const row of [skipped, empty]) {
        const p = await withAttempts({ testResults: [row], ciOutcome: 'success' })
        expect(p).toMatchObject({ misses: ['app/layout-text.test.ts'], flaky: [] })
      }
    })
    // Catches: a file moved from misses to flaky because the rerun passed a SIBLING test while the test that failed was skipped or absent (it never passed).
    it('a rerun that skipped the originally failed test and passed a sibling does not clear the miss; passing the failed test does', async () => {
      const row = (a: string, b: string) => ({
        name: `${WS}/app/layout-text.test.ts`,
        status: 'passed',
        assertionResults: [{ status: a, title: 'A', fullName: 'layout A' }, { status: b, title: 'B', fullName: 'layout B' }],
      })
      const attempt1 = {
        name: `${WS}/app/layout-text.test.ts`,
        status: 'failed',
        assertionResults: [{ status: 'failed', title: 'A', fullName: 'layout A' }, { status: 'passed', title: 'B', fullName: 'layout B' }],
      }
      const files: Record<number, unknown> = { 1: plan('affected', ['lib/a.test.ts'], { counts: { universe: 3 } }), 2: shard(file('lib/a.test.ts'), attempt1 as never), 3: shard(file('lib/z.test.ts')) }
      const rerun = async (r: unknown) => {
        files[4] = r
        const pairs = await collectPairs([{ ...run, run_attempt: 2 }], {
          listArtifacts: async () => [art(1, 'unit-plan-a1'), art(2, 'unit-results-a1-shard-1'), art(3, 'unit-results-a1-shard-2'), art(4, 'unit-results-a2-shard-1')],
          fetchJson: async (_id: number, a: { id: number }) => files[a.id] ?? null,
        })
        return pairs.find((p) => p.key === '77:1')!
      }
      expect(await rerun(shard(file('lib/a.test.ts'), row('skipped', 'passed') as never))).toMatchObject({ misses: ['app/layout-text.test.ts'], flaky: [] })
      expect(await rerun(shard(file('lib/a.test.ts'), { ...row('passed', 'passed'), assertionResults: [{ status: 'passed', title: 'B', fullName: 'layout B' }] } as never))).toMatchObject({ misses: ['app/layout-text.test.ts'], flaky: [] })
      expect(await rerun(shard(file('lib/a.test.ts'), row('passed', 'passed') as never))).toMatchObject({ misses: [], flaky: ['app/layout-text.test.ts'] })
    })
    // Catches: two same-titled cases (an it.each without a placeholder) where one failed, the rerun skipped it and its namesake passed: a membership check cleared the miss (R1-B1).
    it('two assertions sharing a fullName: a rerun that skipped one of them does not clear the miss; passing both does', async () => {
      const row = (fileStatus: string, first: string) => ({
        name: `${WS}/app/layout-text.test.ts`,
        status: fileStatus,
        assertionResults: [{ status: first, title: 'dup', fullName: 'layout dup' }, { status: 'passed', title: 'dup', fullName: 'layout dup' }],
      })
      const attempt1 = row('failed', 'failed')
      const rerunRow = (first: string) => row('passed', first)
      const files: Record<number, unknown> = { 1: plan('affected', ['lib/a.test.ts'], { counts: { universe: 3 } }), 2: shard(file('lib/a.test.ts'), attempt1 as never), 3: shard(file('lib/z.test.ts')) }
      const rerun = async (r: unknown) => {
        files[4] = r
        const pairs = await collectPairs([{ ...run, run_attempt: 2 }], {
          listArtifacts: async () => [art(1, 'unit-plan-a1'), art(2, 'unit-results-a1-shard-1'), art(3, 'unit-results-a1-shard-2'), art(4, 'unit-results-a2-shard-1')],
          fetchJson: async (_id: number, a: { id: number }) => files[a.id] ?? null,
        })
        return pairs.find((p) => p.key === '77:1')!
      }
      expect(await rerun(shard(file('lib/a.test.ts'), rerunRow('skipped') as never))).toMatchObject({ misses: ['app/layout-text.test.ts'], flaky: [] })
      expect(await rerun(shard(file('lib/a.test.ts'), rerunRow('passed') as never))).toMatchObject({ misses: [], flaky: ['app/layout-text.test.ts'] })
      // the failed duplicate is OMITTED from the rerun (no skipped entry), only its passing namesake ran: one pass < the two occurrences of the original run
      const omitted = { ...rerunRow('passed'), assertionResults: [{ status: 'passed', title: 'dup', fullName: 'layout dup' }] }
      expect(await rerun(shard(file('lib/a.test.ts'), omitted as never))).toMatchObject({ misses: ['app/layout-text.test.ts'], flaky: [] })
      // original run: one 'dup' failed and one was SKIPPED (two occurrences in total). The rerun omits the failed one and passes the formerly skipped one: still a miss
      files[2] = shard(file('lib/a.test.ts'), { ...attempt1, assertionResults: [{ status: 'failed', title: 'dup', fullName: 'layout dup' }, { status: 'skipped', title: 'dup', fullName: 'layout dup' }] } as never)
      expect(await rerun(shard(file('lib/a.test.ts'), omitted as never))).toMatchObject({ misses: ['app/layout-text.test.ts'], flaky: [] })
    })
    // Catches: a red rerun shard with no failed row (a crashed worker) whose rows all read 'passed' clearing the miss (R1-F1).
    it('a rerun shard that is red with no failed row, or lacks its step outcome, does not clear the miss', async () => {
      const noOutcome = { testResults: [file('lib/a.test.ts'), file('app/layout-text.test.ts')] }
      for (const rerun of [redShard(file('lib/a.test.ts'), file('app/layout-text.test.ts')), noOutcome]) {
        expect(await withAttempts(rerun)).toMatchObject({ misses: ['app/layout-text.test.ts'], flaky: [] })
      }
    })
    // Catches: fail / pass / fail giving "miss" in one night but "flaky" once an earlier night settled it (R1-B3): any readable genuine pass on the same head = flaky, in either order.
    it('fail in attempt 1, pass in 2, fail in 3 => flaky, the same as reading it across two nights', async () => {
      const oneNight = await withAttempts(pass, fail)
      expect(oneNight).toMatchObject({ misses: [], flaky: ['app/layout-text.test.ts'] })
      const earlier = await withAttempts(pass)
      expect(mergePairs([earlier as never], [oneNight as never])[0]).toMatchObject({ misses: [], flaky: ['app/layout-text.test.ts'] })
    })
  })

  // R1-B3: a rate limit or an outage fails every download together; that used to read as "no artifacts", a final not-applicable verdict that is
  // never retried and overwrites an earlier inconclusive, so a real comparison (maybe a miss) was lost for good.
  it('listed artifacts that cannot be downloaded or parsed are inconclusive and RETRIED; an absent artifact on a finished attempt is final', async () => {
    const down = await collectPairs([run], {
      listArtifacts: async () => [art(1, 'unit-plan-a2'), art(2, 'unit-results-a2-shard-1'), art(3, 'unit-results-a2-shard-2')],
      fetchJson: async () => {
        throw new Error('HTTP 429')
      },
    })
    expect(down).toHaveLength(1)
    expect(down[0]).toMatchObject({ key: '77:2', verdict: 'inconclusive', retry: true })
    expect(down[0].reason).toMatch(/could not be downloaded or parsed/)
    const nullBody = await collectPairs([run], { listArtifacts: async () => [art(1, 'unit-plan-a2')], fetchJson: async () => null })
    expect(nullBody[0]).toMatchObject({ verdict: 'inconclusive', retry: true })
    const absent = await collectPairs([run], { listArtifacts: async () => [art(1, 'unit-plan-a2')], fetchJson: async () => plan('affected', []) })
    expect(absent[0]).toMatchObject({ verdict: 'inconclusive' })
    expect((absent[0] as { retry?: boolean }).retry).toBeUndefined()
  })

  // R2-B1: the run filter looked only at the latest attempt's key, so attempt 1 left `retry` by a failed download was never fetched again once
  // attempt 2 settled, and a miss held by attempt 1 stayed lost while its reason still said "retried tomorrow".
  it('a run stays eligible while any of its earlier attempts is flagged retry, even when the latest attempt is settled', () => {
    const runs = [{ id: 77, run_attempt: 2 }, { id: 78, run_attempt: 1 }, { id: 79, run_attempt: 1 }]
    const previous = [
      { key: '77:1', runId: 77, retry: true },
      { key: '77:2', runId: 77 },
      { key: '78:1', runId: 78 },
    ]
    expect(runsToFetch(runs, previous).map((r) => r.id)).toEqual([77, 79])
  })

  // R3-F1: the retry override blanked failedOutsidePlan, so a permanently corrupt artifact kept a readable shard's failed unplanned file off the report.
  it('an unreadable artifact keeps the failed unplanned file of the readable shard in the retry record', async () => {
    const files: Record<string, unknown> = {
      1: plan('affected', ['lib/a.test.ts'], { counts: { universe: 2 }, meta: { runId: 77, runAttempt: 2, workspace: WS } }),
      2: shard(file('app/x.test.ts', 'failed')),
    }
    const pairs = await collectPairs([run], {
      listArtifacts: async () => [art(1, 'unit-plan-a2'), art(2, 'unit-results-a2-shard-1'), art(3, 'unit-results-a2-shard-2')],
      fetchJson: async (_id: number, a: { id: number }) => {
        if (a.id === 3) throw new Error('truncated JSON')
        return files[a.id]
      },
    })
    expect(pairs[0]).toMatchObject({ key: '77:2', verdict: 'inconclusive', retry: true, failedOutsidePlan: ['app/x.test.ts'] })
  })

  // The retry override blanked collectionOutsidePlan and redWithoutFailedFile too, so a permanently corrupt artifact kept a readable shard's unplanned
  // collection failure and red status off the report.
  it('an unreadable artifact keeps the readable shard\'s unplanned collection failure and red status in the retry record', async () => {
    const files: Record<string, unknown> = {
      1: plan('affected', ['lib/a.test.ts'], { counts: { universe: 3 }, meta: { runId: 77, runAttempt: 2, workspace: WS } }),
      2: shard(file('app/x.test.ts', 'failed', true)),
      4: redShard(file('lib/z.test.ts')),
    }
    const list = async () => [art(1, 'unit-plan-a2'), art(2, 'unit-results-a2-shard-1'), art(3, 'unit-results-a2-shard-2')]
    const broken = (bad: number) => async (_id: number, a: { id: number }) => {
      if (a.id === bad) throw new Error('truncated JSON')
      return files[a.id === 3 ? 4 : a.id]
    }
    const collect = await collectPairs([run], { listArtifacts: list, fetchJson: broken(3) })
    expect(collect[0]).toMatchObject({ key: '77:2', verdict: 'inconclusive', retry: true, misses: [], collectionFailures: [], collectionOutsidePlan: ['app/x.test.ts'] })
    const red = await collectPairs([run], { listArtifacts: list, fetchJson: broken(2) })
    expect(red[0]).toMatchObject({ retry: true, redWithoutFailedFile: ['shard 2/2'] })
  })

  // A run of a workflow with more shards than this comparer expects would read as a complete pair while a shard's failures sit in an artifact nobody opens.
  it('a results artifact of a shard beyond the expected count makes the pair inconclusive (not retried), keeping the comparison\'s misses as triage items', async () => {
    const files: Record<string, unknown> = {
      1: plan('affected', ['lib/a.test.ts'], { counts: { universe: 3 }, meta: { runId: 77, runAttempt: 2, workspace: WS } }),
      2: shard(file('lib/a.test.ts')),
      3: shard(file('app/x.test.ts', 'failed')),
      4: shard(),
      5: shard(file('lib/y.test.ts')),
    }
    const names = ['unit-plan-a2', 'unit-results-a2-shard-1', 'unit-results-a2-shard-2', 'unit-results-a2-shard-3', 'unit-results-a2-shard-4', 'unit-results-a2-shard-5']
    const pairs = await collectPairsN([run], {
      shardCount: 4,
      listArtifacts: async () => names.map((n, i) => art(i + 1, n)),
      fetchJson: async (_id: number, a: { id: number }) => files[a.id] ?? null,
    })
    expect(pairs[0]).toMatchObject({ key: '77:2', verdict: 'inconclusive', kind: null, misses: [], failedOutsidePlan: ['app/x.test.ts'] })
    expect(pairs[0].reason).toMatch(/shard 5\b.*expected 4 shards/)
    expect((pairs[0] as { retry?: boolean }).retry).toBeUndefined()
  })

  // A failed unplanned file that a rerun cleared (flaky) vanished from every report list once the extra shard made the pair inconclusive.
  it('a rerun-cleared unplanned file stays listed for triage when a shard beyond the expected count makes the pair inconclusive', async () => {
    const files: Record<string, unknown> = {
      1: plan('affected', ['lib/a.test.ts'], { counts: { universe: 4 } }),
      2: shard(file('lib/a.test.ts')),
      3: shard(file('app/x.test.ts', 'failed')),
      4: shard(file('lib/z.test.ts')),
      5: shard(file('lib/w.test.ts')),
      6: shard(file('lib/y.test.ts')),
      7: shard(file('app/x.test.ts')),
    }
    const names = ['unit-plan-a1', 'unit-results-a1-shard-1', 'unit-results-a1-shard-2', 'unit-results-a1-shard-3', 'unit-results-a1-shard-4', 'unit-results-a1-shard-5', 'unit-results-a2-shard-1']
    const pairs = await collectPairsN([run], {
      shardCount: 4,
      listArtifacts: async () => names.map((n, i) => art(i + 1, n)),
      fetchJson: async (_id: number, a: { id: number }) => files[a.id] ?? null,
    })
    expect(pairs.find((p) => p.key === '77:1')).toMatchObject({ verdict: 'inconclusive', kind: null, misses: [], flaky: [], failedOutsidePlan: ['app/x.test.ts'] })
  })

  it('a run with no artifacts is one not-applicable pair', async () => {
    const pairs = await collectPairs([run], { listArtifacts: async () => [], fetchJson: async () => null })
    expect(pairs.map((p) => [p.key, p.verdict])).toEqual([['77:2', 'not-applicable']])
    expect(pairs[0]).not.toHaveProperty('artifactsExpired')
  })

  // Catches: a retry pair with failedOutsidePlan erased when the run's artifacts expire (the fresh pair has no evidence, and mergePairs could not tell it from a run that never had any).
  it('a run whose listed artifacts are all expired is marked artifactsExpired; a partly expired run is judged on what is readable', async () => {
    const gone = (id: number, name: string) => ({ id, name, expired: true })
    const allGone = await collectPairs([run], { listArtifacts: async () => [gone(1, 'unit-plan-a2'), gone(2, 'unit-results-a2-shard-1')], fetchJson: async () => null })
    expect(allGone).toHaveLength(1)
    expect(allGone[0]).toMatchObject({ key: '77:2', verdict: 'not-applicable', artifactsExpired: true })
    const partly = await collectPairs([run], { listArtifacts: async () => [gone(1, 'unit-plan-a2'), art(2, 'unit-results-a2-shard-1')], fetchJson: async () => shard(file('lib/a.test.ts')) })
    expect(partly[0]).not.toHaveProperty('artifactsExpired')
  })
})

describe('buildReport', () => {
  const pair = (key: string, over: Record<string, unknown> = {}) => ({
    key,
    runId: Number(key.split(':')[0]),
    attempt: 1,
    url: `https://x/${key}`,
    createdAt: `2026-11-${key.padStart(2, '0')}`,
    verdict: 'complete',
    kind: 'affected-candidate',
    reason: '',
    plannerVersion: '1-aaaa',
    mode: 'affected',
    selected: 10,
    total: 100,
    misses: [] as string[],
    collectionFailures: [] as string[],
    ...over,
  })

  it('reports affected-candidate and full-fallback separately, per plannerVersion, and a planner change restarts the count', () => {
    const pairs = [
      pair('1:1'),
      pair('2:1', { misses: ['app/x.test.ts'] }),
      pair('3:1', { kind: 'full-fallback', mode: 'full', selected: 100 }),
      pair('4:1', { verdict: 'inconclusive', kind: null, reason: 'the results of shard 2/2 are missing' }),
      pair('5:1', { plannerVersion: '1-bbbb', createdAt: '2026-12-05' }),
    ]
    const report = buildReport(pairs, { generatedAt: 'now' })
    expect(report.currentPlannerVersion).toBe('1-bbbb')
    expect(report.byPlannerVersion['1-aaaa']).toMatchObject({
      affectedCandidatePairs: 2, fullFallbackPairs: 1, inconclusivePairs: 1, fallbackRate: 0.333, selectedFractionMean: 0.1, missPairs: 1, toBar: TARGET_PAIRS - 2, meetsBar: false,
    })
    expect(report.byPlannerVersion['1-aaaa'].misses).toEqual([{ runId: 2, attempt: 1, url: 'https://x/2:1', tests: ['app/x.test.ts'] }])
    expect(report.byPlannerVersion['1-bbbb']).toMatchObject({ affectedCandidatePairs: 1, missPairs: 0, toBar: TARGET_PAIRS - 1 })
    expect(reportMarkdown(report)).toMatch(/Misses, planner 1-aaaa[\s\S]*app\/x\.test\.ts/)
  })

  it('meets the bar only with at least 150 complete affected-candidate pairs and no miss', () => {
    const many = Array.from({ length: TARGET_PAIRS }, (_, i) => pair(`${i + 1}:1`))
    expect(buildReport(many).byPlannerVersion['1-aaaa'].meetsBar).toBe(true)
    expect(buildReport([...many, pair('999:1', { misses: ['a.test.ts'] })]).byPlannerVersion['1-aaaa'].meetsBar).toBe(false)
  })

  it('mergePairs keeps a decided or final pair and replaces only one flagged for retry (listed but unreadable artifacts)', () => {
    const merged = mergePairs(
      [pair('1:1'), pair('2:1', { verdict: 'inconclusive', kind: null, retry: true }), pair('3:1', { verdict: 'inconclusive', kind: null })],
      [pair('1:1', { selected: 99 }), pair('2:1', { selected: 5 }), pair('3:1', { selected: 6 })],
    )
    expect(merged.find((p) => p.key === '1:1')?.selected).toBe(10)
    expect(merged.find((p) => p.key === '2:1')?.verdict).toBe('complete')
    expect(merged.find((p) => p.key === '3:1')?.verdict).toBe('inconclusive')
  })

  // Catches: a retry pair holding failedOutsidePlan overwritten by an evidence-free not-applicable pair once its artifacts expire (the triage list vanishes and the run is refetched forever).
  it('a retry pair with failedOutsidePlan is erased when the run\'s artifacts expire', () => {
    const old = pair('7:1', { verdict: 'inconclusive', kind: null, retry: true, reason: '1 listed artifact(s) could not be downloaded or parsed (retried tomorrow)', failedOutsidePlan: ['app/x.test.ts'] })
    const expired = pair('7:1', { verdict: 'not-applicable', kind: null, artifactsExpired: true, failedOutsidePlan: [] })
    const merged = mergePairs([old], [expired])
    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({ verdict: 'inconclusive', failedOutsidePlan: ['app/x.test.ts'] })
    expect(merged[0].retry).not.toBe(true)
    expect(merged[0].reason).toBe('1 listed artifact(s) could not be downloaded or parsed (its artifacts have expired; not retried)')
    // a rerun's expired-only pair is at a newer attempt key: the earlier attempt's retry flag is cleared too, or the run stays refetched
    const rerun = mergePairs([old], [pair('7:2', { verdict: 'not-applicable', kind: null, artifactsExpired: true })])
    expect(rerun.find((p) => p.key === '7:1')).toMatchObject({ failedOutsidePlan: ['app/x.test.ts'] })
    expect(rerun.find((p) => p.key === '7:1')?.retry).not.toBe(true)
    // nothing previous at that key: recorded as today
    expect(mergePairs([], [expired])[0]).toMatchObject({ key: '7:1', verdict: 'not-applicable' })
  })

  // R1-B4: the 90-day cutoff dropped a miss with the ordinary pairs, so an unchanged planner that once missed a failing test could show 150
  // clean pairs and meetsBar true.
  it('the retention cutoff drops old clean pairs but never a pair that holds a miss', () => {
    const now = Date.parse('2027-03-01T00:00:00Z')
    const old = (key: string, over = {}) => pair(key, { createdAt: '2026-11-01T00:00:00Z', ...over })
    const kept = retainPairs([old('1:1'), old('2:1', { misses: ['app/x.test.ts'] }), pair('3:1', { createdAt: '2027-02-20T00:00:00Z' })], now)
    expect(kept.map((p) => p.key)).toEqual(['2:1', '3:1'])
  })

  it('lists collection failures outside the plan and red-without-failed-file shards with their run links', () => {
    const report = buildReport([
      pair('1:1', { verdict: 'inconclusive', kind: null, reason: 'x', collectionOutsidePlan: ['lib/z.test.ts'] }),
      pair('2:1', { verdict: 'inconclusive', kind: null, reason: 'y', redWithoutFailedFile: ['shard 1/2'] }),
      pair('3:1', { verdict: 'inconclusive', kind: null, reason: 'z', failedOutsidePlan: ['app/x.test.ts'] }),
    ])
    expect(report.byPlannerVersion['1-aaaa'].collectionOutsidePlan).toEqual([{ runId: 1, attempt: 1, url: 'https://x/1:1', tests: ['lib/z.test.ts'] }])
    const md = reportMarkdown(report)
    expect(md).toMatch(/Collection failures outside the plan, planner 1-aaaa[\s\S]*https:\/\/x\/1:1[\s\S]*lib\/z\.test\.ts/)
    expect(report.byPlannerVersion['1-aaaa'].failedOutsidePlan).toEqual([{ runId: 3, attempt: 1, url: 'https://x/3:1', tests: ['app/x.test.ts'] }])
    expect(md).toMatch(/Failed test files outside the plan in an inconclusive pair, planner 1-aaaa[\s\S]*https:\/\/x\/3:1[\s\S]*app\/x\.test\.ts/)
    expect(md).toMatch(/Red shards with no failed test file, planner 1-aaaa[\s\S]*https:\/\/x\/2:1[\s\S]*shard 1\/2/)
  })
})

describe('the production shard count', () => {
  it('a run whose results hold only shards 1 and 2 is not a complete pair (the workflow runs four): shard 3/4 is named missing', () => {
    expect(SHARDS).toBe(4)
    const r = comparePairN({ plan: plan('affected', ['lib/a.test.ts']), shards: { 1: shard(file('lib/a.test.ts')), 2: shard(file('lib/z.test.ts')) } })
    expect(r.verdict).toBe('inconclusive')
    expect(r.reason).toMatch(/shard 3\/4 are missing/)
  })
})
