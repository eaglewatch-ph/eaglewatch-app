import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sqlArmsRunCmd, sqlArmsSkipIf } from '../lib/sql-arms-step.mjs'
import { STEPS, runVerify } from '../verify.mjs'

// The local full verify may skip `sql-arms` (10-30 minutes) when nothing it reads changed. Two halves:
//   1. the generic `skipIf` step option in runVerify (only in full mode, never trusted when it throws, auditable row/log/summary);
//   2. the REAL sql-arms skipIf (`sqlArmsSkipIf`, scripts/lib/sql-arms-step.mjs) against real throwaway git repos with an origin/main ref.
// A wrong "skip" is a green verify that proves nothing, so most cases here are the ones that must NOT skip.

const sink = () => { let s = ''; return { write: (x: string) => { s += x; return true }, get text() { return s } } }
const ok = 'true' // POSIX sh builtin: the stub step succeeds
const fail7 = 'exit 7'
const PATH_ENV = { PATH: process.env.PATH as string }
// The dependency rule is pinned here, not the cache plan (sql-arms-step.test.ts): a temp repo has no planner to ask.
const NO_CACHE_ENV = { ...PATH_ENV, SQLARMS_CACHE: 'off' }

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const tmp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d }

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const put = (dir: string, rel: string, text = 'x\n') => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text) }

/** A repo whose first commit is also refs/remotes/origin/main; HEAD sits on `branch` (or detached) at that commit. */
function makeRepo({ branch = 'feature', detached = false, withOrigin = true }: { branch?: string; detached?: boolean; withOrigin?: boolean } = {}) {
  const dir = tmp('sql-arms-skip-')
  git(dir, 'init', '-q', '-b', 'main')
  put(dir, '.gitignore', '.verify/\n')
  put(dir, 'docs/notes.md')
  put(dir, 'app/page.tsx')
  put(dir, 'app/old.ts')
  put(dir, 'scripts/sql-arms/010-arm.sql')
  put(dir, 'supabase/migrations/20260101000000_init.sql')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'base')
  const base = git(dir, 'rev-parse', 'HEAD')
  if (withOrigin) git(dir, 'update-ref', 'refs/remotes/origin/main', base)
  if (detached) git(dir, 'checkout', '-q', '--detach')
  else if (branch !== 'main') git(dir, 'checkout', '-q', '-b', branch)
  return { dir, base }
}

/** What a "run the step" answer looks like: the step runs and says why. */
const runs = (reason: string | RegExp, kind: string) => ({ run: true, reason: typeof reason === 'string' ? reason : expect.stringMatching(reason), kind })
// A skip, not a run: sqlArmsSkipIf never returns null, so `not.toBeNull()` would pass for a run too.
const skips = (base: string) => ({ run: false, reason: `no sql-arms dependency changed vs origin/main @ ${base.slice(0, 7)}`, log: expect.any(String) })

const decide = (dir: string, base: string | null, over: Record<string, unknown> = {}) =>
  sqlArmsSkipIf({ cwd: dir, git: { mergeBase: base, head: base }, mode: 'full', ...over, env: { SQLARMS_CACHE: 'off', ...(over.env as Record<string, string> | undefined) } })

describe('the generic skipIf step option', () => {
  const run = async (steps: unknown[], argv: string[] = [], env: Record<string, string> = PATH_ENV) => {
    const dir = tmp('verify-skip-')
    const out = sink()
    const err = sink()
    const r = await runVerify({ argv, cwd: dir, env, steps, lockDir: join(dir, 'locks'), out, err })
    const log = (n: string) => (existsSync(join(dir, '.verify', 'logs', `${n}.log`)) ? readFileSync(join(dir, '.verify', 'logs', `${n}.log`), 'utf8') : null)
    return { ...r, out: out.text, err: err.text, log, report: JSON.parse(readFileSync(join(dir, '.verify', 'report.json'), 'utf8')) }
  }
  const skipping = { run: false, reason: 'nothing changed', log: 'because\nfile-a\nfile-b\n' }

  it('a skipped step is a first-class skipped row with its reason, an audit log, a [skip] line and an honest summary', async () => {
    const r = await run([{ name: 'a', cmd: ok }, { name: 'slow', cmd: fail7, skipIf: () => skipping }, { name: 'z', cmd: ok }])
    expect(r.exitCode).toBe(0)
    expect(r.report.ok).toBe(true)
    const [a, slow, z] = r.report.steps
    expect(slow).toMatchObject({ name: 'slow', status: 'skipped', skipReason: 'nothing changed', command: fail7, exitCode: null, errorExcerpt: '' })
    expect(slow).not.toHaveProperty('skipped')
    expect(slow).not.toHaveProperty('skipCheck')
    expect(typeof slow.durationMs).toBe('number')
    expect(slow.durationMs).toBeLessThan(1000)
    expect(r.log('slow')).toBe('because\nfile-a\nfile-b\n')
    expect(r.out).toContain('[skip] slow (nothing changed)')
    expect(r.out).not.toContain('[run ] slow')
    expect(r.out).not.toContain('[pass] slow')
    expect(r.out).toMatch(/verify \(full\): PASS - 2 passed, 1 skipped \(3 steps\)\. Report: /)
    // steps that ran carry no skip keys at all, and a later step still runs after a skip
    for (const ran of [a, z]) for (const k of ['skipped', 'skipReason', 'skipCheck']) expect(k in ran).toBe(false)
    expect(z).toMatchObject({ status: 'pass', exitCode: 0 })
    expect(r.out).toContain('[run ] z')
  })

  it('a skip needs no log: the log file defaults to the reason; the reason is trimmed', async () => {
    const r = await run([{ name: 'slow', cmd: fail7, skipIf: () => ({ run: false, reason: '  nothing changed  ' }) }])
    expect(r.exitCode).toBe(0)
    expect(r.report.steps[0]).toMatchObject({ status: 'skipped', skipReason: 'nothing changed' })
    expect(r.log('slow')).toBe('skipped: nothing changed\n')
  })

  it('a report with only a skip is ok; the summary counts passes without the skip', async () => {
    const r = await run([{ name: 'slow', cmd: fail7, skipIf: () => skipping }])
    expect(r.report.ok).toBe(true)
    expect(r.out).toMatch(/verify \(full\): PASS - 0 passed, 1 skipped \(1 steps\)/)
  })

  it('with nothing skipped the summary text is unchanged', async () => {
    const r = await run([{ name: 'a', cmd: ok }, { name: 'b', cmd: ok, skipIf: () => null }])
    expect(r.out).toMatch(/verify \(full\): PASS - 2\/2 steps passed\. Report: /)
    expect(r.out).not.toContain('skipped')
    expect(r.report.steps.some((s: Record<string, unknown>) => s.status === 'skipped' || 'skipReason' in s)).toBe(false)
  })

  it('a real failure in a step after a skip still fails the run', async () => {
    const r = await run([{ name: 'slow', cmd: ok, skipIf: () => skipping }, { name: 'z', cmd: fail7 }, { name: 'after', cmd: ok }])
    expect(r.exitCode).toBe(1)
    expect(r.report.ok).toBe(false)
    expect(r.report.steps.map((s: { status: string }) => s.status)).toEqual(['skipped', 'fail', 'not-run'])
    expect(r.out).toMatch(/verify \(full\): FAIL at z - 0 passed, 1 skipped \(3 steps\)/)
  })

  it('is consulted only in full mode: --quick and --only never call it, so the step runs', async () => {
    let calls = 0
    const spy = () => { calls++; return skipping }
    const quick = await run([{ name: 'slow', cmd: ok, quick: true, skipIf: spy }], ['--quick'])
    expect(quick.report.steps[0]).toMatchObject({ status: 'pass', exitCode: 0 })
    expect(quick.report.steps[0].status).toBe('pass')
    const only = await run([{ name: 'slow', cmd: fail7, skipIf: spy }, { name: 'b', cmd: ok }], ['--only', 'slow'])
    expect(only.exitCode).toBe(1)
    expect(only.report.mode).toBe('partial')
    expect(only.report.steps[0]).toMatchObject({ status: 'fail', exitCode: 7 })
    expect(calls).toBe(0)
    const full = await run([{ name: 'slow', cmd: ok, skipIf: spy }])
    expect(full.report.steps[0].status).toBe('skipped')
    expect(calls).toBe(1)
  })

  it('receives cwd, the runVerify env (not process.env), the report git block, the mode and the default branch', async () => {
    let seen: Record<string, unknown> | null = null
    const r = await run([{ name: 'a', cmd: ok, skipIf: (a: Record<string, unknown>) => { seen = a; return null } }], [], { PATH: process.env.PATH as string, MARKER: 'mine' })
    expect(seen).toMatchObject({ mode: 'full', defaultBranch: 'main', env: { MARKER: 'mine' } })
    expect(seen!.git).toEqual(r.report.git)
    expect(typeof seen!.cwd).toBe('string')
  })

  it('a { run: true, reason } answer runs the step and says why: console line and skipCheck, no skip row', async () => {
    const r = await run([{ name: 'a', cmd: ok }, { name: 'slow', cmd: ok, skipIf: () => ({ run: true, reason: 'on main' }) }])
    expect(r.exitCode).toBe(0)
    const [a, slow] = r.report.steps
    expect(slow).toMatchObject({ name: 'slow', status: 'pass', exitCode: 0, skipCheck: 'on main' })
    expect('skipReason' in slow).toBe(false)
    expect('skipCheck' in a).toBe(false)
    expect(r.out).toContain(`[run ] slow: ${ok}  (runs: on main)`)
    expect(r.out).toContain(`[run ] a: ${ok}\n`)
    expect(r.report.warnings).toEqual([])
    expect(r.out).not.toContain('skipped')
  })

  it('a skipIf that answers null runs the step quietly: no skipCheck key, no (runs: …) suffix', async () => {
    const r = await run([{ name: 'slow', cmd: ok, skipIf: () => null }])
    expect('skipCheck' in r.report.steps[0]).toBe(false)
    expect(r.out).not.toContain('(runs:')
  })

  it('a throwing skipIf never skips: the step runs and a warning is recorded', async () => {
    const r = await run([{ name: 'slow', cmd: ok, skipIf: () => { throw new Error('boom') } }])
    expect(r.exitCode).toBe(0)
    expect(r.report.steps[0]).toMatchObject({ status: 'pass', exitCode: 0, skipCheck: 'skip check failed: boom' })
    expect('skipReason' in r.report.steps[0]).toBe(false)
    expect(r.out).toContain('(runs: skip check failed: boom)')
    expect(r.report.warnings).toEqual([{ step: 'slow', message: 'skip check failed, so the step runs: boom' }])
    expect(r.out).toContain('[run ] slow')
  })

  it.each([
    ['a string', () => 'skip'],
    ['the old shape (command, reason, log; no run key)', () => ({ command: 'c', reason: 'r', log: 'l' })],
    ['an object without a run key', () => ({ reason: 'r', log: 'l' })],
    ['true', () => true],
    ['run:true without a reason', () => ({ run: true })],
    ['run:true with an empty reason', () => ({ run: true, reason: '' })],
    ['run:false without a reason', () => ({ run: false, log: 'l' })],
    ['run:false with a blank reason', () => ({ run: false, reason: '  ' })],
    ['run:false with a non-string log', () => ({ run: false, reason: 'r', log: 5 })],
    ['a promise (async skipIf)', () => Promise.resolve({ run: false, reason: 'r' })],
  ])('a junk answer (%s) never skips: the step runs and warns', async (_label, skipIf) => {
    const r = await run([{ name: 'slow', cmd: fail7, skipIf }])
    expect(r.exitCode).toBe(1)
    expect(r.report.steps[0]).toMatchObject({ status: 'fail', exitCode: 7 })
    expect(r.report.warnings[0].message).toMatch(/skip check failed, so the step runs: skipIf must return null, \{ run: true, reason \} or/)
    expect(r.report.steps[0].skipCheck).toMatch(/^skip check failed: skipIf must return null/)
  })

  it('a refused run is still refused: skipIf is never consulted', async () => {
    let calls = 0
    const r = await run([{ name: 'slow', cmd: ok, skipIf: () => { calls++; return skipping } }], [], { ...PATH_ENV, DATABASE_URL: 'postgres://u:p@db.example.com:5432/x' })
    expect(r.exitCode).toBe(2)
    expect(calls).toBe(0)
  })

  it('skipIf must be a function (usage error)', async () => {
    const dir = tmp('verify-skip-')
    const r = await runVerify({ argv: [], cwd: dir, env: PATH_ENV, steps: [{ name: 'a', cmd: ok, skipIf: 'yes' }], out: sink(), err: sink() })
    expect(r.exitCode).toBe(2)
  })
})

describe('the real sql-arms step', () => {
  it('runs the runner directly (not through npm) and carries the skip rule', () => {
    const s = (STEPS as { name: string; cmd: string; quick: boolean; skipIf?: unknown }[]).find((x) => x.name === 'sql-arms')!
    expect(s.cmd).toBe('node scripts/verify-sql-arms.mjs --all')
    expect(s.quick).toBe(false)
    expect(s.skipIf).toBe(sqlArmsSkipIf)
  })
})

describe('sqlArmsSkipIf against real git repos', () => {
  it('skips when only non-dependency files changed vs origin/main, and the log lists them all', () => {
    const { dir, base } = makeRepo()
    put(dir, 'docs/new.md')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'docs')
    const d = decide(dir, base) as { run: boolean; reason: string; log: string }
    expect(d).toMatchObject({ run: false })
    expect(d).not.toHaveProperty('command')
    expect(d.reason).toBe(`no sql-arms dependency changed vs origin/main @ ${base.slice(0, 7)}`)
    expect(d.log).toContain(base)
    expect(d.log).toContain('branch: feature')
    expect(d.log.split('\n')).toContain('docs/new.md')
  })

  it('missing base (no origin/main) runs', () => {
    const { dir } = makeRepo({ withOrigin: false })
    put(dir, 'docs/new.md')
    expect(decide(dir, null)).toEqual(runs('no merge-base with origin/main', 'no-merge-base'))
  })

  it('a git failure runs (bogus base, or not a repository)', () => {
    const { dir } = makeRepo()
    put(dir, 'docs/new.md')
    expect(decide(dir, 'a'.repeat(40))).toEqual(runs(/^git could not list changed files: git diff/, 'git-error'))
    const notRepo = tmp('not-a-repo-')
    expect(decide(notRepo, 'b'.repeat(40))).toEqual(runs('could not tell which branch is checked out', 'no-branch')) // not a repo: branch is unreadable first
  })

  it('an empty diff on a named branch runs (nothing to prove the arms are unaffected)', () => {
    const { dir, base } = makeRepo()
    expect(decide(dir, base)).toEqual(runs('nothing changed vs the merge-base', 'no-changes'))
  })

  it('on main runs, even with a docs-only change', () => {
    const { dir, base } = makeRepo({ branch: 'main' })
    put(dir, 'docs/new.md')
    expect(decide(dir, base)).toEqual(runs('on main', 'default-branch'))
  })

  it('detached HEAD with an unrelated change skips (a detached head is not on main)', () => {
    const { dir, base } = makeRepo({ detached: true })
    put(dir, 'docs/new.md')
    expect(decide(dir, base)).toEqual(skips(base))
  })

  it('does not skip when the branch cannot be read', () => {
    const { dir, base } = makeRepo()
    put(dir, 'docs/new.md')
    expect(decide(dir, base, { branchOf: () => null })).toEqual(runs('could not tell which branch is checked out', 'no-branch'))
  })

  const edits: [string, (dir: string) => void, string | null][] = [
    // [label, change, the dependency it must trip (null = a non-dependency path)]
    ['staged new file', (d) => { put(d, 'lib/a.ts'); git(d, 'add', 'lib/a.ts') }, null],
    ['unstaged edit', (d) => put(d, 'app/page.tsx', 'changed\n'), null],
    ['untracked file', (d) => put(d, 'lib/untracked.ts'), null],
    ['deleted tracked file', (d) => unlinkSync(join(d, 'app/old.ts')), null],
    ['renamed non-dep file', (d) => { git(d, 'mv', 'app/old.ts', 'app/new.ts') }, null],
    ['staged dependency', (d) => { put(d, 'supabase/migrations/20260102000000_x.sql'); git(d, 'add', '-A') }, 'supabase/migrations/20260102000000_x.sql'],
    ['unstaged dependency edit', (d) => put(d, 'scripts/sql-arms/010-arm.sql', 'changed\n'), 'scripts/sql-arms/010-arm.sql'],
    ['untracked dependency', (d) => put(d, 'scripts/sql-arms/020-new.sql'), 'scripts/sql-arms/020-new.sql'],
    ['deleted dependency', (d) => unlinkSync(join(d, 'supabase/migrations/20260101000000_init.sql')), 'supabase/migrations/20260101000000_init.sql'],
    ['dependency renamed away', (d) => { mkdirSync(join(d, 'docs'), { recursive: true }); renameSync(join(d, 'scripts/sql-arms/010-arm.sql'), join(d, 'docs/moved.sql')) }, 'scripts/sql-arms/010-arm.sql'],
    ['dependency renamed away (git mv, staged)', (d) => { git(d, 'mv', 'scripts/sql-arms/010-arm.sql', 'docs/moved.sql') }, 'scripts/sql-arms/010-arm.sql'],
    ['the sql-arms step module', (d) => put(d, 'scripts/lib/sql-arms-step.mjs'), 'scripts/lib/sql-arms-step.mjs'],
    // CI calls the runner directly, so verify.mjs cannot change what CI proves: it is no longer an input (spec §6)
    ['the verify script itself (no longer an input)', (d) => put(d, 'scripts/verify.mjs'), null],
  ]
  it.each(edits)('%s', (_label, edit, dep) => {
    const { dir, base } = makeRepo()
    edit(dir)
    const d = decide(dir, base)
    if (dep === null) {
      expect(d, 'a non-dependency change must skip').toEqual(skips(base))
    } else {
      expect(d, `a change to ${dep} must run the arms, naming it`).toEqual(runs(`a sql-arms dependency changed: ${dep}`, 'deps-changed'))
    }
  })

  it('a committed dependency change runs, and so does one hidden among many unrelated files', () => {
    const { dir, base } = makeRepo()
    for (let i = 0; i < 30; i++) put(dir, `lib/f${i}.ts`)
    put(dir, 'docs/audits/2026-10-01-x.md')
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'mixed')
    expect(decide(dir, base)).toEqual(runs('a sql-arms dependency changed: docs/audits/2026-10-01-x.md', 'deps-changed'))
  })

  it('VERIFY_SQL_ARMS=always runs; CI set runs; any other value does not force a run', () => {
    const { dir, base } = makeRepo()
    put(dir, 'docs/new.md')
    expect(decide(dir, base, { env: { VERIFY_SQL_ARMS: 'always' } })).toEqual(runs('VERIFY_SQL_ARMS=always', 'forced'))
    expect(decide(dir, base, { env: { CI: '1' } })).toEqual(runs('CI is set: the arms always run in CI', 'ci-env'))
    expect(decide(dir, base, { env: { CI: 'true' } })).toEqual(runs('CI is set: the arms always run in CI', 'ci-env'))
    expect(decide(dir, base, { env: { VERIFY_SQL_ARMS: 'auto', CI: '' } })).toEqual(skips(base))
  })

  it('never skips outside a full run', () => {
    const { dir, base } = makeRepo()
    put(dir, 'docs/new.md')
    expect(decide(dir, base, { mode: 'quick' })).toEqual(runs('mode is quick, not full: only the full verify may skip', 'not-full'))
    expect(decide(dir, base, { mode: 'partial' })).toEqual(runs('mode is partial, not full: only the full verify may skip', 'not-full'))
  })

  it('honours a non-main default branch', () => {
    const { dir, base } = makeRepo({ branch: 'trunk' })
    put(dir, 'docs/new.md')
    expect(decide(dir, base)).toEqual(skips(base)) // trunk is not "main" by default
    expect(decide(dir, base, { defaultBranch: 'trunk' })).toEqual(runs('on trunk', 'default-branch'))
  })
})

describe('runVerify with the real sql-arms skipIf (the cmd would fail if it ran)', () => {
  const realStep = () => ({ name: 'sql-arms', cmd: fail7, quick: false, skipIf: sqlArmsSkipIf })
  const run = async (dir: string, argv: string[] = [], env: Record<string, string> = NO_CACHE_ENV, steps: unknown[] = [{ name: 'first', cmd: ok }, realStep(), { name: 'last', cmd: ok }]) => {
    const out = sink()
    const r = await runVerify({ argv, cwd: dir, env, steps, lockDir: join(dir, 'locks'), out, err: sink() })
    return { ...r, out: out.text, report: JSON.parse(readFileSync(join(dir, '.verify', 'report.json'), 'utf8')), log: existsSync(join(dir, '.verify', 'logs', 'sql-arms.log')) ? readFileSync(join(dir, '.verify', 'logs', 'sql-arms.log'), 'utf8') : '' }
  }
  const committedDocs = () => {
    const repo = makeRepo()
    put(repo.dir, 'docs/new.md')
    git(repo.dir, 'add', '-A')
    git(repo.dir, 'commit', '-q', '-m', 'docs')
    return repo
  }

  it('skips: the failing command never ran, the report and log are auditable, later steps ran', async () => {
    const { dir, base } = committedDocs()
    const r = await run(dir)
    expect(r.exitCode).toBe(0)
    expect(r.report.git.mergeBase).toBe(base)
    const row = r.report.steps[1]
    expect(row).toMatchObject({ name: 'sql-arms', status: 'skipped', exitCode: null, errorExcerpt: '', skipReason: `no sql-arms dependency changed vs origin/main @ ${base.slice(0, 7)}`, command: fail7 })
    expect(r.report.steps[2]).toMatchObject({ name: 'last', status: 'pass', exitCode: 0 })
    expect(r.out).toContain(`[skip] sql-arms (no sql-arms dependency changed vs origin/main @ ${base.slice(0, 7)})`)
    expect(r.out).toMatch(/verify \(full\): PASS - 2 passed, 1 skipped \(3 steps\)/)
    expect(r.log).toContain(`base (merge-base with origin/main): ${base}`)
    expect(r.log).toContain(`head: ${r.report.git.head}`)
    expect(r.log).toContain('branch: feature')
    expect(r.log.split('\n')).toContain('docs/new.md')
  })

  it('runs (and fails with the real exit code) when a dependency changed', async () => {
    const { dir } = committedDocs()
    put(dir, 'supabase/migrations/20260103000000_new.sql')
    const r = await run(dir)
    expect(r.exitCode).toBe(1)
    expect(r.report.steps[1]).toMatchObject({ status: 'fail', exitCode: 7, skipCheck: 'a sql-arms dependency changed: supabase/migrations/20260103000000_new.sql' })
    expect('skipReason' in r.report.steps[1]).toBe(false)
    expect('skipCheck' in r.report.steps[0]).toBe(false)
    expect(r.out).toContain(`[run ] sql-arms: ${fail7}  (runs: a sql-arms dependency changed: supabase/migrations/20260103000000_new.sql)`)
    expect(r.report.steps[2].status).toBe('not-run')
  })

  it('--only sql-arms always runs', async () => {
    const { dir } = committedDocs()
    const r = await run(dir, ['--only', 'sql-arms'])
    expect(r.exitCode).toBe(1)
    expect(r.report.steps[0]).toMatchObject({ status: 'fail', exitCode: 7 })
  })

  it('--quick does not even select it', async () => {
    const { dir } = committedDocs()
    const r = await run(dir, ['--quick'], PATH_ENV, [{ name: 'first', cmd: ok, quick: true }, realStep()])
    expect(r.report.steps.map((s: { name: string }) => s.name)).toEqual(['first'])
  })

  it('VERIFY_SQL_ARMS=always and CI=1 in the runVerify env run it', async () => {
    const { dir } = committedDocs()
    for (const extra of [{ VERIFY_SQL_ARMS: 'always' }, { CI: '1' }] as Record<string, string>[]) {
      const r = await run(dir, [], { ...NO_CACHE_ENV, ...extra })
      expect(r.exitCode, JSON.stringify(extra)).toBe(1)
      expect(r.report.steps[1]).toMatchObject({ status: 'fail', exitCode: 7, skipCheck: 'VERIFY_SQL_ARMS' in extra ? 'VERIFY_SQL_ARMS=always' : 'CI is set: the arms always run in CI' })
    }
  })

  it('no origin/main at all runs it (no merge-base in the report)', async () => {
    const repo = makeRepo({ withOrigin: false })
    const r = await run(repo.dir)
    expect(r.report.git.mergeBase).toBeNull()
    expect(r.exitCode).toBe(1)
    expect(r.report.steps[1]).toMatchObject({ status: 'fail', exitCode: 7, skipCheck: 'no merge-base with origin/main' })
  })

  it('a clean checkout of the base on a named branch (empty diff) runs it', async () => {
    const { dir } = makeRepo()
    const r = await run(dir)
    expect(r.report.git.mergeBase).toBe(r.report.git.head)
    expect(r.report.steps[1]).toMatchObject({ status: 'fail', exitCode: 7, skipCheck: 'nothing changed vs the merge-base' })
  })

  it('on main it runs it', async () => {
    const { dir } = makeRepo({ branch: 'main' })
    put(dir, 'docs/new.md')
    const r = await run(dir)
    expect(r.report.steps[1]).toMatchObject({ status: 'fail', exitCode: 7, skipCheck: 'on main' })
  })
})

// The command a FULL run executes once the skip rule said "run": `--skip-frozen --base <merge-base>` where that is safe (the
// frozen proofs of batches already on prod are skipped when their inputs did not change), plain `--all` everywhere else.
describe('sqlArmsRunCmd: which sql-arms command a full run executes', () => {
  const PLAIN = 'node scripts/verify-sql-arms.mjs --all'
  const MB = 'c'.repeat(40)
  const pick = (over: Record<string, unknown> = {}) =>
    sqlArmsRunCmd({ cwd: '/nowhere', env: {}, git: { mergeBase: MB }, mode: 'full', branchOf: () => 'feature', ...over })

  it('the real step carries it, and its default cmd stays the plain run', () => {
    const s = (STEPS as { name: string; cmd: string; runCmd?: unknown }[]).find((x) => x.name === 'sql-arms')!
    expect(s.runCmd).toBe(sqlArmsRunCmd)
    expect(s.cmd).toBe(PLAIN)
  })

  it('a feature branch with a merge-base skips frozen proofs against that merge-base', () => {
    expect(pick()).toBe(`${PLAIN} --skip-frozen --base ${MB}`)
    expect(pick({ env: { SQLARMS_SKIP_FROZEN: 'on' } })).toBe(`${PLAIN} --skip-frozen --base ${MB}`)
  })

  it.each([
    ['quick mode', { mode: 'quick' }],
    ['partial mode', { mode: 'partial' }],
    ['no mode', { mode: undefined }],
    ['CI set', { env: { CI: 'true' } }],
    ['the forced run', { env: { VERIFY_SQL_ARMS: 'always' } }],
    ['the revocation switch', { env: { SQLARMS_SKIP_FROZEN: 'off' } }],
    ['no merge-base', { git: { mergeBase: null } }],
    ['no git info', { git: undefined }],
    ['a merge-base that is not a full sha', { git: { mergeBase: 'abc1234' } }],
    ['a merge-base with shell metacharacters', { git: { mergeBase: `${'a'.repeat(39)};` } }],
    ['the default branch', { branchOf: (): string | null => 'main' }],
    ['a non-default default branch', { branchOf: (): string | null => 'trunk', defaultBranch: 'trunk' }],
    ['a detached HEAD (branch unknown)', { branchOf: (): string | null => null }],
  ])('plain --all for %s', (_label, over) => {
    expect(pick(over as Record<string, unknown>)).toBe(PLAIN)
  })

  it('an empty CI variable does not count as CI', () => {
    expect(pick({ env: { CI: '' } })).toBe(`${PLAIN} --skip-frozen --base ${MB}`)
  })

  describe('inside runVerify', () => {
    const run = async (step: Record<string, unknown>, argv: string[] = []) => {
      const dir = tmp('verify-runcmd-')
      const out = sink()
      const r = await runVerify({ argv, cwd: dir, env: PATH_ENV, steps: [step], lockDir: join(dir, 'locks'), out, err: sink() })
      return { ...r, out: out.text, report: JSON.parse(readFileSync(join(dir, '.verify', 'report.json'), 'utf8')) }
    }

    it('a full run executes the command runCmd chose, and the console and report row show it', async () => {
      const r = await run({ name: 'a', cmd: fail7, runCmd: () => 'echo chosen' })
      expect(r.exitCode).toBe(0)
      expect(r.report.steps[0]).toMatchObject({ status: 'pass', exitCode: 0, command: 'echo chosen' })
      expect(r.out).toContain('[run ] a: echo chosen')
    })

    it('receives the report git block, the mode and the env', async () => {
      let seen: Record<string, unknown> | undefined
      await run({ name: 'a', cmd: ok, runCmd: (o: Record<string, unknown>) => { seen = o; return null } })
      expect(seen).toMatchObject({ mode: 'full', defaultBranch: 'main' })
      expect(seen!.git).toBeDefined()
      expect((seen!.env as Record<string, string>).PATH).toBe(PATH_ENV.PATH)
    })

    it.each([
      ['throws', () => { throw new Error('boom') }, /runCmd failed, so the plain command runs: boom/],
      ['answers with junk', () => 42, /runCmd failed, so the plain command runs: runCmd must return a non-empty string/],
      ['answers with an empty string', () => '  ', /runCmd must return a non-empty string/],
    ])('a runCmd that %s leaves the plain cmd in place and is a warning', async (_label, runCmd, msg) => {
      const r = await run({ name: 'a', cmd: ok, runCmd })
      expect(r.exitCode).toBe(0)
      expect(r.report.steps[0].command).toBe(ok)
      expect(r.report.warnings).toEqual([{ step: 'a', message: expect.stringMatching(msg) }])
    })

    it('null or undefined leaves the plain cmd in place without a warning', async () => {
      for (const runCmd of [() => null, () => undefined]) {
        const r = await run({ name: 'a', cmd: ok, runCmd })
        expect(r.report.steps[0].command).toBe(ok)
        expect(r.report.warnings).toEqual([])
      }
    })

    it('is never consulted outside the full mode (--quick, --only)', async () => {
      let calls = 0
      const step = { name: 'a', cmd: ok, quick: true, runCmd: () => { calls++; return 'echo chosen' } }
      const q = await run(step, ['--quick'])
      const o = await run(step, ['--only', 'a'])
      expect(calls).toBe(0)
      expect(q.report.steps[0].command).toBe(ok)
      expect(o.report.steps[0].command).toBe(ok)
    })

    it('runCmd must be a function (usage error)', async () => {
      const dir = tmp('verify-runcmd-')
      const r = await runVerify({ argv: [], cwd: dir, env: PATH_ENV, steps: [{ name: 'a', cmd: ok, runCmd: 'echo' }], out: sink(), err: sink() })
      expect(r.exitCode).toBe(2)
    })

    it('a step skipped by skipIf never consults runCmd', async () => {
      let calls = 0
      const r = await run({ name: 'a', cmd: fail7, skipIf: () => ({ run: false, reason: 'r', log: '' }), runCmd: () => { calls++; return 'echo chosen' } })
      expect(calls).toBe(0)
      expect(r.report.steps[0]).toMatchObject({ status: 'skipped', skipReason: 'r', command: fail7 })
    })
  })
})

// The cache plan through runVerify: a stand-in for scripts/verify-sql-arms-cached.mjs in a throwaway repo (the real wrapper is pinned
// in verify-sql-arms-cached.test.ts), so what is proved here is the plumbing: skipIf asks it, validates what it printed, and the
// report row and the command runVerify executes follow the plan.
describe('runVerify with the cache plan (a stand-in wrapper in the repo)', () => {
  const PLAN_CMD = 'node scripts/verify-sql-arms-cached.mjs --plan .verify/sql-arms-plan.json'
  const KEY = 'a'.repeat(64)
  const WRAPPER = [
    "const a = process.argv.slice(2)",
    "if (a.includes('--make-plan')) { if (process.env.FAKE_PLAN_FAIL) { console.error('cannot make a plan: ' + process.env.FAKE_PLAN_FAIL); process.exit(2) } process.stdout.write(process.env.FAKE_PLAN + '\\n'); process.exit(0) }",
    "console.log('ran plan ' + a.join(' '))",
  ].join('\n')
  const setup = () => {
    const repo = makeRepo()
    put(repo.dir, 'scripts/verify-sql-arms-cached.mjs', WRAPPER)
    put(repo.dir, 'scripts/sql-arms/a.mjs', '')
    put(repo.dir, 'scripts/sql-arms/b.mjs', '')
    return repo
  }
  const cached = (name: string) => ({ name, key: KEY, attemptId: 'x', startSeq: 1, passedAt: '2026-10-19T00:00:00.000Z', branch: 'feat', head: 'abcdef1234' })
  const planFor = (base: string, part: { cached: string[]; run: string[] }) =>
    JSON.stringify({ v: 1, base, flags: { frozenSkip: true, read: true, publish: true }, inventory: ['a.mjs', 'b.mjs'], cached: part.cached.map(cached), frozen: [], run: part.run.map((name) => ({ name, key: KEY, why: 'no cached pass' })), shared: KEY })
  const run = async (dir: string, extraEnv: Record<string, string>) => {
    const out = sink()
    const steps = [{ name: 'sql-arms', cmd: fail7, quick: false, skipIf: sqlArmsSkipIf, runCmd: sqlArmsRunCmd }, { name: 'last', cmd: ok, quick: false }]
    const r = await runVerify({ argv: [], cwd: dir, env: { ...PATH_ENV, ...extraEnv }, steps, lockDir: join(dir, 'locks'), out, err: sink() })
    const logFile = join(dir, '.verify', 'logs', 'sql-arms.log')
    return { ...r, out: out.text, report: JSON.parse(readFileSync(join(dir, '.verify', 'report.json'), 'utf8')), log: existsSync(logFile) ? readFileSync(logFile, 'utf8') : '' }
  }

  it('every spec cached: the row is skipped with the cache reason, the log lists the specs, the failing command never ran', async () => {
    const { dir, base } = setup()
    const r = await run(dir, { FAKE_PLAN: planFor(base, { cached: ['a.mjs', 'b.mjs'], run: [] }) })
    expect(r.exitCode).toBe(0)
    expect(r.report.steps[0]).toMatchObject({ name: 'sql-arms', status: 'skipped', skipReason: 'all 2 specs cached or frozen (2 cached, 0 frozen)', command: fail7 })
    expect(r.log).toContain('a.mjs  cached')
    expect(r.log).toContain('b.mjs  cached')
    expect(r.out).toContain('[skip] sql-arms (all 2 specs cached or frozen (2 cached, 0 frozen))')
  })

  it('specs to run: the step executes the wrapper on the written plan, and the row says it was planned', async () => {
    const { dir, base } = setup()
    const plan = planFor(base, { cached: ['a.mjs'], run: ['b.mjs'] })
    const r = await run(dir, { FAKE_PLAN: plan })
    expect(r.exitCode).toBe(0)
    expect(r.report.steps[0]).toMatchObject({ status: 'pass', command: PLAN_CMD, skipCheck: 'planned: 1 of 2 specs cached, 0 frozen; running 1' })
    expect(JSON.parse(readFileSync(join(dir, '.verify', 'sql-arms-plan.json'), 'utf8'))).toEqual(JSON.parse(plan))
    expect(r.log).toContain('ran plan --plan .verify/sql-arms-plan.json')
  })

  it('a planner that fails: the step runs today\'s command and the row says the plan failed', async () => {
    const { dir, base } = setup()
    const r = await run(dir, { FAKE_PLAN: '', FAKE_PLAN_FAIL: 'stale frozen registry' })
    expect(r.report.steps[0].skipCheck).toBe('cache plan failed: exit 2: cannot make a plan: stale frozen registry')
    expect(r.report.steps[0].command).toBe(`node scripts/verify-sql-arms.mjs --all --skip-frozen --base ${base}`)
  })

  it('SQLARMS_CACHE=off never asks the planner and runs today\'s command', async () => {
    const { dir, base } = setup()
    const r = await run(dir, { SQLARMS_CACHE: 'off', FAKE_PLAN_FAIL: 'must not be asked', FAKE_PLAN: '' })
    expect(r.report.steps[0].skipCheck).toMatch(/^a sql-arms dependency changed: /)
    expect(r.report.steps[0].command).toBe(`node scripts/verify-sql-arms.mjs --all --skip-frozen --base ${base}`)
  })
})
