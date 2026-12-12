// scripts/lib/ci-unit-shards.mjs + scripts/ci-unit-shards-ran.mjs: did EVERY Vitest shard of checks.yml really run its
// unit tests, and did the `Typecheck + lints` leg really run tsc? The aggregator job's `Every shard ran its unit tests` and
// `Typecheck ran tsc --noEmit` steps are the merge gate's CI proofs, and they are gated on these answers, so the tables are
// dominated by NEGATIVES — every shape that is not positive evidence must read "not proven" (fail closed, the opposite of
// the decide step's fail-open). Since #1621 the rule reads `jobs?filter=all` and the aggregator's own attempt, so a leg
// that passed in an earlier attempt and was not re-run still counts (the partial re-run fixtures below).
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ciProof, typecheckProof, unitShardsProof as unitProofAt } from '../lib/ci-unit-shards.mjs'

const ROOT = resolve(__dirname, '..', '..')

type Step = { name: string; status: string; conclusion: string | null }
const step = (name: string, conclusion: string | null = 'success', status = 'completed'): Step => ({ name, status, conclusion })
const ok = [step('Set up job'), step('Run actions/checkout@v4'), step('Run unit tests'), step('Post Run actions/checkout@v4')]
// `id` is unique per shard and `run_attempt` defaults to the fresh first attempt, like GitHub's rows
const job = (i: number, n = 2, over: Record<string, unknown> = {}) => ({
  id: 100 + i,
  run_attempt: 1,
  name: `Vitest (shard ${i}/${n})`,
  status: 'completed',
  conclusion: 'success',
  steps: ok,
  ...over,
})
const tscOk = [step('Set up job'), step('Run actions/checkout@v4'), step('tsc --noEmit'), step('react-hooks lint'), step('Post Run actions/checkout@v4')]
const tc = (over: Record<string, unknown> = {}) => ({
  id: 200,
  run_attempt: 1,
  name: 'Typecheck + lints',
  status: 'completed',
  conclusion: 'success',
  steps: tscOk,
  ...over,
})
// the unit answer at the aggregator's attempt (default 1)
const unitShardsProof = (input: string, shards: number, attempt: number = 1) => unitProofAt(input, shards, attempt)
const lines = (...rows: unknown[]) => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')
const aggregator = { name: 'Typecheck + Vitest', status: 'in_progress', conclusion: null, steps: [] }

describe('unitShardsProof — the one positive', () => {
  it('both shards completed/success, each with exactly one successful "Run unit tests"', () => {
    const r = unitShardsProof(lines(job(1), job(2), aggregator), 2)
    expect(r.proven).toBe(true)
    expect(r.reason).toMatch(/all 2 shards/)
  })
  it('job order, unrelated jobs and blank lines do not matter', () => {
    expect(unitShardsProof(`\n${lines(aggregator, job(2), { name: 'Static guards' }, job(1))}\n\n`, 2).proven).toBe(true)
  })
  it('a single-shard run (--shards 1) works the same way', () => {
    expect(unitShardsProof(lines(job(1, 1)), 1).proven).toBe(true)
  })
})

describe('unitShardsProof — everything else is NOT proven, with a reason', () => {
  const skipped = (n: string) => ok.map((s) => (s.name === n ? step(n, 'skipped') : s))
  const negatives: Array<[string, string, number]> = [
    ['empty input', '', 2],
    ['whitespace-only input', '\n  \n', 2],
    ['a line that is not JSON', lines(job(1), 'not json', job(2)), 2],
    ['a row that is not an object', lines(job(1), '[1]', job(2)), 2],
    ['shard 2 missing', lines(job(1)), 2],
    ['shard 1 missing', lines(job(2)), 2],
    ['no shard jobs at all (a docs-only nightly that reported nothing)', lines(aggregator), 2],
    ['two distinct jobs for one shard at the same attempt', lines(job(1), job(1, 2, { id: 999 }), job(2)), 2],
    ['a shard of a different N (matrix says 3, --shards says 2)', lines(job(1), job(2), job(3, 3)), 2],
    ['a shard of a different N replacing a real one', lines(job(1), job(2, 3)), 2],
    ['a shard beyond N', lines(job(1), job(2), job(3, 2)), 2],
    ['shard 0', lines(job(0), job(1), job(2)), 2],
    ['a shard-looking name in the wrong shape', lines(job(1), job(2), { ...job(2), name: 'Vitest (shard two/2)' }), 2],
    ['a shard that failed', lines(job(1), job(2, 2, { conclusion: 'failure' })), 2],
    ['a shard that was cancelled', lines(job(1), job(2, 2, { conclusion: 'cancelled' })), 2],
    ['a shard that timed out', lines(job(1, 2, { conclusion: 'timed_out' }), job(2)), 2],
    ['a shard still in progress', lines(job(1), job(2, 2, { status: 'in_progress', conclusion: null })), 2],
    ['a shard that was skipped as a job', lines(job(1), job(2, 2, { conclusion: 'skipped' })), 2],
    ['"Run unit tests" skipped on shard 1 (docs-only)', lines(job(1, 2, { steps: skipped('Run unit tests') }), job(2)), 2],
    ['"Run unit tests" skipped on shard 2 (docs-only)', lines(job(1), job(2, 2, { steps: skipped('Run unit tests') })), 2],
    ['"Run unit tests" failed although the job says success', lines(job(1), job(2, 2, { steps: ok.map((s) => (s.name === 'Run unit tests' ? step(s.name, 'failure') : s)) })), 2],
    ['"Run unit tests" not finished', lines(job(1), job(2, 2, { steps: ok.map((s) => (s.name === 'Run unit tests' ? step(s.name, null, 'in_progress') : s)) })), 2],
    ['"Run unit tests" absent from a shard', lines(job(1), job(2, 2, { steps: ok.filter((s) => s.name !== 'Run unit tests') })), 2],
    ['"Run unit tests" present twice in a shard', lines(job(1), job(2, 2, { steps: [...ok, step('Run unit tests')] })), 2],
    ['a shard with no steps array', lines(job(1), job(2, 2, { steps: undefined })), 2],
    ['a shard with a null steps array', lines(job(1), job(2, 2, { steps: null })), 2],
    ['a shard row with a numeric name', lines(job(1), { name: 5 }), 2],
    ['--shards 0', lines(job(1), job(2)), 0],
    ['--shards NaN', lines(job(1), job(2)), Number.NaN],
    ['--shards fractional', lines(job(1), job(2)), 1.5],
  ]
  it.each(negatives)('%s', (_name, input, shards) => {
    const r = unitShardsProof(input, shards)
    expect(r.proven).toBe(false)
    expect(r.reason).not.toBe('')
    expect(r.reason).not.toContain('\n')
  })
  it('jobs still carrying the OLD leg names ("Typecheck + Vitest (shard N/2)") are not proven: a leg name drifting from the constant is never proof', () => {
    const old = (i: number) => job(i, 2, { name: `Typecheck + Vitest (shard ${i}/2)` })
    const r = unitShardsProof(lines(old(1), old(2), aggregator), 2)
    expect(r.proven).toBe(false)
    expect(r.reason).toMatch(/no job named "Vitest \(shard 1\/2\)"/)
    // one renamed leg and one stale leg is still not proven
    expect(unitShardsProof(lines(job(1), old(2)), 2).reason).toMatch(/no job named "Vitest \(shard 2\/2\)"/)
  })
  it('non-text input is not proven', () => {
    expect(unitShardsProof(undefined as unknown as string, 2).proven).toBe(false)
    expect(unitShardsProof(null as unknown as string, 2).proven).toBe(false)
  })
})

describe('scripts/ci-unit-shards-ran.mjs — the CLI the aggregator runs', () => {
  function run(input: string, args: string[], withOutput = true) {
    const dir = mkdtempSync(join(tmpdir(), 'unit-shards-'))
    try {
      const out = join(dir, 'output')
      writeFileSync(out, '')
      const env: NodeJS.ProcessEnv = { ...process.env }
      delete env.GITHUB_OUTPUT
      if (withOutput) env.GITHUB_OUTPUT = out
      const r = spawnSync(process.execPath, [join(ROOT, 'scripts/ci-unit-shards-ran.mjs'), ...args], { input, encoding: 'utf8', env })
      return { code: r.status, text: (r.stdout ?? '') + (r.stderr ?? ''), output: readFileSync(out, 'utf8').trim() }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const A = ['--shards', '2', '--attempt', '1']
  const both = (u: boolean, t: boolean) => `proven=${u}\ntypecheck_proven=${t}`
  it('writes proven=true and typecheck_proven=true and exits 0 on the positive', () => {
    const r = run(lines(job(1), job(2), tc()), A)
    expect(r.code).toBe(0)
    expect(r.output).toBe(both(true, true))
    expect(r.text).toMatch(/unit PROVEN/)
    expect(r.text).toMatch(/typecheck PROVEN/)
  })
  it('reads --shards=N and --attempt=A too', () => {
    expect(run(lines(job(1), job(2), tc()), ['--shards=2', '--attempt=1']).output).toBe(both(true, true))
  })
  it('writes proven=false, prints the reason and still exits 0 when a shard skipped its tests — the typecheck answer is independent', () => {
    const r = run(lines(job(1), job(2, 2, { steps: [step('Run unit tests', 'skipped')] }), tc()), A)
    expect(r.code).toBe(0)
    expect(r.output).toBe(both(false, true))
    expect(r.text).toMatch(/unit not proven — .*Run unit tests/)
  })
  it('a docs-only typecheck leg (tsc skipped) leaves proven=true and typecheck_proven=false', () => {
    const r = run(lines(job(1), job(2), tc({ steps: tscOk.map((x) => (x.name === 'tsc --noEmit' ? step(x.name, 'skipped') : x)) })), A)
    expect(r.output).toBe(both(true, false))
    expect(r.text).toMatch(/typecheck not proven — .*tsc --noEmit/)
  })
  it('a partial re-run (attempt 2) is read through --attempt 2', () => {
    const rows = lines(
      job(1), // attempt 1, success, not re-run
      job(2, 2, { id: 902, conclusion: 'failure' }), // attempt 1 failure
      job(2, 2, { id: 912, run_attempt: 2 }), // attempt 2 success
      tc(),
    )
    expect(run(rows, ['--shards', '2', '--attempt', '2']).output).toBe(both(true, true))
    // the same rows read as attempt 1 would be a future-attempt row: nothing proven
    expect(run(rows, A).output).toBe(both(false, true))
  })
  it.each([
    ['empty stdin', '', A],
    ['garbage stdin', 'nope', A],
    ['no --shards', lines(job(1), job(2), tc()), ['--attempt', '1']],
    ['--shards without a value', lines(job(1), job(2), tc()), ['--shards', '--attempt', '1']],
    ['--shards abc', lines(job(1), job(2), tc()), ['--shards', 'abc', '--attempt', '1']],
    ['--shards 0', lines(job(1), job(2), tc()), ['--shards', '0', '--attempt', '1']],
    ['no --attempt', lines(job(1), job(2), tc()), ['--shards', '2']],
    ['--attempt without a value', lines(job(1), job(2), tc()), ['--shards', '2', '--attempt']],
    ['--attempt abc', lines(job(1), job(2), tc()), ['--shards', '2', '--attempt', 'abc']],
    ['--attempt 0', lines(job(1), job(2), tc()), ['--shards', '2', '--attempt', '0']],
    ['--attempt empty (an unset $GITHUB_RUN_ATTEMPT)', lines(job(1), job(2), tc()), ['--shards', '2', '--attempt', '']],
  ])('fails closed for BOTH answers: %s', (_n, input, args) => {
    const r = run(input, args)
    expect(r.code).toBe(0)
    expect(r.output).toBe(both(false, false))
    expect(r.text).toMatch(/not proven/)
  })
  it.each([3, 1])('--shards %i against a 2-shard run proves no unit tests — and leaves the (independent) typecheck answer alone', (n) => {
    const r = run(lines(job(1), job(2), tc()), ['--shards', String(n), '--attempt', '1'])
    expect(r.output).toBe(both(false, true))
  })
  it('without $GITHUB_OUTPUT it just prints the answers', () => {
    const r = run(lines(job(1), job(2), tc()), A, false)
    expect(r.code).toBe(0)
    expect(r.text).toMatch(/unit PROVEN/)
    expect(r.text).toMatch(/typecheck PROVEN/)
  })
})

// ── partial re-runs (#1621) ──────────────────────────────────────────────────
//
// "Re-run failed jobs" re-runs the failed legs and the aggregator; a leg that passed keeps its OLD run_attempt (and is not
// listed again at the new one, or is listed again under the same id). The probe reads `filter=all` and the aggregator's own
// attempt, takes each wanted job's rows at the HIGHEST attempt and demands exactly one distinct job there.

describe('partial re-runs — the highest attempt per job decides', () => {
  const at = (n: number, over: Record<string, unknown> = {}) => ({ run_attempt: n, ...over })
  const ids = (i: number, attempt: number) => 1000 * attempt + i // a re-run job has a NEW id

  it('a fresh attempt-1 run is proven (both answers)', () => {
    const rows = lines(job(1), job(2), tc())
    expect(ciProof(rows, 2, 1).unit.proven).toBe(true)
    expect(ciProof(rows, 2, 1).typecheck.proven).toBe(true)
  })
  it('shard 1 passed in attempt 1 and was NOT re-run; shard 2 failed in attempt 1 and passed in attempt 2 → proven', () => {
    const rows = lines(
      job(1, 2, at(1)),
      job(2, 2, at(1, { id: ids(2, 1), conclusion: 'failure' })),
      job(2, 2, at(2, { id: ids(2, 2) })),
      tc(),
      aggregator,
    )
    const r = ciProof(rows, 2, 2)
    expect(r.unit.proven, r.unit.reason).toBe(true)
    expect(r.typecheck.proven, r.typecheck.reason).toBe(true)
  })
  it('the typecheck leg is carried over the same way (failed in attempt 1, re-run green in attempt 2, shards untouched)', () => {
    const rows = lines(job(1), job(2), tc({ conclusion: 'failure' }), tc({ id: 2200, run_attempt: 2 }))
    expect(typecheckProof(rows, 2).proven).toBe(true)
    expect(unitShardsProof(rows, 2, 2).proven).toBe(true)
  })
  it('the same job id listed twice at one attempt counts once → proven', () => {
    expect(unitShardsProof(lines(job(1), job(1), job(2), job(2)), 2).proven).toBe(true)
    expect(typecheckProof(lines(tc(), tc()), 1).proven).toBe(true)
  })
  it('two distinct job ids at the top attempt → NOT proven', () => {
    const r = unitShardsProof(lines(job(1), job(2, 2, at(2, { id: 7001 })), job(2, 2, at(2, { id: 7002 }))), 2, 2)
    expect(r.proven).toBe(false)
    expect(r.reason).toMatch(/2 distinct jobs/)
    expect(typecheckProof(lines(tc({ id: 1 }), tc({ id: 2 })), 1).proven).toBe(false)
  })
  it('a NEWER failure overrides an older success → NOT proven', () => {
    const rows = lines(job(1), job(2, 2, at(1)), job(2, 2, at(2, { id: ids(2, 2), conclusion: 'failure' })))
    expect(unitShardsProof(rows, 2, 2).proven).toBe(false)
    const cancelled = lines(job(1), job(2, 2, at(1)), job(2, 2, at(2, { id: ids(2, 2), conclusion: 'cancelled' })))
    expect(unitShardsProof(cancelled, 2, 2).proven).toBe(false)
    expect(typecheckProof(lines(tc(), tc({ id: 2200, run_attempt: 2, conclusion: 'failure' })), 2).proven).toBe(false)
  })
  it('a newer attempt whose step was skipped (docs-only on the re-run) overrides an older proven one → NOT proven', () => {
    const skipped = job(2, 2, at(2, { id: ids(2, 2), steps: ok.map((x) => (x.name === 'Run unit tests' ? step(x.name, 'skipped') : x)) }))
    expect(unitShardsProof(lines(job(1), job(2, 2, at(1)), skipped), 2, 2).proven).toBe(false)
  })
  it('a row from an attempt NEWER than --attempt → NOT proven', () => {
    expect(unitShardsProof(lines(job(1), job(2, 2, at(3))), 2, 2).proven).toBe(false)
    expect(typecheckProof(lines(tc({ run_attempt: 2 })), 1).proven).toBe(false)
  })
  it.each([
    ['missing', undefined],
    ['null', null],
    ['a string', '1'],
    ['fractional', 1.5],
    ['zero', 0],
    ['negative', -1],
  ])('a row with run_attempt %s → NOT proven', (_n, value) => {
    const r = unitShardsProof(lines(job(1), job(2, 2, { run_attempt: value })), 2)
    expect(r.proven).toBe(false)
    expect(r.reason).toMatch(/run_attempt/)
    expect(typecheckProof(lines(tc({ run_attempt: value })), 1).proven).toBe(false)
  })
  it('a bad row for the job disqualifies it even when a good newer row exists (no cherry-picking)', () => {
    const rows = lines(job(1), job(2, 2, { id: 1, run_attempt: undefined }), job(2, 2, at(2, { id: 2 })))
    expect(unitShardsProof(rows, 2, 2).proven).toBe(false)
  })
  it('a row with no job id → NOT proven (it cannot be told apart from another)', () => {
    expect(unitShardsProof(lines(job(1), job(2, 2, { id: undefined })), 2).proven).toBe(false)
    expect(typecheckProof(lines(tc({ id: null })), 1).proven).toBe(false)
  })
  it.each([
    ['missing', undefined],
    ['zero', 0],
    ['negative', -2],
    ['fractional', 1.5],
    ['NaN', Number.NaN],
    ['a string', '1' as unknown as number],
  ])('--attempt %s → NOT proven for both answers', (_n, attempt) => {
    const rows = lines(job(1), job(2), tc())
    const r = ciProof(rows, 2, attempt as number)
    expect(r.unit.proven).toBe(false)
    expect(r.typecheck.proven).toBe(false)
    expect(r.unit.reason).toMatch(/--attempt/)
  })
})

describe('typecheckProof — the tsc leg', () => {
  const skipTsc = tscOk.map((x) => (x.name === 'tsc --noEmit' ? step(x.name, 'skipped') : x))
  it('the leg completed/success with exactly one successful "tsc --noEmit" → proven; the shards are not needed', () => {
    const r = typecheckProof(lines(tc()), 1)
    expect(r.proven).toBe(true)
    expect(r.reason).toMatch(/tsc --noEmit/)
  })
  it.each([
    ['the leg is missing (a run from before the third leg)', lines(job(1), job(2), aggregator)],
    ['tsc skipped (docs-only)', lines(job(1), job(2), tc({ steps: skipTsc }))],
    ['tsc failed although the job says success', lines(tc({ steps: tscOk.map((x) => (x.name === 'tsc --noEmit' ? step(x.name, 'failure') : x)) }))],
    ['tsc not finished', lines(tc({ steps: tscOk.map((x) => (x.name === 'tsc --noEmit' ? step(x.name, null, 'in_progress') : x)) }))],
    ['tsc absent', lines(tc({ steps: tscOk.filter((x) => x.name !== 'tsc --noEmit') }))],
    ['tsc present twice', lines(tc({ steps: [...tscOk, step('tsc --noEmit')] }))],
    ['no steps array', lines(tc({ steps: undefined }))],
    ['the leg failed', lines(tc({ conclusion: 'failure' }))],
    ['the leg is still running', lines(tc({ status: 'in_progress', conclusion: null }))],
    ['the leg timed out', lines(tc({ conclusion: 'timed_out' }))],
    ['the Vitest shards named like the leg do not count', lines(job(1), job(2))],
  ])('%s → NOT proven', (_n, input) => {
    const r = typecheckProof(input, 1)
    expect(r.proven).toBe(false)
    expect(r.reason).not.toBe('')
    expect(r.reason).not.toContain('\n')
  })
  it('the unit answer does not depend on the typecheck leg, and the typecheck answer not on the shards', () => {
    expect(ciProof(lines(job(1), job(2)), 2, 1)).toMatchObject({ unit: { proven: true }, typecheck: { proven: false } })
    expect(ciProof(lines(tc(), job(1)), 2, 1)).toMatchObject({ unit: { proven: false }, typecheck: { proven: true } })
    expect(ciProof(lines(job(1), job(2), tc({ steps: skipTsc })), 2, 1)).toMatchObject({ unit: { proven: true }, typecheck: { proven: false } })
  })
  it('a bad input is not proven for both', () => {
    expect(ciProof('', 2, 1)).toMatchObject({ unit: { proven: false }, typecheck: { proven: false } })
    expect(ciProof('nope', 2, 1)).toMatchObject({ unit: { proven: false }, typecheck: { proven: false } })
    expect(ciProof(undefined as unknown as string, 2, 1)).toMatchObject({ unit: { proven: false }, typecheck: { proven: false } })
  })
})
