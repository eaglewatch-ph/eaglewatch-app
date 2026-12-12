import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runVerify } from '../verify.mjs'

// `skipKind` labels every skipped row: 'local' for a skipIf skip, 'ci' for a step named by --defer (final-gate then wants a GitHub CI
// proof). --defer mirrors the claude-pipeline verify template: only steps the repo's own config allows (verify.deferrable_steps with a
// verify.ci_proof entry), only in a full run, and a deferred step is not run at all (no env function, no command, no lock); its skipIf is consulted, so a step its own rule would skip stays a local skip.

const sink = () => { let s = ''; return { write: (x: string) => { s += x; return true }, get text() { return s } } }
const ok = 'true'
const PATH_ENV = { PATH: process.env.PATH as string }

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

const CONFIG = (extra = '') => `version: 1
project: defer-test
default_branch: main
verify:
  full: node scripts/verify.mjs
  quick: node scripts/verify.mjs --quick
  expected_steps: [a, slow, z, db1, db2]
${extra}`
const DEFER_CONFIG = CONFIG(`  deferrable_steps: [slow, db1, db2]
  ci_proof:
    slow: { workflow: .github/workflows/ci.yml, job: slow-job }
    db1: { workflow: .github/workflows/ci.yml, job: db-job }
    db2: { workflow: .github/workflows/ci.yml, job: db-job }
`)

/** Runs runVerify in a fresh temp cwd holding `config` as .claude/pipeline.yml (null = no config file). */
async function run(steps: unknown[], argv: string[] = [], config: string | null = DEFER_CONFIG) {
  const dir = mkdtempSync(join(tmpdir(), 'verify-defer-'))
  dirs.push(dir)
  if (config !== null) {
    mkdirSync(join(dir, '.claude'), { recursive: true })
    writeFileSync(join(dir, '.claude', 'pipeline.yml'), config)
  }
  const out = sink()
  const err = sink()
  const lockDir = join(dir, 'locks')
  const r = await runVerify({ argv, cwd: dir, env: PATH_ENV, steps, lockDir, out, err })
  const reportFile = join(dir, '.verify', 'report.json')
  return {
    ...r,
    dir,
    lockDir,
    out: out.text,
    err: err.text,
    log: (n: string) => (existsSync(join(dir, '.verify', 'logs', `${n}.log`)) ? readFileSync(join(dir, '.verify', 'logs', `${n}.log`), 'utf8') : null),
    report: existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, 'utf8')) : null,
  }
}

/** A step whose command leaves a marker file in the cwd, so a test can tell whether it really ran. */
const marking = (name: string, extra: Record<string, unknown> = {}) => ({ name, cmd: `touch ran-${name}`, ...extra })
const ran = (dir: string, name: string) => existsSync(join(dir, `ran-${name}`))

describe('skipKind on a skipIf skip', () => {
  it("a skipIf skip row carries skipKind 'local'; a step that ran carries no skipKind", async () => {
    const r = await run([{ name: 'a', cmd: ok }, { name: 'slow', cmd: 'exit 7', skipIf: () => ({ run: false, reason: 'nothing changed' }) }, { name: 'z', cmd: ok }])
    expect(r.exitCode).toBe(0)
    const [a, slow, z] = r.report.steps
    expect(slow).toMatchObject({ status: 'skipped', skipKind: 'local', skipReason: 'nothing changed' })
    expect('skipKind' in a).toBe(false)
    expect('skipKind' in z).toBe(false)
  })

  it('a step that skipIf lets run (run: true) has no skipKind either', async () => {
    const r = await run([{ name: 'a', cmd: ok, skipIf: () => ({ run: true, reason: 'dependency changed' }) }])
    expect(r.report.steps[0]).toMatchObject({ status: 'pass', skipCheck: 'dependency changed' })
    expect('skipKind' in r.report.steps[0]).toBe(false)
  })
})

describe('--defer', () => {
  it("skips the named step without running it: skipKind 'ci', the CI workflow#job reason, a log, a [skip] line, exit 0", async () => {
    const r = await run([marking('a'), marking('slow'), marking('z')], ['--defer', 'slow'])
    expect(r.exitCode).toBe(0)
    expect(r.report.ok).toBe(true)
    expect(r.report.mode).toBe('full')
    const reason = 'deferred to CI (.github/workflows/ci.yml#slow-job)'
    const [a, slow, z] = r.report.steps
    expect(slow).toMatchObject({ name: 'slow', status: 'skipped', skipKind: 'ci', skipReason: reason, command: 'touch ran-slow', exitCode: null, errorExcerpt: '' })
    expect(typeof slow.durationMs).toBe('number')
    expect(ran(r.dir, 'slow')).toBe(false)
    expect(r.log('slow')).toBe(`skipped: ${reason}\n`)
    expect(r.out).toContain(`[skip] slow (${reason})`)
    expect(r.out).not.toContain('[run ] slow')
    expect(r.out).toMatch(/verify \(full\): PASS - 2 passed, 1 skipped \(3 steps\)/)
    // the other steps still ran, and carry no skip keys
    expect(ran(r.dir, 'a') && ran(r.dir, 'z')).toBe(true)
    for (const row of [a, z]) for (const k of ['skipKind', 'skipReason', 'skipCheck']) expect(k in row).toBe(false)
  })

  it('accepts a comma list and repeated flags, trimming names and ignoring duplicates', async () => {
    const r = await run([marking('a'), marking('slow'), marking('db1')], ['--defer', 'slow, db1', '--defer', 'slow'])
    expect(r.exitCode).toBe(0)
    expect(r.report.steps.map((s: { status: string }) => s.status)).toEqual(['pass', 'skipped', 'skipped'])
    expect(r.report.steps[2]).toMatchObject({ skipKind: 'ci', skipReason: 'deferred to CI (.github/workflows/ci.yml#db-job)' })
    expect(ran(r.dir, 'slow') || ran(r.dir, 'db1')).toBe(false)
  })

  it('does not call the deferred step env function; a skipIf that says nothing (null) leaves the plain ci deferral', async () => {
    let envCalls = 0
    let skipCalls = 0
    const r = await run([{ name: 'slow', cmd: ok, env: () => { envCalls++; return {} }, skipIf: () => { skipCalls++; return null } }], ['--defer', 'slow'])
    expect(r.exitCode).toBe(0)
    expect(envCalls).toBe(0)
    expect(skipCalls).toBe(1)
    expect(r.report.steps[0]).toMatchObject({ status: 'skipped', skipKind: 'ci' })
    expect('skipCheck' in r.report.steps[0]).toBe(false)
  })

  it('a failure in a later step still fails the run', async () => {
    const r = await run([{ name: 'slow', cmd: ok }, { name: 'z', cmd: 'exit 3' }], ['--defer', 'slow'])
    expect(r.exitCode).toBe(1)
    expect(r.report.steps.map((s: { status: string }) => s.status)).toEqual(['skipped', 'fail'])
  })

  const refused = async (argv: string[], config: string | null = DEFER_CONFIG, steps: unknown[] = [marking('a', { quick: true }), marking('slow'), marking('z')]) => {
    const r = await run(steps, argv, config)
    expect(r.exitCode).toBe(2)
    expect(r.report).toBeNull() // refused before any step or report
    expect(ran(r.dir, 'a') || ran(r.dir, 'slow') || ran(r.dir, 'z')).toBe(false)
    return r
  }

  it('is refused (exit 2) together with --quick', async () => {
    expect((await refused(['--quick', '--defer', 'slow'])).err).toContain('--defer applies to a full run only')
  })

  it('is refused (exit 2) together with --only', async () => {
    expect((await refused(['--only', 'a', '--defer', 'slow'])).err).toContain('--defer applies to a full run only')
  })

  it('is refused (exit 2) for an unknown step name', async () => {
    expect((await refused(['--defer', 'nope'])).err).toContain('unknown or empty step name(s): nope')
  })

  it('is refused (exit 2) for an empty name, bare or inside a list', async () => {
    await refused(['--defer', ''])
    await refused(['--defer', 'slow,'])
    await refused(['--defer', ' '])
  })

  it('is refused (exit 2) for a step that is not in verify.deferrable_steps', async () => {
    const r = await refused(['--defer', 'a'])
    expect(r.err).toContain('--defer a: not allowed')
  })

  it('is refused (exit 2) for a step in deferrable_steps with no ci_proof entry', async () => {
    // config validation rejects this shape, so the config is unusable and nothing is deferrable
    const noProof = CONFIG('  deferrable_steps: [slow]\n  ci_proof:\n    db1: { workflow: .github/workflows/ci.yml, job: db-job }\n')
    const r = await refused(['--defer', 'slow'], noProof)
    expect(r.err).toContain('--defer slow: not allowed')
  })

  it('is refused (exit 2) when the repo has no config at all', async () => {
    expect((await refused(['--defer', 'slow'], null)).err).toContain('--defer slow: not allowed')
  })

  it('is refused (exit 2) when one of several names is not allowed, before anything runs', async () => {
    await refused(['--defer', 'slow,a'])
  })
})

describe('--defer and lockGroup segments', () => {
  const dbSteps = () => [
    marking('a'),
    marking('db1', { lockGroup: 'db' }),
    marking('db2', { lockGroup: 'db' }),
    marking('z'),
  ]

  it('control: a lock group that runs takes the machine lock (the lock dir is created)', async () => {
    const r = await run(dbSteps())
    expect(r.exitCode).toBe(0)
    expect(existsSync(r.lockDir)).toBe(true)
  })

  it('a lock group whose steps are all deferred takes no lock at all', async () => {
    const r = await run(dbSteps(), ['--defer', 'db1,db2'])
    expect(r.exitCode).toBe(0)
    expect(existsSync(r.lockDir)).toBe(false)
    expect(r.report.steps.map((s: { status: string }) => s.status)).toEqual(['pass', 'skipped', 'skipped', 'pass'])
    expect(ran(r.dir, 'db1') || ran(r.dir, 'db2')).toBe(false)
  })

  it('a lock group with only some steps deferred still takes the lock and runs the rest', async () => {
    const r = await run(dbSteps(), ['--defer', 'db1'])
    expect(r.exitCode).toBe(0)
    expect(existsSync(r.lockDir)).toBe(true)
    expect(r.report.steps.map((s: { status: string }) => s.status)).toEqual(['pass', 'skipped', 'pass', 'pass'])
    expect(ran(r.dir, 'db1')).toBe(false)
    expect(ran(r.dir, 'db2')).toBe(true)
  })
})

// A deferred step is never run, but its skipIf is still asked (a full run only): a step its own rule skips stays a 'local' skip (the
// gate accepts that for a skippable step), one that must run because a dependency changed is deferred to CI ('ci' + skipCheck), and one
// that must run for a reason GitHub would not act on is refused: a silent 'ci' row would make the gate wait for a CI run that never starts.
describe('--defer consults the deferred step skipIf', () => {
  const D = ['--defer', 'slow']
  const stepWith = (skipIf: unknown, extra: Record<string, unknown> = {}) => [marking('a'), marking('slow', { skipIf, ...extra }), marking('z')]

  it("skipIf says skip: a 'local' skip with its reason and log, exactly like a step that was not deferred", async () => {
    const r = await run(stepWith(() => ({ run: false, reason: 'no dependency changed', log: 'custom log\n' })), D)
    expect(r.exitCode).toBe(0)
    expect(r.report.steps[1]).toMatchObject({ name: 'slow', status: 'skipped', skipKind: 'local', skipReason: 'no dependency changed' })
    expect(r.log('slow')).toBe('custom log\n')
    expect(r.out).toContain('[skip] slow (no dependency changed)')
    expect(ran(r.dir, 'slow')).toBe(false)
    const plain = await run(stepWith(() => ({ run: false, reason: 'no dependency changed', log: 'custom log\n' })))
    expect(plain.report.steps[1]).toMatchObject({ status: 'skipped', skipKind: 'local', skipReason: 'no dependency changed' })
  })

  it('skipIf says skip without a log: the usual "skipped: <reason>" log', async () => {
    const r = await run(stepWith(() => ({ run: false, reason: 'nothing to do' })), D)
    expect(r.report.steps[1]).toMatchObject({ skipKind: 'local' })
    expect(r.log('slow')).toBe('skipped: nothing to do\n')
  })

  it("skipIf says run for a reason that implies a CI run (kind deps-changed / planned / plan-failed): 'ci' + skipCheck", async () => {
    for (const kind of ['deps-changed', 'planned', 'plan-failed']) {
      const r = await run(stepWith(() => ({ run: true, reason: `why ${kind}`, kind })), D)
      expect(r.exitCode).toBe(0)
      expect(r.report.steps[1]).toMatchObject({ status: 'skipped', skipKind: 'ci', skipReason: 'deferred to CI (.github/workflows/ci.yml#slow-job)', skipCheck: `why ${kind}` })
      expect(r.log('slow')).toBe('skipped: deferred to CI (.github/workflows/ci.yml#slow-job)\n')
      expect(ran(r.dir, 'slow')).toBe(false)
    }
  })

  it('skipIf says run for a reason that implies no CI run (forced / ci-env / no-merge-base / any other kind / no kind): refused, exit 2, names the reason', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ run: true, reason: 'VERIFY_SQL_ARMS=always', kind: 'forced' }, 'VERIFY_SQL_ARMS=always'],
      [{ run: true, reason: 'CI is set: the arms always run in CI', kind: 'ci-env' }, 'CI is set'],
      [{ run: true, reason: 'no merge-base with origin/main', kind: 'no-merge-base' }, 'no merge-base'],
      [{ run: true, reason: 'something new', kind: 'brand-new-kind' }, 'something new'],
      [{ run: true, reason: 'no kind given' }, 'no kind given'],
      [{ run: true, reason: 'SQLARMS_SKIP_FROZEN=off runs every frozen proof locally; CI may skip them', kind: 'frozen-off' }, 'SQLARMS_SKIP_FROZEN=off runs every frozen proof locally'],
    ]
    for (const [answer, reason] of cases) {
      const r = await run(stepWith(() => answer), D)
      expect(r.exitCode).toBe(2)
      expect(r.err).toContain(`cannot defer slow: ${reason}`)
      expect(r.err).toContain('run without --defer')
      expect(r.report.ok).toBe(false)
      expect(r.report.error).toContain('cannot defer slow')
      expect(r.report.steps[1].skipKind).toBeUndefined()
      expect(ran(r.dir, 'slow')).toBe(false)
    }
  })

  it('a non-string kind is junk, not a refusal: stays deferred to CI with a warning', async () => {
    const r = await run(stepWith(() => ({ run: true, reason: 'x', kind: 7 })), D)
    expect(r.exitCode).toBe(0)
    expect(r.report.steps[1]).toMatchObject({ status: 'skipped', skipKind: 'ci' })
    expect(r.report.warnings).toEqual([{ step: 'slow', message: expect.stringContaining('skip check failed') }])
  })

  it("skipIf throws: stays deferred to CI ('ci', never local) and warns", async () => {
    const r = await run(stepWith(() => { throw new Error('boom') }), D)
    expect(r.exitCode).toBe(0)
    expect(r.report.steps[1]).toMatchObject({ status: 'skipped', skipKind: 'ci', skipCheck: 'skip check failed: boom' })
    expect(r.report.warnings).toEqual([{ step: 'slow', message: expect.stringContaining('skip check failed') }])
    expect(r.report.warnings[0].message).toContain('boom')
    expect(r.out).not.toContain('[run ] slow')
  })

  it("skipIf returns junk ({ run: false } with no reason, a string, run: 'yes'): 'ci' + warning, never local", async () => {
    for (const junk of [{ run: false }, { run: false, reason: '  ' }, { run: false, reason: 'r', log: 5 }, 'skip', { run: 'yes', reason: 'r' }]) {
      const r = await run(stepWith(() => junk), D)
      expect(r.exitCode).toBe(0)
      expect(r.report.steps[1]).toMatchObject({ status: 'skipped', skipKind: 'ci' })
      expect(r.report.warnings).toHaveLength(1)
    }
  })

  it("skipIf returns a Promise (even one that later rejects): 'ci' + warning, and no unhandledRejection", async () => {
    const seen: unknown[] = []
    const onRejection = (e: unknown) => { seen.push(e) }
    process.on('unhandledRejection', onRejection)
    try {
      for (const p of [() => Promise.resolve({ run: false, reason: 'async skip' }), () => Promise.reject(new Error('late'))]) {
        const r = await run(stepWith(p), D)
        expect(r.exitCode).toBe(0)
        expect(r.report.steps[1]).toMatchObject({ status: 'skipped', skipKind: 'ci' })
        expect(r.report.warnings).toHaveLength(1)
      }
      await new Promise((res) => setTimeout(res, 20))
    } finally {
      process.off('unhandledRejection', onRejection)
    }
    expect(seen).toEqual([])
  })

  it('a deferred step with no skipIf stays deferred to CI (as before)', async () => {
    const r = await run([marking('a'), marking('slow'), marking('z')], D)
    expect(r.report.steps[1]).toMatchObject({ skipKind: 'ci' })
    expect('skipCheck' in r.report.steps[1]).toBe(false)
    expect(r.report.warnings).toEqual([])
  })

  it('neither the env function nor runCmd of a deferred step is ever called, whatever skipIf says', async () => {
    for (const answer of [{ run: false, reason: 'skip' }, { run: true, reason: 'dep', kind: 'deps-changed' }, null]) {
      let calls = 0
      const bump = () => { calls++; return 'true' }
      const r = await run(stepWith(() => answer, { env: () => { calls++; return {} }, runCmd: bump }), D)
      expect(r.exitCode).toBe(0)
      expect(calls).toBe(0)
      expect(ran(r.dir, 'slow')).toBe(false)
    }
  })

  it('skipIf receives the usual context plus deferred: true', async () => {
    let ctx: Record<string, unknown> | null = null
    const r = await run(stepWith((c: Record<string, unknown>) => { ctx = c; return null }), D)
    expect(r.exitCode).toBe(0)
    expect(ctx).toMatchObject({ mode: 'full', deferred: true })
  })

  it('a lock group whose steps are all deferred still takes no lock when their skipIf says skip', async () => {
    const r = await run([
      marking('db1', { lockGroup: 'db', skipIf: () => ({ run: false, reason: 'unchanged' }) }),
      marking('db2', { lockGroup: 'db' }),
    ], ['--defer', 'db1,db2'])
    expect(r.exitCode).toBe(0)
    expect(existsSync(r.lockDir)).toBe(false)
    expect(r.report.steps.map((s: { skipKind: string }) => s.skipKind)).toEqual(['local', 'ci'])
  })

  it('a refusal for a step in a partly deferred lock group exits 2 before the lock is even taken', async () => {
    const r = await run([
      marking('db1', { lockGroup: 'db', skipIf: () => ({ run: true, reason: 'forced', kind: 'forced' }) }),
      marking('db2', { lockGroup: 'db' }),
    ], ['--defer', 'db1'])
    expect(r.exitCode).toBe(2)
    expect(r.err).toContain('cannot defer db1: forced')
    expect(ran(r.dir, 'db2')).toBe(false)
    expect(existsSync(r.lockDir)).toBe(false)
  })

  it('a refusal happens before ANY step runs: an earlier step neither executes nor leaves a log', async () => {
    const r = await run([
      marking('a'),
      marking('slow', { skipIf: () => ({ run: true, reason: 'VERIFY_SQL_ARMS=always', kind: 'forced' }) }),
      marking('z'),
    ], D)
    expect(r.exitCode).toBe(2)
    expect(r.err).toContain('cannot defer slow: VERIFY_SQL_ARMS=always')
    expect(ran(r.dir, 'a') || ran(r.dir, 'slow') || ran(r.dir, 'z')).toBe(false)
    expect(r.log('a')).toBeNull()
    expect(r.out).not.toContain('[run ] a')
    expect(r.report.steps.map((s: { status: string }) => s.status)).toEqual(['not-run', 'not-run', 'not-run'])
  })

  it('skipIf runs exactly once per deferred step, whatever it answers', async () => {
    const answers: unknown[] = [
      { run: false, reason: 'skip' },
      { run: true, reason: 'dep', kind: 'deps-changed' },
      null,
      { run: false },
      () => { throw new Error('boom') },
    ]
    for (const answer of answers) {
      let calls = 0
      const r = await run(stepWith(() => { calls++; if (typeof answer === 'function') return answer(); return answer }), D)
      expect(r.exitCode).toBe(0)
      expect(calls).toBe(1)
    }
    let refusedCalls = 0
    const r = await run(stepWith(() => { refusedCalls++; return { run: true, reason: 'x', kind: 'forced' } }), D)
    expect(r.exitCode).toBe(2)
    expect(refusedCalls).toBe(1)
  })

  it('every deferred step is judged up front: a later deferred step that refuses stops the run before an earlier deferred one is reported', async () => {
    const r = await run([
      marking('a'),
      marking('db1', { skipIf: () => ({ run: false, reason: 'unchanged' }) }),
      marking('db2', { skipIf: () => ({ run: true, reason: 'ci set', kind: 'ci-env' }) }),
    ], ['--defer', 'db1,db2'])
    expect(r.exitCode).toBe(2)
    expect(r.err).toContain('cannot defer db2: ci set')
    expect(ran(r.dir, 'a')).toBe(false)
  })
})
