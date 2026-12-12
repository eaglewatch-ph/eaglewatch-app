import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseYaml } from '../pipeline/lib/yaml.mjs'
import { DEFAULT_WEIGHT_S, SPEC_WEIGHTS_S, parseShard, pickShard, planRun } from '../lib/sql-arms-shard.mjs'

const ROOT = path.resolve(__dirname, '..', '..')
const REAL = fs.readdirSync(path.join(ROOT, 'scripts', 'sql-arms')).filter((f) => f.endsWith('.mjs')).sort()
const all = (names: string[], total: number) =>
  Array.from({ length: total }, (_, i) => pickShard(names, { index: i + 1, total }) as string[])
// the shard count CI actually runs: the workflow matrix
const CI_SHARDS: number = parseYaml(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'migration-replay.yml'), 'utf8')).jobs['sql-arms-shard'].strategy.matrix.shard.length
const weightOf = (n: string) => (SPEC_WEIGHTS_S as Record<string, number>)[n.replace(/\.mjs$/, '')] ?? DEFAULT_WEIGHT_S

describe('parseShard', () => {
  it('accepts i/n with 1 <= i <= n <= 8', () => {
    expect(parseShard('1/1')).toEqual({ index: 1, total: 1 })
    expect(parseShard('2/3')).toEqual({ index: 2, total: 3 })
    expect(parseShard('8/8')).toEqual({ index: 8, total: 8 })
  })
  it.each(['0/3', '4/3', '1/0', '1/9', 'a/b', '1', '', '1/', '/3', '1/2/3', '-1/3', '1.5/3', ' 1/3', '01/3', '1/3 '])(
    'rejects %j with a RangeError',
    (bad) => {
      expect(() => parseShard(bad)).toThrow(RangeError)
    },
  )
  it('rejects a non-string', () => {
    expect(() => parseShard(undefined)).toThrow(RangeError)
    expect(() => parseShard(3)).toThrow(RangeError)
  })
})

describe('pickShard', () => {
  it('the real spec directory is non-trivial (the tests below are not vacuous)', () => {
    expect(REAL.length).toBeGreaterThan(20)
  })

  it.each([1, 2, 3, 4])('over the real specs, %i shards are disjoint and their union is exactly the input', (n) => {
    const shards = all(REAL, n)
    const flat = shards.flat()
    expect(flat).toHaveLength(REAL.length)
    expect(new Set(flat).size).toBe(REAL.length)
    expect([...flat].sort()).toEqual(REAL)
  })

  it('1/1 is every spec', () => {
    expect(pickShard(REAL, { index: 1, total: 1 })).toEqual(REAL)
  })

  it('is deterministic across calls and input order', () => {
    const shuffled = [...REAL].reverse()
    const rotated = [...REAL.slice(7), ...REAL.slice(0, 7)]
    for (const input of [REAL, shuffled, rotated]) expect(all(input, 3)).toEqual(all(REAL, 3))
    expect(all(REAL, 3)).toEqual(all(REAL, 3))
  })

  it('an unknown spec lands in exactly one shard (default weight), and never drops a known one', () => {
    const names = [...REAL, 'zzz-brand-new-spec.mjs']
    const hits = all(names, 3).filter((s) => s.includes('zzz-brand-new-spec.mjs'))
    expect(hits).toHaveLength(1)
    expect(all(names, 3).flat().sort()).toEqual([...names].sort())
  })

  it('a list with only unknown specs still partitions fully and spreads them', () => {
    const names = Array.from({ length: 9 }, (_, i) => `u${i}.mjs`)
    const shards = all(names, 3)
    expect(shards.map((s) => s.length)).toEqual([3, 3, 3])
    expect(shards.flat().sort()).toEqual(names)
  })

  it('stale weights never drop a spec: weights naming specs that do not exist are ignored', () => {
    const w = { 'does-not-exist': 9999 }
    const names = ['a.mjs', 'b.mjs', 'c.mjs']
    const flat = [1, 2].flatMap((index) => pickShard(names, { index, total: 2, weights: w }))
    expect(flat.sort()).toEqual(names)
  })

  it('handles an empty list and more shards than specs', () => {
    expect(pickShard([], { index: 2, total: 3 })).toEqual([])
    expect(all(['only.mjs'], 3).filter((s) => s.length === 1)).toHaveLength(1)
  })

  it('rejects an impossible shard', () => {
    expect(() => pickShard(REAL, { index: 0, total: 3 })).toThrow(RangeError)
    expect(() => pickShard(REAL, { index: 4, total: 3 })).toThrow(RangeError)
  })

  it('with the real weights the max/min load ratio at the CI shard count is at most 1.35', () => {
    const loads = all(REAL, CI_SHARDS).map((s) => s.reduce((t, n) => t + weightOf(n), 0))
    expect(Math.min(...loads)).toBeGreaterThan(0)
    expect(Math.max(...loads) / Math.min(...loads)).toBeLessThanOrEqual(1.35)
  })
})

describe('verify-sql-arms.mjs --shard validation (fails before any container starts)', () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['scripts/verify-sql-arms.mjs', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 20_000,
      // a PATH with no docker: if validation did NOT come first, the run would die on docker, not on usage
      // (SQLARMS_CACHE_DIR: a usage error exits before single-spec mode, but one that did not must not touch the real home cache)
      env: { PATH: path.dirname(process.execPath), HOME: process.env.HOME ?? '', SQLARMS_CACHE_DIR: path.join(os.tmpdir(), `sql-arms-unused-cache-${process.pid}`) } as unknown as NodeJS.ProcessEnv,
    })

  it('--shard without --all exits non-zero and names the rule', () => {
    const r = run('--shard', '1/3')
    expect(r.status).not.toBe(0)
    expect(r.stderr).toMatch(/--shard.*--all/)
  })

  it.each(['0/3', '4/3', '1/9', 'a/b', '1', ''])('--all --shard %j exits non-zero with a usage error', (bad) => {
    const r = run('--all', '--shard', bad)
    expect(r.status).not.toBe(0)
    expect(r.stderr).toMatch(/--shard/)
    expect(r.stdout + r.stderr).not.toMatch(/PASS|FAIL|sqlarms-/)
  })

  it('--all --shard with no value exits non-zero', () => {
    const r = run('--all', '--shard')
    expect(r.status).not.toBe(0)
    expect(r.stderr).toMatch(/--shard/)
  })
})

describe('migration-replay.yml wiring', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const doc: any = parseYaml(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'migration-replay.yml'), 'utf8'))
  const shardJob = doc.jobs['sql-arms-shard']
  const agg = doc.jobs['sql-arms']

  it('the shard matrix is 1..n, and every shard is told the same n', () => {
    const total: number[] = shardJob.strategy.matrix.shard
    expect(total).toEqual(Array.from({ length: total.length }, (_, i) => i + 1))
    expect(shardJob.strategy['fail-fast']).toBe(false)
    // two runner steps since #1511 (frozen skip on PRs, plain elsewhere): EVERY one must name this shard of the same n
    const runs = shardJob.steps.map((st: { run?: string }) => st.run).filter((r: string | undefined) => r?.includes('verify-sql-arms'))
    expect(runs.length).toBe(2)
    for (const run of runs) {
      expect(run.startsWith(`node scripts/verify-sql-arms.mjs --all --shard ${'$'}{{ matrix.shard }}/${total.length}`)).toBe(true)
    }
    expect(runs.sort()).toEqual([
      `node scripts/verify-sql-arms.mjs --all --shard ${'$'}{{ matrix.shard }}/${total.length}`,
      `node scripts/verify-sql-arms.mjs --all --shard ${'$'}{{ matrix.shard }}/${total.length} --skip-frozen --base HEAD^1`,
    ])
    expect(shardJob['timeout-minutes']).toBe(45)
  })

  it('the matrix, the job-name total and the pass lookup (SHARDS + one hit_<i> output per shard) all agree on n', () => {
    // A bump that edits only some of them: a shard named "/3" while six run makes the lookup search for jobs that never exist
    // (a silent permanent miss), and a matrix shard without its `hit_<i>` output reads an empty string, never a proof.
    const total: number[] = shardJob.strategy.matrix.shard
    expect(shardJob.name).toBe(`SQL arms (shard ${'$'}{{ matrix.shard }}/${total.length})`)
    const lookup = doc.jobs['sql-arms-pass']
    const find = lookup.steps.find((st: { id?: string }) => st.id === 'find')
    expect(String(find.env.SHARDS)).toBe(String(total.length))
    expect(Object.keys(lookup.outputs).sort()).toEqual(['digest', ...total.map((i) => `hit_${i}`)].sort())
  })

  it('"SQL arms" is the aggregate: it needs the shards, always runs, and fails unless they all succeeded', () => {
    expect(agg.name).toBe('SQL arms')
    expect(agg.needs).toBe('sql-arms-shard')
    expect(agg.if).toMatch(/^always\(\) && \(/)
    expect(agg.if).toContain("github.event_name != 'pull_request' || !github.event.pull_request.draft")
    const step = agg.steps.find((st: { name?: string }) => st.name === 'Every shard passed')
    expect(step.env.SHARDS).toBe('${{ needs.sql-arms-shard.result }}')
    expect(step.run).not.toContain('${{') // the result goes in through env, never interpolated into the script
    expect(step.run).toContain('test "$SHARDS" = success')
  })

  it('"SQL arms" checks out first, so the merge gate can read which main it tested (freshness evidence)', () => {
    // merge-gate assessFreshness reads the REQUIRED check's job log for "HEAD is now at … Merge <head> into <base>";
    // the shards are excused as covered by this job, so without a checkout here a stale-looking PR has no evidence.
    const first = agg.steps[0]
    expect(first.uses).toBe('actions/checkout@v4')
    expect(first.with['persist-credentials']).toBe(false)
    expect(agg.steps.filter((st: { uses?: string }) => st.uses?.startsWith('actions/checkout')).length).toBe(1)
  })
})

// --shard together with --skip-frozen (#1511): the split must not depend on what is skipped.
describe('planRun (shard + frozen skip)', () => {
  const frozen = new Set(REAL.filter((_, i) => i % 3 === 0)) // a third of the real specs "frozen, inputs unchanged"
  const plans = (total: number, skipFor: (i: number) => ReadonlySet<string>) =>
    Array.from({ length: total }, (_, i) => planRun({ names: REAL, skip: skipFor(i), shard: { index: i + 1, total } }))

  it('without --shard it is the whole listing minus the skip', () => {
    const p = planRun({ names: REAL, skip: frozen, shard: null })
    expect(p.mine).toEqual(REAL)
    expect(p.toRun).toEqual(REAL.filter((n) => !frozen.has(n)))
    expect(p.skipped).toEqual(REAL.filter((n) => frozen.has(n)))
  })

  it.each([1, 2, 3, 4])('n=%i: every non-skipped spec is executed by exactly one shard, every skipped one by none', (total) => {
    const ps = plans(total, () => frozen)
    const ran = ps.flatMap((p) => p.toRun)
    expect(ran.sort()).toEqual(REAL.filter((n) => !frozen.has(n)).sort())
    expect(ps.flatMap((p) => p.skipped).sort()).toEqual([...frozen].sort())
  })

  it('the split is the same with or without a skip (it is over the full listing)', () => {
    for (let i = 1; i <= 3; i++) {
      expect(planRun({ names: REAL, skip: frozen, shard: { index: i, total: 3 } }).mine).toEqual(pickShard(REAL, { index: i, total: 3 }))
      expect(planRun({ names: REAL, skip: new Set(), shard: { index: i, total: 3 } }).mine).toEqual(pickShard(REAL, { index: i, total: 3 }))
    }
  })

  it('shards that disagree on the skip (one failed closed) still drop no spec', () => {
    // shard 2 could not resolve its base and skips nothing; shards 1 and 3 skip the frozen third
    const ps = plans(3, (i) => (i === 1 ? new Set<string>() : frozen))
    const ran = new Set(ps.flatMap((p) => p.toRun))
    for (const n of REAL.filter((x) => !frozen.has(x))) expect(ran.has(n), n).toBe(true)
  })

  it('a shard whose specs are all frozen executes nothing', () => {
    const shard1 = new Set(pickShard(REAL, { index: 1, total: 3 }))
    const p = planRun({ names: REAL, skip: shard1, shard: { index: 1, total: 3 } })
    expect(p.toRun).toEqual([])
    expect(p.skipped).toEqual([...shard1].sort())
  })
})
