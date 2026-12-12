// The cached wrapper (scripts/verify-sql-arms-cached.mjs, plan Task 6; spec §2, §4, §5). Every case runs the wrapper in its OWN process
// (fixtures/verify-sql-arms-cached/driver.mjs: runSpecs installs signal handlers and the wrapper exits the process) over a fake repo
// and a fake runner entry that writes the real attempt ledger -- no docker, no real home, no real cache: HOME, SQLARMS_CACHE_DIR and the
// slot lock directory are all temp dirs, and the tracer / image lookup are doubles (the driver's header says how they answer).
import { execFileSync, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { parallelFor, priorityCandidate } from '../verify-sql-arms-cached.mjs'
import { beginAttempt, endAttempt } from '../lib/sql-arms-attempts.mjs'
import { createTicket } from '../lib/sql-arms-slots.mjs'
import * as lockLib from '../pipeline/lib/locks.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const FIX = join(ROOT, 'scripts', '__tests__', 'fixtures', 'verify-sql-arms-cached')
const DRIVER = join(FIX, 'driver.mjs')
const FAKE_RUNNER = join(FIX, 'fake-runner.mjs')
const BASE = 'c'.repeat(40)

type Done = { code: number | null; stdout: string; stderr: string }
type Flags = { frozenSkip: boolean; read: boolean; publish: boolean }
const SEED: Flags = { frozenSkip: false, read: false, publish: true } // main / always: runs everything, publishes
const READ: Flags = { frozenSkip: false, read: true, publish: true } // a feature branch without frozen-skip

let tmp: string
let repo: string
let cacheDir: string
let fakeDir: string
let lockDir: string
let home: string
let seq = 0
const kids = new Set<ChildProcess>()

function put(rel: string, text: string) {
  const f = join(repo, rel)
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, text)
}
/** The fake repo: each spec is a file plus the input it "reads" and the text its export hashes. */
function addSpec(name: string) {
  put(`scripts/sql-arms/${name}`, 'x')
  put(`inputs/${name}.sql`, 'v1')
  put(`exports/${name}.txt`, 'sql1')
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'sql-arms-cached-'))
  repo = join(tmp, 'repo')
  fakeDir = join(repo, '.fake') // inside the repo so a driver op can edit files there
  cacheDir = join(tmp, 'cache')
  lockDir = join(tmp, 'locks')
  home = join(tmp, 'home')
  for (const d of [fakeDir, lockDir, home]) mkdirSync(d, { recursive: true })
  put('shared.txt', 's')
  put('node_modules/typescript/package.json', '{"version":"5.9.3"}')
  addSpec('a.mjs')
  addSpec('b.mjs')
})
afterEach(() => {
  for (const c of kids) {
    try { if (c.pid) process.kill(-c.pid, 'SIGKILL') } catch { /* the group is already gone */ }
  }
  kids.clear()
  rmSync(tmp, { recursive: true, force: true })
})

function start(cfg: Record<string, unknown>): { child: ChildProcess; done: Promise<Done> } {
  const file = join(tmp, `cfg-${++seq}.json`)
  writeFileSync(file, JSON.stringify({ root: repo, home, cacheDir, fakeDir, lockDir, runnerEntry: FAKE_RUNNER, ...cfg }))
  const env = { PATH: process.env.PATH ?? '', HOME: home } as unknown as NodeJS.ProcessEnv // no CI, whatever the outer run has
  const child = spawn(process.execPath, [DRIVER, file], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  kids.add(child)
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (d) => { stdout += d })
  child.stderr?.on('data', (d) => { stderr += d })
  const done = new Promise<Done>((res) => child.on('close', (code) => { kids.delete(child); res({ code, stdout, stderr }) }))
  return { child, done }
}
const drive = (cfg: Record<string, unknown>) => start(cfg).done
/** plan + run */
const run = (flags: Flags, extra: Record<string, unknown> = {}) => drive({ mode: 'plan-run', flags, planOut: join(tmp, 'plan.json'), ...extra })
const cli = (argv: string[], extra: Record<string, unknown> = {}) => drive({ mode: 'cli', argv, ...extra })
const planOut = () => JSON.parse(readFileSync(join(tmp, 'plan.json'), 'utf8'))

const calls = (): { name: string; argv: string[] }[] =>
  existsSync(join(fakeDir, 'calls.log')) ? readFileSync(join(fakeDir, 'calls.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
const ran = () => calls().map((c) => c.name)
const passes = (): any[] =>
  existsSync(join(cacheDir, 'passes')) ? readdirSync(join(cacheDir, 'passes')).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(cacheDir, 'passes', f), 'utf8'))) : []
const published = () => passes().map((p) => p.spec).sort()
const clearCalls = () => rmSync(join(fakeDir, 'calls.log'), { force: true })
const write = (rel: string, text: string) => ({ op: 'write', file: rel, content: text })

/** One genuine run of every spec (main-style: runs all, publishes), so the next run has something to read. */
async function seed() {
  const r = await run(SEED)
  expect(r.code, r.stdout + r.stderr).toBe(0)
  expect(published()).toEqual(['a.mjs', 'b.mjs'])
  clearCalls()
}

// ---------------------------------------------------------------------------------------------------------------------
describe('1. publishing: a pass is published only when every condition holds', () => {
  it('publishes each passed spec with the attempt it ran under', async () => {
    const r = await run(SEED)
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(published()).toEqual(['a.mjs', 'b.mjs'])
    const plan = planOut()
    for (const p of passes()) {
      const call = calls().find((c) => c.name === p.spec)!
      expect(call.argv).toEqual([`scripts/sql-arms/${p.spec}`, '--attempt-id', p.attemptId])
      expect(p).toMatchObject({ v: 2, branch: 'feat/x', head: 'abc1234def', startSeq: 1, endSeq: 2, image: 'postgres:17-alpine' })
      expect(p.key).toBe(plan.run.find((x: any) => x.name === p.spec).key)
      expect(p.execHash).toBe(p.exportHash)
      expect(p.inputs.map((i: string[]) => i[0]).sort()).toEqual([`inputs/${p.spec}.sql`, `scripts/sql-arms/${p.spec}`])
    }
    expect(r.stdout).toContain('2/2 executed specs passed')
  })

  const broken: [string, Record<string, unknown>, string | null][] = [
    ['the spec exits non-zero', { code: 1, record: 'fail' }, null],
    ['exit 0 but the ledger says fail', { record: 'fail' }, 'ledger record says fail'],
    ['exit 0 but END was never recorded (the dead attempt is judged abandoned)', { record: 'running' }, 'ledger record says abandoned'],
    ['exit 0 but no record under the passed attempt id', { record: 'absent' }, 'no ledger record'],
    ['exit 0 but the pass was recorded under ANOTHER attempt id', { record: 'other-id' }, 'no ledger record'],
    ['the runner executed different SQL than the tracer exports (execHash differs)', { execHash: 'f'.repeat(64) }, 'differs from the exported'],
    ['the exported SQL changed while it ran (post exportHash differs from the executed hash)', { ops: [write('exports/a.mjs.txt', 'sql2')] }, 'while it ran'],
    ['an input was edited while it ran (post key differs)', { ops: [write('inputs/a.mjs.sql', 'v2')] }, 'while it ran'],
    ['the spec cannot be traced after the run', { ops: [{ op: 'rm', file: 'exports/a.mjs.txt' }] }, 'fake tracer: no exports file'],
  ]
  it.each(broken)('no pass file when %s', async (_why, behaviour, line) => {
    const r = await run(SEED, { behaviour: { 'a.mjs': behaviour } })
    expect(published(), r.stdout + r.stderr).toEqual(['b.mjs'])
    expect(ran()).toEqual(['a.mjs', 'b.mjs'])
    if (line) {
      expect(r.stdout).toContain('not cached: a.mjs')
      expect(r.stdout).toContain(line)
      expect(r.code).toBe(0) // a publishing problem never fails the run
    } else {
      expect(r.code).toBe(1)
    }
  })

  it('8. flags.publish:false publishes nothing even on a pass', async () => {
    const r = await run({ ...SEED, publish: false })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(published()).toEqual([])
    expect(r.stdout).not.toContain('not cached')
  })

  it('an uncacheable spec (null key) still runs, is not published and says why', async () => {
    rmSync(join(repo, 'exports/b.mjs.txt'))
    const r = await run(SEED)
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(ran()).toEqual(['a.mjs', 'b.mjs'])
    expect(published()).toEqual(['a.mjs'])
    expect(r.stdout).toContain('not cached: b.mjs: fake tracer: no exports file')
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('3. a pass is published before a later spec hangs', () => {
  it('kill the wrapper (SIGTERM) while b hangs => a.mjs.pass exists, the hung child is stopped', async () => {
    const { child, done } = start({ mode: 'plan-run', flags: SEED, behaviour: { 'b.mjs': { hang: true } } })
    const ready = join(fakeDir, 'ready-b.mjs')
    for (let i = 0; i < 300 && !existsSync(ready); i++) await new Promise((r) => setTimeout(r, 50))
    expect(existsSync(ready)).toBe(true)
    expect(published()).toEqual(['a.mjs']) // already on disk while b is still running
    process.kill(child.pid!, 'SIGTERM')
    const r = await done
    expect(r.code).toBe(130)
    expect(published()).toEqual(['a.mjs'])
  }, 30_000)
})

// ---------------------------------------------------------------------------------------------------------------------
describe('freshness across the slot wait (afterSlot re-plan)', () => {
  it('4. queued edit: a planned-cached spec whose input changes while queued EXECUTES', async () => {
    await seed()
    const r = await run(READ, { holdSlot: true, duringWait: [write('inputs/a.mjs.sql', 'v2')] })
    expect(planOut().cached.map((c: any) => c.name)).toEqual(['a.mjs', 'b.mjs']) // the plan DID say both cached
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(ran()).toEqual(['a.mjs'])
    expect(r.stdout).toContain('replanned: a.mjs now runs')
    expect(r.stdout).toMatch(/CACHED {2}b\.mjs/)
    expect(r.stdout).not.toMatch(/CACHED {2}a\.mjs/)
    expect(r.stdout).toContain('1/1 executed specs passed')
    expect(r.stdout).toContain('(1 cached, 0 frozen)')
    expect(published().length).toBe(3) // the edited a published under its NEW key
  })

  it('5. cross-worktree revocation: a failure recorded for a planned-cached spec while queued => it EXECUTES', async () => {
    await seed()
    const r = await run(READ, { holdSlot: true, duringWait: [{ op: 'ledger-fail', spec: 'a.mjs' }] })
    expect(planOut().cached.length).toBe(2)
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(ran()).toEqual(['a.mjs'])
    expect(r.stdout).toContain('replanned: a.mjs now runs')
    expect(r.stdout).toMatch(/CACHED {2}b\.mjs/)
  })

  it('a spec planned to run stays in the run list even though it became cached meanwhile', async () => {
    await seed()
    put('inputs/a.mjs.sql', 'v2') // a is planned to run (new key, no pass for it)
    const r = await run(READ, { holdSlot: true, duringWait: [write('inputs/a.mjs.sql', 'v1')] }) // ...and its old pass matches again
    expect(planOut().run.map((x: any) => x.name)).toEqual(['a.mjs'])
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(ran()).toEqual(['a.mjs'])
  })

  it('a frozen spec whose frozen rule stops holding while queued EXECUTES', async () => {
    addSpec('f.mjs')
    put('.fake/changed.json', '[]')
    const frozen = { proofs: [{ spec: 'scripts/sql-arms/f.mjs', frozen: '2026-10-14', pr: '#1', inputs: ['scripts/sql-arms/f.mjs'] }], shared: ['shared.txt'] }
    const flags = { frozenSkip: true, read: true, publish: true }
    const first = await run(flags, { frozen })
    expect(first.code, first.stdout + first.stderr).toBe(0)
    expect(first.stdout).toMatch(/SKIP {2}frozen {2}f\.mjs {2}\(inputs unchanged since ccccccc\)/)
    expect(first.stdout).toContain('(0 cached, 1 frozen)')
    expect(ran()).toEqual(['a.mjs', 'b.mjs'])
    clearCalls()
    const r = await run(flags, { frozen, holdSlot: true, duringWait: [write('.fake/changed.json', '["scripts/sql-arms/f.mjs"]')] })
    expect(planOut().frozen).toEqual(['f.mjs'])
    expect(r.stdout).toContain('replanned: f.mjs now runs')
    expect(ran()).toContain('f.mjs')
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('6. staleness found after the run: the run executes what no longer holds, inside its slot', () => {
  // Changed deliberately (was: exit 1 "stale plan: a.mjs; re-run verify"). Evidence that stopped matching is no longer a reason to
  // stop: the run still holds its slot, so it runs the spec itself, once; a green line then rests on a fresh pass, never on the old one.
  it('a failure recorded for a cached spec while another spec runs => the run executes it itself and is green only if it passes', async () => {
    await seed()
    put('inputs/b.mjs.sql', 'v2') // b runs; a stays cached
    const r = await run(READ, { behaviour: { 'b.mjs': { revoke: ['a.mjs'] } } })
    expect(planOut().cached.map((c: any) => c.name)).toEqual(['a.mjs'])
    expect(ran()).toEqual(['b.mjs', 'a.mjs'])
    expect(r.stdout).toContain('replanned: a.mjs now runs')
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(r.stderr).not.toContain('stale plan')
    expect(r.stdout).toMatch(/^2\/2 executed specs passed in \d+s \(0 cached, 0 frozen\)\.$/m)
    // the CACHED line was printed up front, when it was true; the summary above says what finally stood (nothing from cache)
  })

  it('...and when that second run FAILS the run fails, with the spec replayed', async () => {
    await seed()
    put('inputs/b.mjs.sql', 'v2')
    const r = await run(READ, { behaviour: { 'b.mjs': { revoke: ['a.mjs'] }, 'a.mjs': { code: 1 } } })
    expect(ran()).toEqual(['b.mjs', 'a.mjs'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('FAILED: a.mjs')
    expect(r.stdout).toMatch(/^1\/2 executed specs passed in \d+s \(0 cached, 0 frozen\)\.$/m)
  })

  it('an input of a cached spec edited while another spec runs => it runs again under its new key and publishes under it', async () => {
    await seed()
    put('inputs/b.mjs.sql', 'v2')
    const r = await run(READ, { behaviour: { 'b.mjs': { ops: [write('inputs/a.mjs.sql', 'v2')] } } })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(ran()).toEqual(['b.mjs', 'a.mjs'])
    expect(r.stdout).toContain('replanned: a.mjs now runs (no cached pass)')
    expect(passes().filter((p) => p.spec === 'a.mjs')).toHaveLength(2) // the seed's pass and the one for the edited input
  })

  it('a frozen spec whose inputs change while another spec runs => it runs', async () => {
    addSpec('f.mjs')
    put('.fake/changed.json', '[]')
    const frozen = { proofs: [{ spec: 'scripts/sql-arms/f.mjs', frozen: '2026-10-14', pr: '#1', inputs: ['scripts/sql-arms/f.mjs'] }], shared: ['shared.txt'] }
    const r = await run({ frozenSkip: true, read: true, publish: true }, { frozen, behaviour: { 'b.mjs': { ops: [write('.fake/changed.json', '["scripts/sql-arms/f.mjs"]')] } } })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(ran()).toEqual(['a.mjs', 'b.mjs', 'f.mjs'])
    expect(r.stdout).toContain('replanned: f.mjs now runs')
  })

  it.each([['sequential', '1'], ['parallel', '3']])('the same in the %s scheduler', async (_n, par) => {
    await seed()
    put('inputs/b.mjs.sql', 'v2')
    const r = await run(READ, { slots: 3, env: { SQLARMS_PARALLEL: par }, behaviour: { 'b.mjs': { revoke: ['a.mjs'] } } })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(ran()).toEqual(['b.mjs', 'a.mjs'])
  })

  // Another session's attempts (the ledger is machine-wide). Their existence is not evidence against this run's pass.
  it.each([['still in flight', 'running'], ['ended in a pass', 'pass']])('another session\'s attempt of a cached spec %s while another spec runs => not stale, the pass is kept', async (_w, state) => {
    await seed()
    put('inputs/b.mjs.sql', 'v2') // b runs; a stays cached
    const r = await run(READ, { behaviour: { 'b.mjs': { concurrent: [{ spec: 'a.mjs', state }] } } })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(r.stderr).not.toContain('stale plan')
    expect(ran()).toEqual(['b.mjs']) // a was NOT re-run: its pass still stands
    expect(r.stdout).toMatch(/^CACHED {2}a\.mjs/m)
    expect(r.stdout).toMatch(/^1\/1 executed specs passed in \d+s \(1 cached, 0 frozen\)\.$/m)
  })

  it('another session\'s attempt of a cached spec begins while this run waits for the slot => still served from cache', async () => {
    await seed()
    const r = await run(READ, { holdSlot: true, duringWait: [{ op: 'ledger-running', spec: 'a.mjs' }, write('inputs/b.mjs.sql', 'v2')] })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toMatch(/^CACHED {2}a\.mjs/m)
    expect(ran()).toEqual(['b.mjs'])
  })

  it('an in-flight attempt of a cached spec that then FAILS revokes the pass: the run executes the spec itself', async () => {
    await seed()
    put('inputs/b.mjs.sql', 'v2')
    const r = await run(READ, { behaviour: { 'b.mjs': { concurrent: [{ spec: 'a.mjs', state: 'running' }], revoke: ['a.mjs'] } } })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(ran()).toEqual(['b.mjs', 'a.mjs'])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('7. malformed plan / inventory drift (Review Focus 3)', () => {
  const planFile = () => join(tmp, 'plan-file.json')

  it('a plan file that is not JSON => exit 1, nothing executed', async () => {
    writeFileSync(planFile(), '{nope')
    const r = await cli(['--plan', planFile()])
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/malformed plan/)
    expect(ran()).toEqual([])
  })
  it('a plan file that is JSON but not a plan => exit 1, nothing executed', async () => {
    for (const body of ['[]', '{"v":1}', 'null', '"x"']) {
      writeFileSync(planFile(), body)
      const r = await cli(['--plan', planFile()])
      expect(r.code, body).toBe(1)
    }
    expect(ran()).toEqual([])
  })
  it('a missing plan file => exit 1, nothing executed', async () => {
    const r = await cli(['--plan', join(tmp, 'nope.json')])
    expect(r.code).toBe(1)
    expect(ran()).toEqual([])
  })
  it('a plan whose inventory is not the directory listing => exit 1, nothing executed', async () => {
    const made = await cli(['--make-plan', '--base', BASE, '--publish'])
    expect(made.code, made.stderr).toBe(0)
    writeFileSync(planFile(), made.stdout)
    addSpec('c.mjs') // another branch checkout in the same worktree
    const r = await cli(['--plan', planFile()])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('inventory changed: +c.mjs')
    expect(ran()).toEqual([])
  })
  it('a plan with a spec in two lists => exit 1, nothing executed', async () => {
    const made = await cli(['--make-plan', '--base', BASE, '--publish'])
    const plan = JSON.parse(made.stdout)
    plan.frozen = ['a.mjs']
    plan.flags.frozenSkip = true
    writeFileSync(planFile(), JSON.stringify(plan))
    const r = await cli(['--plan', planFile()])
    expect(r.code).toBe(1)
    expect(ran()).toEqual([])
  })

  it('a spec added AND one deleted while queued for the slot => exit 1 "inventory changed", nothing executed', async () => {
    const r = await run(SEED, { holdSlot: true, duringWait: [{ op: 'rm', file: 'scripts/sql-arms/a.mjs' }, write('scripts/sql-arms/c.mjs', 'x')] })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('stale plan: inventory changed: +c.mjs -a.mjs; re-run verify')
    expect(ran()).toEqual([])
  })
  it('a spec only added while queued => exit 1, nothing executed', async () => {
    const r = await run(SEED, { holdSlot: true, duringWait: [write('scripts/sql-arms/c.mjs', 'x')] })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('inventory changed: +c.mjs')
    expect(ran()).toEqual([])
  })
  it('a spec only deleted while queued => exit 1, nothing executed', async () => {
    const r = await run(SEED, { holdSlot: true, duringWait: [{ op: 'rm', file: 'scripts/sql-arms/b.mjs' }] })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('inventory changed: -b.mjs')
    expect(ran()).toEqual([])
  })
  it('a spec added while the run is executing => exit 1, never 0', async () => {
    const r = await run(SEED, { behaviour: { 'b.mjs': { ops: [write('scripts/sql-arms/c.mjs', 'x')] } } })
    expect(ran()).toEqual(['a.mjs', 'b.mjs'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('stale plan: inventory changed: +c.mjs; re-run verify')
  })
  it('a spec that already ran deleted while the run is executing => exit 1, never 0', async () => {
    const r = await run(SEED, { behaviour: { 'b.mjs': { ops: [{ op: 'rm', file: 'scripts/sql-arms/a.mjs' }] } } })
    expect(ran()).toEqual(['a.mjs', 'b.mjs'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('stale plan: inventory changed: -a.mjs; re-run verify')
  })
  it('add AND delete while the run is executing, with cached specs => exit 1', async () => {
    await seed()
    put('inputs/b.mjs.sql', 'v2')
    const r = await run(READ, { behaviour: { 'b.mjs': { ops: [write('scripts/sql-arms/c.mjs', 'x'), { op: 'rm', file: 'scripts/sql-arms/a.mjs' }] } } })
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('stale plan:')
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('9. output', () => {
  it('prints one CACHED line per hit and the X/Y summary; a failure is replayed and counted', async () => {
    await seed()
    put('inputs/b.mjs.sql', 'v2')
    const r = await run(READ)
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toMatch(/^CACHED {2}a\.mjs {2}\(passed \d{4}-\d{2}-\d{2} on feat\/x@abc1234\)$/m)
    expect(r.stdout.match(/^CACHED /gm)?.length).toBe(1)
    expect(r.stdout).toMatch(/^PASS .*b\.mjs$/m)
    expect(r.stdout).toMatch(/^1\/1 executed specs passed in \d+s \(1 cached, 0 frozen\)\.$/m)
  })
  it('a failing spec => exit 1, the output replayed at the bottom, X/Y counts passed over executed', async () => {
    const r = await run(SEED, { behaviour: { 'a.mjs': { code: 1 } } })
    expect(r.code).toBe(1)
    expect(r.stdout).toMatch(/^FAIL .*a\.mjs$/m)
    expect(r.stderr).toContain('FAILED: a.mjs (exit 1)')
    expect(r.stderr).toContain('boom from a.mjs')
    expect(r.stdout).toMatch(/1\/2 executed specs passed in \d+s \(0 cached, 0 frozen\)/)
  })
  it('zero executed (everything cached) => exit 1 with the runner\'s refusal wording', async () => {
    await seed()
    const r = await run(READ)
    expect(planOut().run).toEqual([])
    expect(r.code).toBe(1)
    expect(r.stdout.match(/^CACHED /gm)?.length).toBe(2)
    expect(r.stderr).toContain('no specs left to execute in scripts/sql-arms/ (2 skipped) — refusing to report success')
    expect(ran()).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('10. the real CLI path (--make-plan, then --plan <file>)', () => {
  it('a serialized partial-hit plan runs only the uncached spec and prints the cached one as CACHED', async () => {
    const made1 = await cli(['--make-plan', '--base', BASE, '--read', '--publish'])
    expect(made1.code, made1.stderr).toBe(0)
    expect(made1.stdout.trim().split('\n').length).toBe(1) // one line of JSON
    const file1 = join(tmp, 'p1.json')
    writeFileSync(file1, made1.stdout)
    const r1 = await cli(['--plan', file1])
    expect(r1.code, r1.stdout + r1.stderr).toBe(0)
    expect(ran()).toEqual(['a.mjs', 'b.mjs'])
    expect(published()).toEqual(['a.mjs', 'b.mjs'])
    clearCalls()

    put('inputs/b.mjs.sql', 'v2')
    const made2 = await cli(['--make-plan', '--base', BASE, '--read', '--publish'])
    const plan = JSON.parse(made2.stdout)
    expect(plan.cached.map((c: any) => c.name)).toEqual(['a.mjs'])
    expect(plan.run.map((x: any) => x.name)).toEqual(['b.mjs'])
    const file2 = join(tmp, 'p2.json')
    writeFileSync(file2, made2.stdout)
    const r2 = await cli(['--plan', file2])
    expect(r2.code, r2.stdout + r2.stderr).toBe(0)
    expect(ran()).toEqual(['b.mjs'])
    expect(r2.stdout).toMatch(/^CACHED {2}a\.mjs {2}\(passed \d{4}-\d{2}-\d{2} on feat\/x@abc1234\)$/m)
    expect(r2.stdout).toMatch(/1\/1 executed specs passed in \d+s \(1 cached, 0 frozen\)/)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
describe('CLI: usage, CI, --clear', () => {
  it('CI set (non-empty) => exit 2 before planning or reading anything', async () => {
    const plan = join(tmp, 'plan-file.json')
    writeFileSync(plan, '{"unread":true}')
    for (const argv of [['--make-plan', '--base', BASE], ['--plan', plan], ['--clear'], ['--hand'], ['--hand', '--base', 'HEAD']]) {
      const r = await cli(argv, { env: { CI: 'true' } })
      expect(r.code, argv.join(' ')).toBe(2)
      expect(r.stderr).toMatch(/CI/)
    }
    expect(existsSync(cacheDir)).toBe(false)
    expect(ran()).toEqual([])
  })
  it('an empty CI variable is not CI', async () => {
    const r = await cli(['--make-plan', '--base', BASE], { env: { CI: '' } })
    expect(r.code, r.stderr).toBe(0)
  })
  it.each([
    [[]],
    [['--make-plan']],
    [['--make-plan', '--base', 'abc']],
    [['--make-plan', '--base', 'C'.repeat(40)]],
    [['--make-plan', '--base', BASE, '--bogus']],
    [['--plan']],
    [['--plan', 'x', '--make-plan', '--base', BASE]],
    [['--clear', '--bogus']],
    [['--ledger']],
    [['--hand', '--bogus']],
    [['--hand', '--base']],
    [['--hand', '--clear']],
    [['--hand', '--read']],
  ])('usage error %j => exit 2', async (argv) => {
    const r = await cli(argv as string[])
    expect(r.code, r.stdout + r.stderr).toBe(2)
    expect(r.stderr).toContain('usage:')
    expect(ran()).toEqual([])
  })
  it('--make-plan with no specs directory => stderr + exit 2', async () => {
    rmSync(join(repo, 'scripts/sql-arms'), { recursive: true })
    const r = await cli(['--make-plan', '--base', BASE])
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/cannot list scripts\/sql-arms/)
  })
  it('--clear empties passes/ and keeps the ledger; --clear --ledger empties that too', async () => {
    await seed()
    const ledger = () => readdirSync(join(cacheDir, 'ledger', 'a.mjs'))
    expect(ledger().length).toBeGreaterThan(0)
    const r1 = await cli(['--clear'])
    expect(r1.code, r1.stderr).toBe(0)
    expect(published()).toEqual([])
    expect(ledger().length).toBeGreaterThan(0)
    const r2 = await cli(['--clear', '--ledger'])
    expect(r2.code, r2.stderr).toBe(0)
    expect(existsSync(join(cacheDir, 'ledger', 'a.mjs'))).toBe(false)
    expect(published()).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// `--hand` (what `npm run verify:sql-arms -- --cached` delegates to): the fake repo becomes a real git repo on branch feat/x whose
// origin/main is its one commit, so the merge-base and the branch are the genuine article. SQLARMS_SKIP_FROZEN=off keeps the frozen
// registry (the real specs' names) out of the fake world; the cache permissions are read from the same function verify uses.
describe('--hand: a hand-run through the cache', () => {
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, stdio: 'pipe' }).toString().trim()
  const initGit = (branch = 'feat/x') => {
    git('init', '-q', '-b', branch)
    git('add', '-A')
    git('commit', '-q', '-m', 'base')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    return git('rev-parse', 'HEAD')
  }
  const hand = (argv: string[] = [], env: Record<string, string> = {}) => cli(['--hand', ...argv], { env: { SQLARMS_SKIP_FROZEN: 'off', ...env } })
  const handPlan = () => JSON.parse(readFileSync(join(repo, '.verify', 'sql-arms-hand-plan.json'), 'utf8'))

  it('nothing cached: runs every spec, publishes each, writes the plan file and prints the summary line', async () => {
    const sha = initGit()
    const r = await hand()
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain('planned: 0 of 2 specs cached, 0 frozen; running 2')
    expect(ran()).toEqual(['a.mjs', 'b.mjs'])
    expect(published()).toEqual(['a.mjs', 'b.mjs'])
    expect(handPlan()).toMatchObject({ base: sha, flags: { frozenSkip: false, read: true, publish: true } })
  })

  it('everything cached: exit 0, "all 2 specs cached", and no spec runs', async () => {
    initGit()
    expect((await hand()).code).toBe(0)
    clearCalls()
    const r = await hand()
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain('planned: 2 of 2 specs cached, 0 frozen; running 0')
    expect(r.stdout).toContain('all 2 specs cached or frozen')
    expect(ran()).toEqual([])
  })

  it('everything cached but a spec appeared while planning: exit 1 naming the drift, not a success', async () => {
    initGit()
    expect((await hand()).code).toBe(0)
    clearCalls()
    // makePlan lists [a.mjs] (cached); the fresh listing hand() takes afterwards also has b.mjs.
    const r = await cli(['--hand'], { env: { SQLARMS_SKIP_FROZEN: 'off' }, listings: [['a.mjs'], ['a.mjs', 'b.mjs']] })
    expect(r.code, r.stdout + r.stderr).toBe(1)
    expect(r.stderr).toContain('inventory changed: +b.mjs')
    expect(r.stdout).not.toContain('all 1 specs cached')
    expect(ran()).toEqual([])
  })

  it('one miss: runs only that spec and publishes its pass', async () => {
    initGit()
    expect((await hand()).code).toBe(0)
    clearCalls()
    put('inputs/b.mjs.sql', 'v2')
    const r = await hand()
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain('planned: 1 of 2 specs cached, 0 frozen; running 1')
    expect(ran()).toEqual(['b.mjs'])
    expect(published().filter((n) => n === 'b.mjs')).toHaveLength(2) // the old pass (other key) and the new one
  })

  it('--base <ref> resolves the ref to a 40-hex sha for the plan', async () => {
    const sha = initGit()
    const r = await hand(['--base', 'HEAD'])
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(handPlan().base).toBe(sha)
  })

  it('on the default branch it publishes but never reads (the same rule as verify)', async () => {
    initGit('main')
    expect((await hand()).code).toBe(0)
    clearCalls()
    const r = await hand()
    expect(r.stdout).toContain('planned: 0 of 2 specs cached, 0 frozen; running 2')
    expect(ran()).toEqual(['a.mjs', 'b.mjs'])
    expect(handPlan().flags).toEqual({ frozenSkip: false, read: false, publish: true })
  })

  it('VERIFY_SQL_ARMS=always runs everything and still publishes', async () => {
    initGit()
    expect((await hand()).code).toBe(0)
    clearCalls()
    const r = await hand([], { VERIFY_SQL_ARMS: 'always' })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(ran()).toEqual(['a.mjs', 'b.mjs'])
    expect(handPlan().flags).toEqual({ frozenSkip: false, read: false, publish: true })
  })

  it('CI set => exit 2 and no cache directory is created', async () => {
    initGit()
    const r = await hand([], { CI: 'true' })
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/CI/)
    expect(existsSync(cacheDir)).toBe(false)
    expect(existsSync(join(repo, '.verify'))).toBe(false)
    expect(ran()).toEqual([])
  })

  it('SQLARMS_CACHE=off => exit 2 with the hint to use verify:sql-arms -- --all', async () => {
    initGit()
    const r = await hand([], { SQLARMS_CACHE: 'off' })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('npm run verify:sql-arms -- --all')
    expect(existsSync(cacheDir)).toBe(false)
    expect(ran()).toEqual([])
  })

  it('a --base that is not a commit => exit 2, nothing runs', async () => {
    initGit()
    for (const bad of ['no-such-ref', '-x']) {
      const r = await hand(['--base', bad])
      expect(r.code, bad).toBe(2)
      expect(r.stderr).toContain('--base')
    }
    expect(ran()).toEqual([])
    expect(existsSync(cacheDir)).toBe(false)
  })

  it('no origin/main and no --base => exit 2 asking for --base', async () => {
    initGit()
    git('update-ref', '-d', 'refs/remotes/origin/main')
    const r = await hand()
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('merge-base')
    expect(ran()).toEqual([])
  })

  it('a failing spec fails the hand-run (exit 1) and publishes nothing for it', async () => {
    initGit()
    const r = await cli(['--hand'], { env: { SQLARMS_SKIP_FROZEN: 'off' }, behaviour: { 'a.mjs': { code: 1, record: 'fail' } } })
    expect(r.code, r.stdout + r.stderr).toBe(1)
    expect(published()).toEqual(['b.mjs'])
  })
})

// `verify-sql-arms.mjs --cached` is the npm-facing alias: it takes nothing else and only hands over to the wrapper.
describe('verify-sql-arms.mjs --cached', () => {
  const runner = (args: string[], env: Record<string, string> = {}) =>
    new Promise<Done>((res) => {
      const child = spawn(process.execPath, ['scripts/verify-sql-arms.mjs', ...args], { cwd: ROOT, env: { PATH: process.env.PATH ?? '', HOME: home, SQLARMS_CACHE_DIR: cacheDir, ...env } as unknown as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout?.on('data', (d) => { stdout += d })
      child.stderr?.on('data', (d) => { stderr += d })
      child.on('close', (code) => res({ code, stdout, stderr }))
    })

  it.each([
    [['--cached', '--all']],
    [['--cached', 'scripts/sql-arms/x.mjs']],
    [['--all', '--cached']],
    [['--cached', '--shard', '1/3']],
    [['--cached', '--attempt-id', 'a'.repeat(32)]],
    [['--cached', '--skip-frozen', '--base', 'HEAD']],
    [['--cached', '--keep']],
    [['--cached', '--cached']],
  ])('%j => usage error, exit 2, nothing delegated', async (args) => {
    const r = await runner(args as string[])
    expect(r.code, r.stdout + r.stderr).toBe(2)
    expect(r.stderr).toContain('--cached')
    expect(r.stderr).toContain('usage: node scripts/verify-sql-arms.mjs --cached')
    expect(existsSync(cacheDir)).toBe(false)
  })

  it('delegates to the wrapper (its message and exit code come through): CI set => the wrapper refuses', async () => {
    const r = await runner(['--cached'], { CI: 'true' })
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('verify-sql-arms-cached: CI is set')
    expect(existsSync(cacheDir)).toBe(false)
  })

  it('passes --base on: a bad ref is the wrapper\'s refusal', async () => {
    const r = await runner(['--cached', '--base', 'no-such-ref-anywhere'])
    expect(r.code).toBe(2)
    expect(r.stderr).toContain('verify-sql-arms-cached: --base "no-such-ref-anywhere"')
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// PARALLEL SPECS (cache follow-ups, Item 2): the real wrapper over real (fake-runner) children and real file locks.
describe('parallel specs in the cached wrapper', () => {
  const NAMES = ['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs']
  const SLEEP = 450 // long enough that specs started together overlap with margin (start skew is ~50-150 ms), short enough that the one-at-a-time cases stay cheap
  const spans = (): { name: string; start: number; end: number }[] =>
    existsSync(join(fakeDir, 'spans.log')) ? readFileSync(join(fakeDir, 'spans.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
  /** the most specs alive at the same moment */
  const peak = () => {
    const ev = spans().flatMap((s) => [[s.start, 1], [s.end, -1]] as [number, number][]).sort((x, y) => x[0] - y[0] || x[1] - y[1])
    let now = 0
    let best = 0
    for (const [, d] of ev) { now += d; best = Math.max(best, now) }
    return best
  }
  const overlap = (a: string, b: string) => {
    const x = spans().find((s) => s.name === a)!
    const y = spans().find((s) => s.name === b)!
    return x.start < y.end && y.start < x.end
  }
  const setup = (solo: Record<string, boolean | undefined> = {}) => {
    for (const n of ['c.mjs', 'd.mjs']) addSpec(n)
    for (const [n, v] of Object.entries(solo)) if (v !== undefined) put(`solo/${n}.txt`, String(v))
  }
  const sleepy = Object.fromEntries(NAMES.map((n) => [n, { sleep: SLEEP }]))
  const NON_SOLO = Object.fromEntries(NAMES.map((n) => [n, false]))

  it('non-solo specs run two at a time when a second slot is free: header, overlap, every pass published, counts right', async () => {
    setup(NON_SOLO)
    const r = await run(SEED, { slots: 2, behaviour: sleepy })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain('sql-arms: up to 2 specs at once (extra slots only when free)')
    expect(peak()).toBe(2)
    expect(published()).toEqual(NAMES)
    expect(r.stdout).toContain('4/4 executed specs passed')
    expect(r.stdout.match(/^PASS /gm)).toHaveLength(4)
  }, 60_000)

  it('SQLARMS_PARALLEL=3 with three free slots runs three at once; =1 runs one at a time', async () => {
    setup(NON_SOLO)
    expect((await run(SEED, { slots: 3, behaviour: sleepy, env: { SQLARMS_PARALLEL: '3' } })).code).toBe(0)
    expect(peak()).toBe(3)
    rmSync(join(fakeDir, 'spans.log'))
    rmSync(cacheDir, { recursive: true, force: true })
    clearCalls()
    const r = await run(SEED, { slots: 3, behaviour: sleepy, env: { SQLARMS_PARALLEL: '1' } })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(peak()).toBe(1)
  }, 90_000)

  it('no extra slot is free (SQLARMS_SLOTS=1) => one at a time, nothing waits for a slot', async () => {
    setup(NON_SOLO)
    const r = await run(SEED, { slots: 1, behaviour: sleepy })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(peak()).toBe(1)
    expect(r.stdout).toContain('up to 2 specs at once')
  }, 60_000)

  it('specs whose trace has no solo field (unknown) run alone, one at a time', async () => {
    setup({}) // no solo files
    const r = await run(SEED, { slots: 2, behaviour: sleepy })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    expect(peak()).toBe(1)
  }, 60_000)

  it('solo specs never overlap anything and run after the whole non-solo batch', async () => {
    setup({ 'a.mjs': true, 'b.mjs': false, 'c.mjs': false, 'd.mjs': false })
    const r = await run(SEED, { slots: 2, behaviour: sleepy })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    const s = spans()
    const a = s.find((x) => x.name === 'a.mjs')!
    for (const o of s.filter((x) => x.name !== 'a.mjs')) {
      expect(o.end, `${o.name} ended before the solo spec started`).toBeLessThanOrEqual(a.start)
    }
    expect(peak()).toBe(2) // the batch itself still overlapped
  }, 60_000)

  it('a spec that BECAME solo while the run was queued (the re-plan after the slot wait) runs alone, after the batch', async () => {
    setup(NON_SOLO)
    const r = await run(SEED, { slots: 2, holdSlot: 2, waitMs: 500, duringWait: [{ op: 'write', file: 'solo/b.mjs.txt', content: 'true' }], behaviour: sleepy })
    expect(r.code, r.stdout + r.stderr).toBe(0)
    const s = spans()
    const b = s.find((x) => x.name === 'b.mjs')!
    for (const o of s.filter((x) => x.name !== 'b.mjs')) expect(o.end, `${o.name} ended before b started`).toBeLessThanOrEqual(b.start)
    expect(overlap('a.mjs', 'c.mjs') || overlap('a.mjs', 'd.mjs') || overlap('c.mjs', 'd.mjs')).toBe(true) // the rest still ran in parallel
  }, 60_000)

  it('a bad SQLARMS_PARALLEL is refused before anything runs (exit 2, the knob named)', async () => {
    setup(NON_SOLO)
    for (const bad of ['0', '4', 'two']) {
      clearCalls()
      const r = await run(SEED, { slots: 2, env: { SQLARMS_PARALLEL: bad } })
      expect(r.code, bad).toBe(2)
      expect(r.stderr).toContain('SQLARMS_PARALLEL must be a whole number 1–3')
      expect(ran()).toEqual([])
    }
  }, 60_000)
})

describe('parallelFor (the wrapper\'s scheduler config)', () => {
  const slot = { slots: 3 }
  it('CI set => no parallel config at all (the sequential loop)', () => {
    expect(parallelFor({ env: { CI: 'true' }, slot, solo: () => false })).toBeUndefined()
    expect(parallelFor({ env: { CI: 'true', SQLARMS_PARALLEL: '9' }, slot, solo: () => false })).toBeUndefined()
  })
  it('max: default 2, 1-3 accepted, empty is the default, anything else is a RangeError', () => {
    const max = (v?: string) => parallelFor({ env: v === undefined ? {} : { SQLARMS_PARALLEL: v }, slot, solo: () => false })!.max
    expect([max(), max(''), max('1'), max('2'), max('3')]).toEqual([2, 2, 1, 2, 3])
    for (const bad of ['0', '4', '-1', '1.5', 'x', ' 2']) expect(() => max(bad), bad).toThrow(RangeError)
  })
  it('extra.tryTake is one non-blocking pass over the slot locks and release gives the lock back', () => {
    const held = new Set(['sqlarms-all-1', 'sqlarms-all-3'])
    const calls: string[] = []
    const locks = {
      tryAcquire: (name: string) => { calls.push(name); if (held.has(name)) return { acquired: false, owner: null }; held.add(name); return { acquired: true, lock: { name } } },
      release: (l: { name: string }) => { held.delete(l.name) },
    }
    const p = parallelFor({ env: {}, slot, locks, solo: () => false })!
    const lease = p.extra.tryTake()
    expect(lease).toMatchObject({ name: 'sqlarms-all-2' })
    expect(p.extra.tryTake()).toBeNull() // all three taken now: one pass, then null
    expect(calls).toEqual(['sqlarms-all-1', 'sqlarms-all-2', 'sqlarms-all-1', 'sqlarms-all-2', 'sqlarms-all-3'])
    p.extra.release(lease)
    expect(held.has('sqlarms-all-2')).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// SHORT-JOB PRIORITY (cache follow-ups, Item 3): which runs get a ticket, and the ticket's life in the real wrapper.
describe('priority tickets in the cached wrapper', () => {
  const ticketDir = () => join(lockDir, 'sqlarms-priority')
  const tickets = () => (existsSync(ticketDir()) ? readdirSync(ticketDir()).filter((f) => f.endsWith('.json')) : [])
  const until = async (what: string, ok: () => boolean, ms = 8000) => {
    const t0 = Date.now()
    while (!ok()) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
      await new Promise((r) => setTimeout(r, 15))
    }
  }
  const edit = (...names: string[]) => { for (const n of names) put(`inputs/${n}.sql`, 'v2') }
  const slotFile = () => join(lockDir, 'sqlarms-all-1.lock')

  describe('eligibility (priorityCandidate)', () => {
    let env: NodeJS.ProcessEnv
    beforeEach(() => { env = { SQLARMS_CACHE_DIR: cacheDir, HOME: home, PIPELINE_MACHINE_ID: 'test-machine-0001' } as unknown as NodeJS.ProcessEnv })
    const plan = (...names: string[]) => ({ run: names.map((name) => ({ name, solo: true })) })
    const pass = (spec: string, secs: unknown, passedAt: string, key = spec.padEnd(64, '0').replace(/[^0-9a-f]/g, 'a')) => {
      mkdirSync(join(cacheDir, 'passes'), { recursive: true })
      writeFileSync(join(cacheDir, 'passes', `${key}.json`), JSON.stringify({ spec, secs, passedAt }))
    }
    const attempt = async (spec: string, outcome: 'pass' | 'fail', ms: number) => {
      const t0 = Date.now() - 10_000
      let clock = t0
      const o = { env, now: () => clock }
      await beginAttempt({ spec, attemptId: ms.toString(16).padStart(32, '0'), worktree: '/x' }, o)
      clock = t0 + ms
      await endAttempt({ spec, attemptId: ms.toString(16).padStart(32, '0'), outcome, execHash: null }, o)
    }

    it('exactly one spec to run whose newest pass took <= 120 s: eligible (a SOLO spec too: solo only governs intra-run parallelism)', async () => {
      pass('a.mjs', 100, '2026-10-01T00:00:00Z', 'a'.repeat(64))
      pass('a.mjs', 400, '2026-09-01T00:00:00Z', 'b'.repeat(64)) // an older, slower pass does not count
      expect(await priorityCandidate(plan('a.mjs'), { env })).toBe('a.mjs')
    })
    it('the newest pass decides: 121 s is too long', async () => {
      pass('a.mjs', 121, '2026-10-01T00:00:00Z', 'a'.repeat(64))
      pass('a.mjs', 5, '2026-09-01T00:00:00Z', 'b'.repeat(64))
      expect(await priorityCandidate(plan('a.mjs'), { env })).toBeNull()
    })
    it('no pass file: the newest completed ledger attempt (endedAt - startedAt) is used', async () => {
      await attempt('a.mjs', 'fail', 90_000)
      expect(await priorityCandidate(plan('a.mjs'), { env })).toBe('a.mjs')
      await attempt('b.mjs', 'pass', 200_000)
      expect(await priorityCandidate(plan('b.mjs'), { env })).toBeNull()
    })
    it('unknown duration is not eligible; neither are several specs, no spec, or CI', async () => {
      expect(await priorityCandidate(plan('a.mjs'), { env })).toBeNull()
      pass('a.mjs', 1, '2026-10-01T00:00:00Z', 'a'.repeat(64))
      pass('b.mjs', 1, '2026-10-01T00:00:00Z', 'b'.repeat(64))
      expect(await priorityCandidate(plan('a.mjs', 'b.mjs'), { env })).toBeNull()
      expect(await priorityCandidate(plan(), { env })).toBeNull()
      expect(await priorityCandidate(plan('a.mjs'), { env: { ...env, CI: 'true' } as NodeJS.ProcessEnv })).toBeNull()
    })
    it('a pass file with a nonsense secs says nothing', async () => {
      pass('a.mjs', 'fast', '2026-10-01T00:00:00Z', 'a'.repeat(64))
      expect(await priorityCandidate(plan('a.mjs'), { env })).toBeNull()
    })
  })

  describe('parallelFor priority hooks', () => {
    it('beforeExtraLease is false and onWorkerIdle true exactly while SOMEONE ELSE has a live ticket; none on CI', () => {
      const lockOpts = { dir: lockDir, pid: 1234, host: 'h', isAlive: () => true }
      const p = parallelFor({ env: {}, slot: { slots: 2 }, lockOpts, solo: () => false })!
      expect(p.beforeExtraLease()).toBe(true)
      expect(p.onWorkerIdle()).toBe(false)
      const mine = createTicket({ spec: 'a.mjs', lockOpts, env: {} })
      expect(p.beforeExtraLease()).toBe(true) // its own ticket never blocks it
      mine.remove()
      const theirs = createTicket({ spec: 'b.mjs', lockOpts: { ...lockOpts, pid: 99 }, env: {} })
      expect(p.beforeExtraLease()).toBe(false)
      expect(p.onWorkerIdle()).toBe(true)
      theirs.remove()
      expect(p.beforeExtraLease()).toBe(true)
      expect(parallelFor({ env: { CI: 'true' }, slot: { slots: 2 }, lockOpts, solo: () => false })).toBeUndefined()
    })
  })

  describe('the ticket in a real wrapper process', () => {
    it('an eligible run (one short spec) writes its ticket BEFORE queuing and removes it once it holds a slot', async () => {
      await seed()
      edit('a.mjs')
      const { child, done } = start({ mode: 'plan-run', flags: READ, planOut: join(tmp, 'plan.json'), holdSlot: true, waitMs: 1500 })
      await until('the ticket', () => tickets().length === 1)
      expect(tickets()).toEqual([`${hostname()}-${child.pid}.json`])
      expect(JSON.parse(readFileSync(join(ticketDir(), tickets()[0]), 'utf8'))).toMatchObject({ pid: child.pid, host: hostname(), spec: 'a.mjs' })
      const r = await done
      expect(r.code, r.stdout + r.stderr).toBe(0)
      expect(ran()).toEqual(['a.mjs'])
      expect(tickets()).toEqual([])
    }, 60_000)

    it('a run with two specs to run gets no ticket', async () => {
      await seed()
      edit('a.mjs', 'b.mjs')
      const { done } = start({ mode: 'plan-run', flags: READ, planOut: join(tmp, 'plan.json'), holdSlot: true, waitMs: 900 })
      await new Promise((r) => setTimeout(r, 600))
      expect(tickets()).toEqual([])
      expect((await done).code).toBe(0)
      expect(tickets()).toEqual([])
    }, 60_000)

    it('the ticket is removed when the run throws after getting the slot (a stale plan)', async () => {
      await seed()
      edit('a.mjs')
      const { done } = start({ mode: 'plan-run', flags: READ, holdSlot: true, waitMs: 900, duringWait: [write('scripts/sql-arms/zz.mjs', 'x')] })
      await until('the ticket', () => tickets().length === 1)
      const r = await done
      expect(r.code).toBe(1)
      expect(r.stderr).toContain('stale plan: inventory changed')
      expect(tickets()).toEqual([])
    }, 60_000)

    it('SIGTERM while queued removes the ticket at once (exit 130)', async () => {
      await seed()
      edit('a.mjs')
      const { child, done } = start({ mode: 'plan-run', flags: READ, holdSlot: true, waitMs: 20_000 })
      await until('the ticket', () => tickets().length === 1)
      child.kill('SIGTERM')
      const r = await done
      expect(r.code, r.stdout + r.stderr).toBe(130)
      expect(tickets()).toEqual([])
      expect(ran()).toEqual([])
    }, 60_000)

    it('the SIGTERM handlers are installed before the ticket is visible (a signal in between would kill the run and strand the ticket)', async () => {
      await seed()
      edit('a.mjs')
      const orderLog = join(tmp, 'order.log')
      const { child, done } = start({ mode: 'plan-run', flags: READ, holdSlot: true, waitMs: 20_000, orderLog })
      await until('the ticket', () => tickets().length === 1)
      child.kill('SIGTERM')
      const r = await done
      expect(r.code, r.stdout + r.stderr).toBe(130)
      expect(readFileSync(orderLog, 'utf8').trim().split('\n')).toEqual(['handlers-installed tickets-visible=0'])
      expect(tickets()).toEqual([])
    }, 60_000)

    // two specs to run, one slot: while the first runs a foreign ticket (planted for the test's own live pid) appears
    const plant = () => createTicket({ spec: 'short.mjs', lockOpts: { dir: lockDir }, env: {} })
    const ticketCase = async (extra: Record<string, unknown> = {}) => {
      await seed()
      edit('a.mjs', 'b.mjs')
      const run_ = start({ mode: 'plan-run', flags: READ, planOut: join(tmp, 'plan.json'), behaviour: { 'a.mjs': { sleep: 400 } }, slots: 1, ...extra })
      await until('a to start (the run holds the slot)', () => ran().includes('a.mjs'))
      const ticket = plant() // a short run queues up while a is running
      try {
        await until('a to finish and the slot to be given up', () => ran().includes('a.mjs') && !existsSync(slotFile()), 15_000)
      } catch (e) {
        run_.child.kill('SIGKILL')
        const r = await run_.done
        throw new Error(`${(e as Error).message}\n${r.stdout}\n${r.stderr}`)
      }
      return { ticket, ...run_ }
    }

    it('yields between specs, waits for the ticket, re-queues, and re-keys: a spec edited during the park is still published', async () => {
      const { ticket, done } = await ticketCase({ yieldWaitMs: 20_000 })
      expect(ran()).toEqual(['a.mjs']) // b has NOT started: the slot went to the ticket
      put('inputs/b.mjs.sql', 'v3') // edited while the run is parked
      ticket.remove() // the short run is done
      const r = await done
      expect(r.code, r.stdout + r.stderr).toBe(0)
      expect(r.stdout).toContain('giving up this slot between specs (yield 1/3)')
      expect(r.stdout).toContain('re-queuing for a slot (1 specs left)')
      expect(ran()).toEqual(['a.mjs', 'b.mjs'])
      expect(r.stdout).not.toContain('not cached: b.mjs') // the key was refreshed on the re-acquire
      expect(passes().filter((p) => p.spec === 'b.mjs')).toHaveLength(2) // the seed's pass and the new one
    }, 60_000)

    it('losing the slot after specs have run is reported as "N specs ran", never "no spec ran"', async () => {
      const { ticket, done } = await ticketCase({ yieldWaitMs: 20_000, slotWaitMs: 600 })
      const held = lockLib.tryAcquire('sqlarms-all-1', { dir: lockDir }) // the short run took the slot and keeps it
      expect(held.acquired).toBe(true)
      ticket.remove()
      const r = await done
      expect(r.code).toBe(1)
      expect(r.stderr).toContain('1 spec ran before the run lost its slot')
      expect(r.stderr).not.toContain('no spec ran')
      if (held.acquired) lockLib.release(held.lock)
    }, 60_000)
  })
})
