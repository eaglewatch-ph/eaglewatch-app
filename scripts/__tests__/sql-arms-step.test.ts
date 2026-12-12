import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SQL_ARMS_STEP, spawnMakePlan, sqlArmsPermissions, sqlArmsRunCmd, sqlArmsSkipIf, sqlArmsTimeoutMs } from '../lib/sql-arms-step.mjs'
import { STEPS } from '../verify.mjs'

// The sql-arms verify step (scripts/lib/sql-arms-step.mjs): the three cache permissions of the spec's §3 table, the plan
// path of skipIf/runCmd (§5), and the move out of verify.mjs (§6). The dependency rule and today's runCmd answers are
// pinned further in verify-sql-arms-skip.test.ts; this file pins what the cache adds.

const MB = 'c'.repeat(40)
const KEY = 'a'.repeat(64)
const PLAIN = 'node scripts/verify-sql-arms.mjs --all'
const PLAN_CMD = 'node scripts/verify-sql-arms-cached.mjs --plan .verify/sql-arms-plan.json'
const NAMES = ['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs']

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
/** A worktree stand-in: scripts/sql-arms/<names>.mjs is all listSpecs and the plan file need. */
const tree = (names: string[] = NAMES) => {
  const dir = mkdtempSync(join(tmpdir(), 'sql-arms-step-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'scripts', 'sql-arms'), { recursive: true })
  for (const n of names) writeFileSync(join(dir, 'scripts', 'sql-arms', n), '')
  return dir
}

type Flags = { frozenSkip: boolean; read: boolean; publish: boolean }
type Row = Record<string, unknown>
const cachedRow = (name: string): Row => ({ name, key: KEY, attemptId: 'x', startSeq: 1, passedAt: '2026-10-19T00:00:00.000Z', branch: 'feat', head: 'abcdef1234' })
/** A well-formed plan over `inventory` (defaults to NAMES): `cached` / `frozen` / `run` name the partition. */
const planOf = (flags: Flags, part: { cached?: string[]; frozen?: string[]; run?: string[] }, inventory = NAMES, over: Row = {}) => ({
  v: 1,
  base: MB,
  flags,
  inventory,
  cached: (part.cached ?? []).map(cachedRow),
  frozen: part.frozen ?? [],
  run: (part.run ?? []).map((name) => ({ name, key: KEY, why: 'no cached pass' })),
  shared: KEY,
  ...over,
})

const FEATURE = { frozenSkip: true, read: true, publish: true }
/** skipIf over a fake tree where the dependency rule says "run" (a dependency changed), with an injected planner. */
const decide = (dir: string, makePlanSync: (o: Record<string, unknown>) => unknown, over: Record<string, unknown> = {}) =>
  sqlArmsSkipIf({
    cwd: dir,
    env: {},
    git: { mergeBase: MB, head: 'd'.repeat(40) },
    mode: 'full',
    list: () => ({ ok: true, paths: ['supabase/migrations/20261001000000_x.sql'] }),
    branchOf: () => 'feature',
    makePlanSync,
    ...over,
  })

describe('sqlArmsPermissions: the §3 table', () => {
  const perm = (over: Record<string, unknown> = {}) =>
    sqlArmsPermissions({ mode: 'full', env: {}, mergeBase: MB, branch: 'feature', defaultBranch: 'main', ...over })
  const NONE = { wrapper: false, frozenSkip: false, read: false, publish: false }

  it('a feature branch with a merge-base: wrapper, frozen skip, read and publish', () => {
    expect(perm()).toEqual({ wrapper: true, frozenSkip: true, read: true, publish: true })
  })
  it('CI set (any mode): nothing; an empty CI does not count', () => {
    expect(perm({ env: { CI: 'true' } })).toEqual(NONE)
    expect(perm({ env: { CI: '1' }, mode: 'quick' })).toEqual(NONE)
    expect(perm({ env: { CI: '' } })).toEqual({ wrapper: true, frozenSkip: true, read: true, publish: true })
  })
  it.each([['quick'], ['partial'], [undefined]])('mode %s: nothing', (mode) => {
    expect(perm({ mode })).toEqual(NONE)
  })
  it('SQLARMS_CACHE=off: no wrapper, so no read and no publish (today\'s command decides frozen skipping)', () => {
    expect(perm({ env: { SQLARMS_CACHE: 'off' } })).toEqual({ wrapper: false, frozenSkip: true, read: false, publish: false })
    expect(perm({ env: { SQLARMS_CACHE: 'off', SQLARMS_SKIP_FROZEN: 'off' } })).toEqual(NONE)
    expect(perm({ env: { SQLARMS_CACHE: 'off' }, branch: 'main' })).toEqual(NONE)
  })
  it('the default branch: publish only; every spec executes', () => {
    expect(perm({ branch: 'main' })).toEqual({ wrapper: true, frozenSkip: false, read: false, publish: true })
    expect(perm({ branch: 'trunk', defaultBranch: 'trunk' })).toEqual({ wrapper: true, frozenSkip: false, read: false, publish: true })
  })
  it('VERIFY_SQL_ARMS=always: the same as the default branch, on any branch', () => {
    expect(perm({ env: { VERIFY_SQL_ARMS: 'always' } })).toEqual({ wrapper: true, frozenSkip: false, read: false, publish: true })
    expect(perm({ env: { VERIFY_SQL_ARMS: 'always' }, branch: 'main' })).toEqual({ wrapper: true, frozenSkip: false, read: false, publish: true })
  })
  it('a feature branch with SQLARMS_SKIP_FROZEN=off: read and publish, but no frozen skip', () => {
    expect(perm({ env: { SQLARMS_SKIP_FROZEN: 'off' } })).toEqual({ wrapper: true, frozenSkip: false, read: true, publish: true })
  })
  it('other values of the switches do not count', () => {
    expect(perm({ env: { SQLARMS_CACHE: 'on', SQLARMS_SKIP_FROZEN: 'on', VERIFY_SQL_ARMS: 'auto' } })).toEqual({ wrapper: true, frozenSkip: true, read: true, publish: true })
  })
  it.each([
    ['no merge-base', { mergeBase: null }],
    ['an undefined merge-base', { mergeBase: undefined }],
    ['a short merge-base', { mergeBase: 'abc1234' }],
    ['a merge-base with shell metacharacters', { mergeBase: `${'a'.repeat(39)};` }],
    ['an upper-case merge-base', { mergeBase: 'C'.repeat(40) }],
    ['an unknown branch (null)', { branch: null }],
    ['an unknown branch (empty)', { branch: '' }],
  ])('%s: no wrapper (today\'s rule decides)', (_label, over) => {
    expect(perm(over)).toMatchObject({ wrapper: false, read: false, publish: false })
  })
  it('no merge-base on the default branch or forced still never reaches the wrapper', () => {
    expect(perm({ mergeBase: null, branch: 'main' }).wrapper).toBe(false)
    expect(perm({ mergeBase: null, env: { VERIFY_SQL_ARMS: 'always' } }).wrapper).toBe(false)
  })
})

describe('sqlArmsSkipIf: the plan path', () => {
  it('the dependency skip still comes first and never plans', () => {
    const dir = tree()
    let planned = 0
    const d = decide(dir, () => { planned++; return null }, { list: () => ({ ok: true, paths: ['docs/notes.md'] }) })
    expect(planned).toBe(0)
    expect(d).toMatchObject({ run: false, reason: `no sql-arms dependency changed vs origin/main @ ${MB.slice(0, 7)}` })
  })

  it('an all-cached-or-frozen plan skips, says so, and lists every spec', () => {
    const dir = tree()
    const d = decide(dir, () => planOf(FEATURE, { cached: ['a.mjs', 'b.mjs', 'c.mjs'], frozen: ['d.mjs'] })) as { run: boolean; reason: string; log: string }
    expect(d.run).toBe(false)
    expect(d.reason).toBe('all 4 specs cached or frozen (3 cached, 1 frozen)')
    for (const n of NAMES) expect(d.log, n).toContain(n)
    expect(d.log).toContain(KEY.slice(0, 12))
    expect(d.log).toContain('abcdef1')
    expect(d.log).toMatch(/d\.mjs\s+frozen/)
    // a skip leaves nothing for runCmd: the plan was not kept
    expect(sqlArmsRunCmd({ cwd: dir, env: {}, git: { mergeBase: MB }, mode: 'full', branchOf: () => 'feature' })).toBe(`${PLAIN} --skip-frozen --base ${MB}`)
  })

  it('a plan with specs to run runs the step and says what was planned', () => {
    const dir = tree()
    const d = decide(dir, () => planOf(FEATURE, { cached: ['a.mjs', 'b.mjs'], frozen: ['c.mjs'], run: ['d.mjs'] }))
    expect(d).toEqual({ run: true, reason: 'planned: 2 of 4 specs cached, 1 frozen; running 1', kind: 'planned' })
  })

  it('passes the planner the cwd, env, merge-base and the permissions', () => {
    const dir = tree()
    let seen: Record<string, unknown> | undefined
    decide(dir, (o) => { seen = o; return planOf(FEATURE, { run: NAMES }) }, { env: { MARK: '1' } })
    expect(seen).toMatchObject({ cwd: dir, base: MB, flags: FEATURE })
    expect((seen!.env as Record<string, string>).MARK).toBe('1')
  })

  it('plans the flags the permissions allow (main: publish only)', () => {
    const dir = tree()
    let flags: unknown
    const main = { frozenSkip: false, read: false, publish: true }
    const d = decide(dir, (o) => { flags = o.flags; return planOf(main, { run: NAMES }) }, { branchOf: () => 'main' })
    expect(flags).toEqual(main)
    // the plan ran, but on the default branch no CI run of the arms follows: the kind is the dependency answer's, so --defer refuses it
    expect(d).toEqual({ run: true, reason: 'planned: 0 of 4 specs cached, 0 frozen; running 4', kind: 'default-branch' })
  })

  it.each([
    ['a planner that throws', () => { throw new Error('exit 2: cannot make a plan') }, /^cache plan failed: exit 2: cannot make a plan$/],
    ['a plan that is not an object', () => null, /^cache plan failed: invalid plan: plan is not an object/],
    ['a plan for another inventory', () => planOf(FEATURE, { run: ['a.mjs', 'b.mjs'] }, ['a.mjs', 'b.mjs']), /^cache plan failed: invalid plan: inventory changed/],
    ['a plan that leaves a spec out of every list', () => planOf(FEATURE, { run: ['a.mjs', 'b.mjs', 'c.mjs'] }), /^cache plan failed: invalid plan: d\.mjs is in none of/],
    ['a plan with other flags', () => planOf({ ...FEATURE, read: false }, { run: NAMES }), /^cache plan failed: invalid plan: plan flags differ/],
    ['a plan for another merge-base', () => planOf(FEATURE, { run: NAMES }, NAMES, { base: 'd'.repeat(40) }), /^cache plan failed: invalid plan: plan base/],
    ['a plan with a bad key', () => planOf(FEATURE, { run: NAMES }, NAMES, { run: NAMES.map((name) => ({ name, key: 'nope', why: 'x' })) }), /^cache plan failed: invalid plan: .*key/],
  ])('%s: runs with "cache plan failed", and runCmd falls back to today\'s command', (_label, plan, reason) => {
    const dir = tree()
    const d = decide(dir, plan as () => unknown) as { run: boolean; reason: string }
    expect(d.run).toBe(true)
    expect(d.reason).toMatch(reason as RegExp)
    expect(sqlArmsRunCmd({ cwd: dir, env: {}, git: { mergeBase: MB }, mode: 'full', branchOf: () => 'feature' })).toBe(`${PLAIN} --skip-frozen --base ${MB}`)
    expect(existsSync(join(dir, '.verify', 'sql-arms-plan.json'))).toBe(false)
  })

  it('a spec directory that cannot be listed is a plan failure, not a crash', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sql-arms-step-empty-'))
    dirs.push(dir)
    const d = decide(dir, () => planOf(FEATURE, { run: NAMES })) as { reason: string }
    expect(d.reason).toMatch(/^cache plan failed: /)
  })

  it('never plans when the wrapper is not allowed: the dependency answer stands', () => {
    const dir = tree()
    let planned = 0
    const plan = () => { planned++; return planOf(FEATURE, { run: NAMES }) }
    const dep = { run: true, reason: 'a sql-arms dependency changed: supabase/migrations/20261001000000_x.sql', kind: 'deps-changed' }
    expect(decide(dir, plan, { env: { SQLARMS_CACHE: 'off' } })).toEqual(dep)
    expect(decide(dir, plan, { env: { CI: '1' } })).toEqual({ run: true, reason: 'CI is set: the arms always run in CI', kind: 'ci-env' })
    expect(decide(dir, plan, { mode: 'quick' })).toEqual({ run: true, reason: 'mode is quick, not full: only the full verify may skip', kind: 'not-full' })
    expect(decide(dir, plan, { git: { mergeBase: null } })).toEqual({ run: true, reason: 'no merge-base with origin/main', kind: 'no-merge-base' })
    expect(planned).toBe(0)
  })

  it('a plan that serves from the cache when reads are not allowed is rejected (default branch)', () => {
    const dir = tree()
    const main = { frozenSkip: false, read: false, publish: true }
    const d = decide(dir, () => planOf(main, { cached: ['a.mjs'], run: ['b.mjs', 'c.mjs', 'd.mjs'] }), { branchOf: () => 'main' })
    expect(d).toMatchObject({ run: true, reason: expect.stringMatching(/^cache plan failed: invalid plan: cached is non-empty but cache reads are not allowed/) })
  })

  it('VERIFY_SQL_ARMS=always plans too, asking for publish only', () => {
    const dir = tree()
    let flags: unknown
    const d = decide(dir, (o) => { flags = o.flags; return planOf(o.flags as Flags, { run: NAMES }) }, { env: { VERIFY_SQL_ARMS: 'always' } })
    expect(flags).toEqual({ frozenSkip: false, read: false, publish: true })
    // the plan ran, but the arms run because they were forced, not because CI would: the kind stays 'forced' (so --defer refuses it)
    expect(d).toEqual({ run: true, reason: 'planned: 0 of 4 specs cached, 0 frozen; running 4', kind: 'forced' })
  })
})

describe('sqlArmsSkipIf: the run kind (what scripts/verify.mjs --defer relies on)', () => {
  it("a changed dependency + a plan: 'planned'; + a failed plan: 'plan-failed' (both mean CI runs the arms too)", () => {
    const dir = tree()
    expect(decide(dir, () => planOf(FEATURE, { run: NAMES }))).toMatchObject({ run: true, kind: 'planned' })
    expect(decide(dir, () => { throw new Error('exit 2: nope') })).toMatchObject({ run: true, kind: 'plan-failed', reason: 'cache plan failed: exit 2: nope' })
  })

  it("no wrapper (SQLARMS_CACHE=off): a changed dependency is 'deps-changed'", () => {
    expect(decide(tree(), () => null, { env: { SQLARMS_CACHE: 'off' } })).toMatchObject({ run: true, kind: 'deps-changed' })
  })

  it("a plan or a failed plan never turns another reason into a CI-implying kind (forced, no changes, git error stay as they are)", () => {
    const dir = tree()
    const forced = { env: { VERIFY_SQL_ARMS: 'always' } }
    expect(decide(dir, () => planOf({ frozenSkip: false, read: false, publish: true }, { run: NAMES }), forced)).toMatchObject({ kind: 'forced' })
    expect(decide(dir, () => { throw new Error('x') }, forced)).toMatchObject({ kind: 'forced', reason: expect.stringMatching(/^cache plan failed/) })
    expect(decide(dir, () => { throw new Error('x') }, { list: () => ({ ok: true, paths: [] }) })).toMatchObject({ kind: 'no-changes' })
    expect(decide(dir, () => { throw new Error('x') }, { list: () => ({ ok: false, paths: [], error: 'boom' }) })).toMatchObject({ kind: 'git-error' })
  })

  it('SQLARMS_SKIP_FROZEN=off: the arms run for a reason CI does not share, so the kind is not one --defer accepts (planned / plan-failed / no wrapper)', () => {
    const dir = tree()
    const off = { env: { SQLARMS_SKIP_FROZEN: 'off' } }
    const reason = /SQLARMS_SKIP_FROZEN=off runs every frozen proof locally; CI may skip them/
    const planned = decide(dir, () => planOf({ frozenSkip: false, read: true, publish: true }, { run: NAMES }), off)
    expect(planned).toMatchObject({ run: true, kind: 'frozen-off', reason: expect.stringMatching(reason) })
    expect(decide(dir, () => { throw new Error('x') }, off)).toMatchObject({ run: true, kind: 'frozen-off', reason: expect.stringMatching(reason) })
    // the SQLARMS_CACHE=off path (no wrapper, frozenSkipAllowed) refuses the same way
    expect(decide(dir, () => null, { env: { SQLARMS_SKIP_FROZEN: 'off', SQLARMS_CACHE: 'off' } })).toMatchObject({ run: true, kind: 'frozen-off', reason: expect.stringMatching(reason) })
    // control: without the override the same answer stays deferrable
    expect(decide(dir, () => null, { env: { SQLARMS_CACHE: 'off' } })).toMatchObject({ run: true, kind: 'deps-changed' })
  })

  it('SQLARMS_SKIP_FROZEN=off leaves every other kind and the non-deferred run alone', () => {
    const dir = tree()
    expect(decide(dir, () => { throw new Error('x') }, { env: { SQLARMS_SKIP_FROZEN: 'off', VERIFY_SQL_ARMS: 'always' } })).toMatchObject({ kind: 'forced' })
    expect(decide(dir, () => null, { env: { SQLARMS_SKIP_FROZEN: 'off' }, list: () => ({ ok: false, paths: [], error: 'boom' }) })).toMatchObject({ kind: 'git-error' })
    // the plan is still kept for runCmd (a non-deferred run executes it)
    decide(dir, () => planOf({ frozenSkip: false, read: true, publish: true }, { cached: ['a.mjs'], run: ['b.mjs', 'c.mjs', 'd.mjs'] }), { env: { SQLARMS_SKIP_FROZEN: 'off' } })
    expect(sqlArmsRunCmd({ cwd: dir, env: { SQLARMS_SKIP_FROZEN: 'off' }, git: { mergeBase: MB }, mode: 'full', branchOf: () => 'feature' })).toBe(PLAN_CMD)
  })

  it('a deferred skipIf keeps no plan: runCmd afterwards writes no plan file and gives the plain command', () => {
    const dir = tree()
    const d = decide(dir, () => planOf(FEATURE, { cached: ['a.mjs'], run: ['b.mjs', 'c.mjs', 'd.mjs'] }), { deferred: true })
    expect(d).toMatchObject({ run: true, kind: 'planned' })
    expect(sqlArmsRunCmd({ cwd: dir, env: {}, git: { mergeBase: MB }, mode: 'full', branchOf: () => 'feature' })).toBe(`${PLAIN} --skip-frozen --base ${MB}`)
    expect(existsSync(join(dir, '.verify', 'sql-arms-plan.json'))).toBe(false)
    // control: the same decision without `deferred` does hand its plan to runCmd
    decide(dir, () => planOf(FEATURE, { cached: ['a.mjs'], run: ['b.mjs', 'c.mjs', 'd.mjs'] }))
    expect(sqlArmsRunCmd({ cwd: dir, env: {}, git: { mergeBase: MB }, mode: 'full', branchOf: () => 'feature' })).toBe(PLAN_CMD)
  })

  it('a deferred skipIf whose plan leaves nothing to run is still a skip', () => {
    const dir = tree()
    expect(decide(dir, () => planOf(FEATURE, { cached: ['a.mjs', 'b.mjs', 'c.mjs'], frozen: ['d.mjs'] }), { deferred: true })).toMatchObject({ run: false })
  })
})

describe('sqlArmsRunCmd: the plan path', () => {
  const opts = (cwd: string, over: Record<string, unknown> = {}) => ({ cwd, env: {}, git: { mergeBase: MB }, mode: 'full', branchOf: () => 'feature', ...over })

  it('after a planned skipIf: writes the plan file and returns the wrapper command', () => {
    const dir = tree()
    const plan = planOf(FEATURE, { cached: ['a.mjs'], run: ['b.mjs', 'c.mjs', 'd.mjs'] })
    decide(dir, () => plan)
    expect(sqlArmsRunCmd(opts(dir))).toBe(PLAN_CMD)
    expect(JSON.parse(readFileSync(join(dir, '.verify', 'sql-arms-plan.json'), 'utf8'))).toEqual(plan)
  })

  it('consumes the plan once: a second call is today\'s command', () => {
    const dir = tree()
    decide(dir, () => planOf(FEATURE, { run: NAMES }))
    expect(sqlArmsRunCmd(opts(dir))).toBe(PLAN_CMD)
    expect(sqlArmsRunCmd(opts(dir))).toBe(`${PLAIN} --skip-frozen --base ${MB}`)
  })

  it('a new skipIf resets the memo: a failed plan after a good one leaves nothing behind', () => {
    const dir = tree()
    decide(dir, () => planOf(FEATURE, { run: NAMES }))
    decide(dir, () => { throw new Error('boom') })
    expect(sqlArmsRunCmd(opts(dir))).toBe(`${PLAIN} --skip-frozen --base ${MB}`)
  })

  it('a skipIf that skips on the dependency rule also resets the memo', () => {
    const dir = tree()
    decide(dir, () => planOf(FEATURE, { run: NAMES }))
    decide(dir, () => null, { list: () => ({ ok: true, paths: ['docs/notes.md'] }) })
    expect(sqlArmsRunCmd(opts(dir))).toBe(`${PLAIN} --skip-frozen --base ${MB}`)
  })

  it('a plan made for one worktree is never used for another', () => {
    const dir = tree()
    const other = tree()
    decide(dir, () => planOf(FEATURE, { run: NAMES }))
    expect(sqlArmsRunCmd(opts(other))).toBe(`${PLAIN} --skip-frozen --base ${MB}`)
    expect(existsSync(join(other, '.verify', 'sql-arms-plan.json'))).toBe(false)
  })

  it('never outside a full run, and never with CI set', () => {
    for (const over of [{ mode: 'quick' }, { env: { CI: '1' } }]) {
      const dir = tree()
      decide(dir, () => planOf(FEATURE, { run: NAMES }))
      expect(sqlArmsRunCmd(opts(dir, over))).toBe(PLAIN)
      expect(existsSync(join(dir, '.verify', 'sql-arms-plan.json'))).toBe(false)
    }
  })

  it('a plan file that cannot be written leaves today\'s command', () => {
    const dir = tree()
    writeFileSync(join(dir, '.verify'), 'a file where the directory should go')
    decide(dir, () => planOf(FEATURE, { run: NAMES }))
    expect(sqlArmsRunCmd(opts(dir))).toBe(`${PLAIN} --skip-frozen --base ${MB}`)
  })

  it('on the default branch the planned command is still the wrapper (it never reads, every spec runs)', () => {
    const dir = tree()
    const main = { frozenSkip: false, read: false, publish: true }
    decide(dir, () => planOf(main, { run: NAMES }), { branchOf: () => 'main' })
    expect(sqlArmsRunCmd(opts(dir, { branchOf: () => 'main' }))).toBe(PLAN_CMD)
  })

  it('without a plan from this run it is exactly today\'s answers', () => {
    const dir = tree()
    expect(sqlArmsRunCmd(opts(dir))).toBe(`${PLAIN} --skip-frozen --base ${MB}`)
    expect(sqlArmsRunCmd(opts(dir, { env: { VERIFY_SQL_ARMS: 'always' } }))).toBe(PLAIN)
    expect(sqlArmsRunCmd(opts(dir, { env: { SQLARMS_SKIP_FROZEN: 'off' } }))).toBe(PLAIN)
    expect(sqlArmsRunCmd(opts(dir, { git: { mergeBase: null } }))).toBe(PLAIN)
    expect(sqlArmsRunCmd(opts(dir, { branchOf: () => 'main' }))).toBe(PLAIN)
  })
})

describe('spawnMakePlan: the real planner call', () => {
  const FLAGS = { frozenSkip: true, read: true, publish: false }
  const call = (result: Record<string, unknown>, over: Record<string, unknown> = {}) => {
    const calls: { cmd: string; args: string[]; opts: Record<string, unknown> }[] = []
    const spawn = (cmd: string, args: string[], opts: Record<string, unknown>) => { calls.push({ cmd, args, opts }); return result }
    return { calls, run: () => spawnMakePlan({ cwd: '/work', env: { A: '1' }, base: MB, flags: FLAGS, spawn, ...over }) }
  }

  it('runs the wrapper with --make-plan, the base and exactly the allowed flags, capped at 120 s', () => {
    const { calls, run } = call({ status: 0, stdout: '{"v":1}\n', stderr: '' })
    expect(run()).toEqual({ v: 1 })
    expect(calls).toHaveLength(1)
    expect(calls[0].cmd).toBe(process.execPath)
    expect(calls[0].args).toEqual(['scripts/verify-sql-arms-cached.mjs', '--make-plan', '--base', MB, '--frozen-skip', '--read'])
    expect(calls[0].opts).toMatchObject({ cwd: '/work', env: { A: '1' }, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 })
  })

  it('adds --publish and drops the others as the flags say', () => {
    const { calls, run } = call({ status: 0, stdout: '{}', stderr: '' }, { flags: { frozenSkip: false, read: false, publish: true } })
    run()
    expect(calls[0].args.slice(4)).toEqual(['--publish'])
  })

  it('a timeout is named as one', () => {
    const { run } = call({ status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT' }), stdout: '', stderr: '' })
    expect(run).toThrow(/timed out after 120s/)
  })
  it('a spawn error is reported', () => {
    const { run } = call({ status: null, error: Object.assign(new Error('spawn boom'), { code: 'EACCES' }), stdout: '', stderr: '' })
    expect(run).toThrow(/spawn boom/)
  })
  it('a non-zero exit carries the first line of stderr', () => {
    const { run } = call({ status: 2, stdout: '', stderr: '\nverify-sql-arms-cached: cannot make a plan: stale frozen registry\nmore\n' })
    expect(run).toThrow('exit 2: verify-sql-arms-cached: cannot make a plan: stale frozen registry')
  })
  it('a kill by signal is reported', () => {
    const { run } = call({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' })
    expect(run).toThrow(/SIGKILL/)
  })
  it('output that is not JSON is reported', () => {
    const { run } = call({ status: 0, stdout: 'hello', stderr: '' })
    expect(run).toThrow(/not JSON/)
  })
})

describe('the step entry', () => {
  it('is the plain run, not quick, with the slot-wait budget, and carries the two functions', () => {
    expect(SQL_ARMS_STEP).toEqual({
      name: 'sql-arms',
      cmd: PLAIN,
      quick: false,
      skipIf: sqlArmsSkipIf,
      runCmd: sqlArmsRunCmd,
      timeoutMs: sqlArmsTimeoutMs(process.env),
    })
  })
  it('STEPS in verify.mjs holds that very object, in the old position', () => {
    expect(STEPS.includes(SQL_ARMS_STEP)).toBe(true)
    expect(STEPS.map((s: { name: string }) => s.name).indexOf('sql-arms')).toBe(4)
  })
})
