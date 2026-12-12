// The runner's `--all` loop lives in scripts/lib/sql-arms-run-all.mjs (plan Task 4). The GOLDEN tests below were captured from the
// runner BEFORE the loop moved and pin that the move changed nothing a CI log or a person can see: the real runner, run `--all`
// (and `--all --shard 2/3`) over a fake repo whose docker is a double that always fails, prints byte-identical output.
//
// Isolation: HOME is a temp dir (os.homedir() follows it, so the machine-wide slot lock directory -- ~/.claude/pipeline-state/locks,
// no env var for it -- is a private one and no other session's slot is touched), SQLARMS_CACHE_DIR is a temp dir, SQLARMS_SLOTS=1,
// and the fake docker is first on PATH. To re-capture after an INTENDED output change: SQLARMS_GOLDEN_WRITE=1 npx vitest run <this file>.
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { release, tryAcquire } from '../pipeline/lib/locks.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const FAKE_DIR = join(ROOT, 'scripts', '__tests__', 'fixtures', 'fake-docker')
const GOLDEN_DIR = join(ROOT, 'scripts', '__tests__', 'fixtures', 'sql-arms-run-all')

let tmp: string
const kids = new Set<ChildProcess>()

beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'sql-arms-run-all-')) })
afterEach(() => {
  // every child is its own process group, so one SIGKILL of the group also takes any grandchild (the runner's spec runs)
  for (const c of kids) {
    try { if (c.pid) process.kill(-c.pid, 'SIGKILL') } catch { /* the group is already gone */ }
  }
  kids.clear()
  rmSync(tmp, { recursive: true, force: true })
})

type Done = { code: number | null; stdout: string; stderr: string }
function runCollect(cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): Promise<Done> {
  return new Promise((res) => {
    const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    kids.add(child)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d) => { stdout += d })
    child.stderr?.on('data', (d) => { stderr += d })
    child.on('close', (code) => { kids.delete(child); res({ code, stdout, stderr }) })
  })
}

/** A repo whose scripts/sql-arms holds `names`, each a minimal valid spec (the fake docker fails the moment it is asked to run one). */
function fakeRepo(names: string[]): string {
  const repo = join(tmp, 'repo')
  mkdirSync(join(repo, 'scripts', 'sql-arms'), { recursive: true })
  for (const n of names) {
    writeFileSync(join(repo, 'scripts', 'sql-arms', n), `export default { fixture: '', payload: 'SELECT 1;', arms: [{ name: 'x', expect: 'pass' }] }\n`)
  }
  return repo
}

/** Output with everything that legitimately differs between runs or after the move removed; message text, line order, counts and shard labels stay. */
function normalise(text: string): string {
  const roots = [...new Set([tmp, realpathSync(tmp)])]
  let out = text
  for (const r of roots) out = out.split(r).join('<tmp>')
  for (const r of [...new Set([ROOT, realpathSync(ROOT)])]) out = out.split(r).join('<repo>')
  return out
    // Present only when the event loop happened to be mid-tick: timing, not behaviour. failureGist prints the LAST five non-empty lines
    // of a child's output, so that one extra frame also decides whether node's caret line (under the source excerpt) still fits.
    .replace(/^[ \t]*at process\.processTicksAndRejections.*\n/gm, '')
    .replace(/^[ \t]*\^[ \t]*\n/gm, '')
    .replace(/(file:\/\/)?\/[^\s()]+:\d+:\d+/g, '<loc>') // stack frames (the extraction moves their line numbers)
    .replace(/(\.mjs):\d+$/gm, '$1:<line>') // node's "file:///…/verify-sql-arms.mjs:356" header over an uncaught error: same move, no column
    .replace(/Node\.js v\d+\.\d+\.\d+/g, 'Node.js v<ver>') // the machine's node, not the runner's behaviour
    .replace(/\s+\d+s\s+/g, ' Ns ')
    .replace(/in \d+s/g, 'in Ns')
}

async function capture(names: string[], extra: string[]): Promise<{ code: number | null; text: string }> {
  const home = join(tmp, 'home')
  mkdirSync(home, { recursive: true })
  const env = {
    PATH: `${FAKE_DIR}:${process.env.PATH ?? ''}`,
    HOME: home,
    SQLARMS_CACHE_DIR: join(tmp, 'cache'),
    SQLARMS_SLOTS: '1',
    PIPELINE_MACHINE_ID: 'test-machine-0001',
  } as unknown as NodeJS.ProcessEnv
  const r = await runCollect(process.execPath, [join(ROOT, 'scripts', 'verify-sql-arms.mjs'), '--all', ...extra], { cwd: fakeRepo(names), env })
  return { code: r.code, text: `--- stdout ---\n${normalise(r.stdout)}\n--- stderr ---\n${normalise(r.stderr)}\n` }
}

function expectGolden(file: string, text: string) {
  const target = join(GOLDEN_DIR, file)
  if (process.env.SQLARMS_GOLDEN_WRITE === '1') {
    mkdirSync(GOLDEN_DIR, { recursive: true })
    writeFileSync(target, text)
  }
  expect(existsSync(target)).toBe(true)
  expect(text).toBe(readFileSync(target, 'utf8'))
}

describe('golden: the real runner `--all` output is unchanged by extracting the loop', () => {
  it('--all over three failing specs (PASS/FAIL lines, failure gists, the replay at the bottom, the summary)', async () => {
    const { code, text } = await capture(['a-one.mjs', 'b-two.mjs', 'c-three.mjs'], [])
    expect(code).toBe(1)
    expectGolden('golden-fail.txt', text)
  }, 60_000)

  it('--all --shard 2/3 over six failing specs (the shard line, only this shard executed, the shard summary)', async () => {
    const { code, text } = await capture(['a-one.mjs', 'b-two.mjs', 'c-three.mjs', 'd-four.mjs', 'e-five.mjs', 'f-six.mjs'], ['--shard', '2/3'])
    expect(code).toBe(1)
    expectGolden('golden-shard.txt', text)
  }, 60_000)
})

// ---- runSpecs, driven in its own process (fixtures/sql-arms-run-all/driver.mjs) over a fake runner (no docker) ----------------
const DRIVER = join(GOLDEN_DIR, 'driver.mjs')
const FAKE_RUNNER = join(GOLDEN_DIR, 'fake-runner.mjs')
const NAMES = ['a-pass.mjs', 'b-fail.mjs', 'c-pass.mjs']

type Drive = Done & { result: any; line: string }
type DriveCfg = Record<string, unknown>
function writeCfg(scenario: string, extra: DriveCfg = {}): string {
  const dir = join(tmp, 'run')
  const cwd = join(tmp, 'cwd')
  mkdirSync(dir, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const file = join(tmp, `${scenario}.json`)
  writeFileSync(file, JSON.stringify({
    scenario, runnerEntry: FAKE_RUNNER, names: NAMES, specDir: 'specs', dir, cwd, lockDir: join(tmp, 'locks'),
    slot: { slots: 1, waitMs: 60_000, pollMs: 20 }, ...extra,
  }))
  return file
}
const calls = () => (existsSync(join(tmp, 'run', 'calls.log')) ? readFileSync(join(tmp, 'run', 'calls.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
function startDriver(file: string): { child: ChildProcess; done: Promise<Done> } {
  const env = { PATH: process.env.PATH ?? '', HOME: join(tmp, 'home') } as unknown as NodeJS.ProcessEnv
  let resolveDone!: (d: Done) => void
  const done = new Promise<Done>((r) => { resolveDone = r })
  const child = spawn(process.execPath, [DRIVER, file], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  kids.add(child)
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (d) => { stdout += d })
  child.stderr?.on('data', (d) => { stderr += d })
  child.on('close', (code) => { kids.delete(child); resolveDone({ code, stdout, stderr }) })
  return { child, done }
}
async function drive(scenario: string, extra: DriveCfg = {}): Promise<Drive> {
  const r = await startDriver(writeCfg(scenario, extra)).done
  const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT ') || l.startsWith('THROWN ')) ?? ''
  return { ...r, line, result: line.startsWith('RESULT ') ? JSON.parse(line.slice(7)) : null }
}
const logLines = (out: string) => out.split('\n').filter((l) => !l.startsWith('RESULT ') && !l.startsWith('THROWN ') && l !== '')

describe('runSpecs', () => {
  it('prints PASS/FAIL lines in order with the failure gist under a FAIL, and returns the failures and counts', async () => {
    const d = await drive('plain')
    expect(d.code).toBe(0)
    expect(logLines(d.stdout).map((l) => l.replace(/\s+\d+s\s+/, ' Ns '))).toEqual([
      'PASS Ns a-pass.mjs',
      'FAIL Ns b-fail.mjs',
      '      ran b-fail.mjs',
      '      boom from b-fail.mjs',
      'PASS Ns c-pass.mjs',
    ])
    expect(d.stdout).toMatch(/^PASS {2}\s*\d+s {2}a-pass\.mjs$/m) // the frozen column layout: padStart(3) + "s" + two spaces
    expect(d.result.executed).toBe(3)
    expect(d.result.skipped).toBe(0)
    expect(d.result.failures).toEqual([{ name: 'b-fail.mjs', out: 'ran b-fail.mjs\nboom from b-fail.mjs\n', status: 1 }])
    expect(calls().map((c) => c.name)).toEqual(NAMES)
  }, 30_000)

  it('onResult gets ok/code/secs/out/extraArgs for every executed spec', async () => {
    const d = await drive('plain')
    expect(d.result.results.map((r: any) => [r.name, r.ok, r.code, r.extraArgs])).toEqual([
      ['a-pass.mjs', true, 0, []],
      ['b-fail.mjs', false, 1, []],
      ['c-pass.mjs', true, 0, []],
    ])
    for (const r of d.result.results) expect(typeof r.secs).toBe('number')
    expect(d.result.results[1].out).toContain('boom from b-fail.mjs')
  }, 30_000)

  it('a spec skip() answers is printed as that line and never executed', async () => {
    const d = await drive('skip', { skipName: 'b-fail.mjs' })
    expect(logLines(d.stdout).map((l) => l.replace(/\s+\d+s\s+/, ' Ns '))).toEqual(['PASS Ns a-pass.mjs', 'SKIP  test  b-fail.mjs', 'PASS Ns c-pass.mjs'])
    expect(calls().map((c) => c.name)).toEqual(['a-pass.mjs', 'c-pass.mjs'])
    expect(d.result).toMatchObject({ executed: 2, skipped: 1, failures: [] })
  }, 30_000)

  it('asks skip() only once the slot is held and afterSlot has run, so afterSlot can change the answer', async () => {
    const d = await drive('skip-after-slot', { skipName: 'a-pass.mjs' })
    expect(d.result.events).toEqual(['afterSlot (slot held: true)', 'skip:a-pass.mjs', 'skip:b-fail.mjs', 'skip:c-pass.mjs'])
    expect(logLines(d.stdout)[0]).toBe('SKIP  test  a-pass.mjs')
    expect(calls().map((c) => c.name)).toEqual(['b-fail.mjs', 'c-pass.mjs'])
  }, 30_000)

  it('beforeSpec args reach the child, after the spec path, and onResult reports them', async () => {
    const d = await drive('before-spec')
    expect(calls().map((c) => [c.name, c.extra])).toEqual([
      ['a-pass.mjs', ['--attempt-id', 'id-a-pass.mjs']],
      ['b-fail.mjs', ['--attempt-id', 'id-b-fail.mjs']],
      ['c-pass.mjs', ['--attempt-id', 'id-c-pass.mjs']],
    ])
    expect(d.result.results.map((r: any) => r.extraArgs[1])).toEqual(['id-a-pass.mjs', 'id-b-fail.mjs', 'id-c-pass.mjs'])
  }, 30_000)

  it('runs the children in the given cwd with the given env', async () => {
    await drive('plain')
    const c = calls()
    expect(c).toHaveLength(3)
    for (const x of c) expect(x).toMatchObject({ cwd: realpathSync(join(tmp, 'cwd')), probe: 'probe-value' })
  }, 30_000)

  it('afterSlot throwing stops before the first spec, releases the slot and rethrows', async () => {
    const d = await drive('after-slot-throws')
    expect(d.code).toBe(3)
    expect(d.line).toBe('THROWN Error: stale plan | slot free again: true')
    expect(calls()).toEqual([])
    expect(logLines(d.stdout)).toEqual([])
  }, 30_000)

  it('SlotTimeoutError propagates unchanged when every slot is held', async () => {
    const lockDir = join(tmp, 'locks')
    const held = tryAcquire('sqlarms-all-1', { dir: lockDir }) // this worker's pid: live, so never reclaimed
    expect(held.acquired).toBe(true)
    try {
      const d = await drive('plain', { slot: { slots: 1, waitMs: 150, pollMs: 20 } })
      expect(d.code).toBe(3)
      expect(d.line).toMatch(/^THROWN SlotTimeoutError: gave up waiting for a sql-arms slot/)
      expect(calls()).toEqual([])
    } finally {
      release(held.lock)
    }
  }, 30_000)

  it('SIGTERM to the parent is forwarded to the running child as SIGTERM, and the parent exits 130', async () => {
    const { child, done } = startDriver(writeCfg('plain', { names: ['d-term.mjs', 'e-pass.mjs'] }))
    const ready = join(tmp, 'run', 'ready')
    const until = Date.now() + 15_000
    while (!existsSync(ready) && Date.now() < until) await new Promise((r) => setTimeout(r, 25))
    expect(existsSync(ready)).toBe(true) // the child has installed its SIGTERM handler
    process.kill(child.pid as number, 'SIGTERM') // the parent only: the child must hear it from the loop, not from the signal
    const r = await done
    expect(r.code).toBe(130)
    expect(readFileSync(join(tmp, 'run', 'got-term'), 'utf8')).toBe('d-term.mjs')
    expect(calls().map((c) => c.name)).toEqual(['d-term.mjs']) // nothing started after the signal
    expect(r.stdout).not.toMatch(/^(PASS|FAIL)/m) // the interrupted spec is cancelled, not reported failed
  }, 30_000)
})
