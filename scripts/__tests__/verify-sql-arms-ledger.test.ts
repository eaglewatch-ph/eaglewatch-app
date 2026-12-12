// The runner's single-spec mode records every local execution in the attempt ledger (spec §2; plan Task 3). Docker is a
// test double (fixtures/fake-docker/docker, first on PATH), so no container and no network are ever involved.
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { acquire, release } from '../pipeline/lib/locks.mjs'
import { runShellAsync } from '../pipeline/lib/proc.mjs'
import { ledgerLockName, readLedger } from '../lib/sql-arms-attempts.mjs'
import { isProcessRunning } from '../lib/sql-arms-containers.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const FAKE_DIR = join(ROOT, 'scripts', '__tests__', 'fixtures', 'fake-docker')
const SPEC = '000-runner-sentinel-selftest.mjs'
const SPEC_PATH = `scripts/sql-arms/${SPEC}`
const ME = 'test-machine-0001'
const ID = 'a'.repeat(32)

let tmp: string
let cache: string
const kids = new Set<ChildProcess>()
const realSetTimeout = setTimeout // captured before any test fakes timers
const ledgerDir = () => join(cache, 'ledger', SPEC)
const dockerLog = () => join(tmp, 'docker.log')
const ready = () => join(tmp, 'ready')
const resume = () => join(tmp, 'resume')
const recordFiles = () => (existsSync(ledgerDir()) ? readdirSync(ledgerDir()).filter((f) => f.endsWith('.json') && f !== 'state.json') : [])
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const records = () => recordFiles().map((f) => readJson(join(ledgerDir(), f)))
const logLines = () => (existsSync(dockerLog()) ? readFileSync(dockerLog(), 'utf8').split('\n').filter(Boolean) : [])

/** An env with no CI and nothing inherited but PATH (the fake docker first) and HOME. */
function runnerEnv(over: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: `${FAKE_DIR}:${process.env.PATH ?? ''}`,
    HOME: process.env.HOME ?? '',
    SQLARMS_CACHE_DIR: cache,
    PIPELINE_MACHINE_ID: ME,
    FAKE_DOCKER_LOG: dockerLog(),
    FAKE_DOCKER_READY: ready(),
    FAKE_DOCKER_RESUME: resume(),
    ...over,
  } as unknown as NodeJS.ProcessEnv
}

type Done = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }
function start(args: string[], env: NodeJS.ProcessEnv): { child: ChildProcess; done: Promise<Done> } {
  const child = spawn(process.execPath, ['scripts/verify-sql-arms.mjs', ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  kids.add(child)
  let stdout = ''
  let stderr = ''
  child.stdout?.on('data', (d) => { stdout += d })
  child.stderr?.on('data', (d) => { stderr += d })
  const done = new Promise<Done>((res) => child.on('close', (code, signal) => res({ code, signal, stdout, stderr })))
  return { child, done }
}
async function waitFor(what: string, ok: () => boolean, ms = 10_000) {
  const until = Date.now() + ms
  while (!ok()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => realSetTimeout(r, 25))
  }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'sql-arms-runner-ledger-'))
  cache = join(tmp, 'cache')
})
afterEach(() => {
  // No orphans whatever happened: every runner is its own process group (detached), so one SIGKILL of the group takes the
  // runner AND its fake-docker `sleep` with it (the same mechanism as killTree in scripts/pipeline/lib/proc.mjs).
  for (const c of kids) {
    try { if (c.pid) process.kill(-c.pid, 'SIGKILL') } catch { /* the group is already gone */ }
  }
  kids.clear()
  try { writeFileSync(resume(), '') } catch { /* tmp already gone */ } // releases any fake docker still polling the barrier
  rmSync(tmp, { recursive: true, force: true })
})

describe('verify-sql-arms single-spec mode: the attempt ledger', () => {
  it('1. docker run fails => the record ends "fail" with a 64-hex execHash (never stays running)', async () => {
    const { done } = start([SPEC_PATH], runnerEnv({ FAKE_DOCKER_MODE: 'fail' }))
    const r = await done
    expect(r.code).toBe(1)
    const recs = records()
    expect(recs).toHaveLength(1)
    expect(recs[0]).toMatchObject({ outcome: 'fail', spec: SPEC })
    expect(recs[0].execHash).toMatch(/^[0-9a-f]{64}$/)
    expect(recs[0].endSeq).toBeGreaterThan(recs[0].startSeq)
  }, 30_000)

  it('1b. an exception before docker (a payloadFrom anchor that is gone) => the record ends "fail" with a null execHash and the run exits 1', async () => {
    const badSpec = join(tmp, 'anchor-gone.mjs')
    writeFileSync(badSpec, "export default { fixture: '', payloadFrom: { file: 'package.json', from: 'NO-SUCH-ANCHOR-LINE', to: 'x' }, arms: [] }\n")
    const r = await start([badSpec], runnerEnv({ FAKE_DOCKER_MODE: 'fail' })).done
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/start anchor not found/)
    const recs = readdirSync(join(cache, 'ledger', 'anchor-gone.mjs')).filter((x) => x.endsWith('.json') && x !== 'state.json')
    expect(recs).toHaveLength(1)
    expect(readJson(join(cache, 'ledger', 'anchor-gone.mjs', recs[0]))).toMatchObject({ outcome: 'fail', execHash: null })
    expect(logLines()).toEqual([]) // it never reached docker
  }, 30_000)

  it('2. --attempt-id <32 hex> names the record and is not taken for the spec path', async () => {
    const { done } = start([SPEC_PATH, '--attempt-id', ID], runnerEnv({ FAKE_DOCKER_MODE: 'fail' }))
    await done
    expect(recordFiles()).toEqual([`${ID}.json`])
    // and the id may come first, or in --attempt-id=<id> form: the spec path is still the spec
    rmSync(cache, { recursive: true, force: true })
    const b = 'b'.repeat(32)
    await start(['--attempt-id', b, SPEC_PATH], runnerEnv({ FAKE_DOCKER_MODE: 'fail' })).done
    expect(recordFiles()).toEqual([`${b}.json`])
    rmSync(cache, { recursive: true, force: true })
    const c = 'c'.repeat(32)
    await start([`--attempt-id=${c}`, SPEC_PATH], runnerEnv({ FAKE_DOCKER_MODE: 'fail' })).done
    expect(recordFiles()).toEqual([`${c}.json`])
  }, 60_000)

  it('3. a malformed --attempt-id (or one with --all) is a usage error: exit 2, no record, no docker', async () => {
    for (const args of [[SPEC_PATH, '--attempt-id', 'nothex'], [SPEC_PATH, '--attempt-id', 'A'.repeat(32)], [SPEC_PATH, '--attempt-id'], ['--all', '--attempt-id', ID]]) {
      const r = await start(args, runnerEnv({ FAKE_DOCKER_MODE: 'fail' })).done
      expect(r.code, args.join(' ')).toBe(2)
      expect(r.stderr, args.join(' ')).toMatch(/--attempt-id/)
    }
    expect(existsSync(join(cache, 'ledger'))).toBe(false)
    expect(logLines()).toEqual([])
  }, 60_000)

  it('4. SIGTERM mid-run => exit 130, the record ends "interrupted" and the container cleanup ran', async () => {
    const { child, done } = start([SPEC_PATH], runnerEnv({ FAKE_DOCKER_MODE: 'hang' }))
    await waitFor('the fake docker run to start', () => existsSync(ready()))
    expect(records()[0].outcome).toBe('running')
    child.kill('SIGTERM')
    const r = await done
    expect(r.code).toBe(130)
    expect(records()).toHaveLength(1)
    expect(records()[0]).toMatchObject({ outcome: 'interrupted' })
    expect(records()[0].execHash).toMatch(/^[0-9a-f]{64}$/)
    expect(logLines().some((l) => /^rm -f -v sqlarms-/.test(l))).toBe(true)
  }, 30_000)

  it('5. SIGKILL of the whole group (the verifier\'s real timeout) leaves "running"; readLedger then abandons it', async () => {
    const env = runnerEnv({ FAKE_DOCKER_MODE: 'hang', CI: '' })
    // runShellAsync is what verify steps use: its timeout calls killTree => SIGKILL of the process group. The timeout is the helper's
    // own, but its clock is faked and advanced only once the fake docker has said the run is under way (the record is written before
    // that), so the outcome does not depend on how fast this machine starts a node process: a wall-clock 2 s window used to expire
    // before the runner had recorded anything whenever the machine was loaded. Only timers are faked; the spawn, the kill and the
    // ledger are real.
    const TIMEOUT_MS = 60_000
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let r: Awaited<ReturnType<typeof runShellAsync>>
    try {
      const pending = runShellAsync(`${JSON.stringify(process.execPath)} scripts/verify-sql-arms.mjs ${SPEC_PATH}`, {
        cwd: ROOT,
        env,
        timeoutMs: TIMEOUT_MS,
        onStart: (pid?: number) => { if (pid) kids.add({ pid } as ChildProcess) }, // afterEach kills the group if the test dies first
      })
      await waitFor('the fake docker run to start', () => existsSync(ready()), 25_000)
      vi.advanceTimersByTime(TIMEOUT_MS) // the verifier's timeout fires now: killTree on the whole group
      r = await pending
    } finally {
      vi.useRealTimers()
    }
    expect(r.timedOut).toBe(true)
    expect(records()).toHaveLength(1)
    expect(records()[0].outcome).toBe('running')
    // The runner's pid can outlive the group's SIGKILL for a moment on a loaded machine (the shell closes first); readLedger abandons only
    // a record whose pid is gone, so wait (bounded) for that exact condition, with the liveness check readLedger itself applies.
    const runnerPid = records()[0].pid as number
    await waitFor('the SIGKILLed runner to be gone', () => !isProcessRunning(runnerPid), 10_000)
    const led = await readLedger(SPEC, { env: { SQLARMS_CACHE_DIR: cache, PIPELINE_MACHINE_ID: ME } as unknown as NodeJS.ProcessEnv })
    expect(led.ok).toBe(true)
    expect(records()[0]).toMatchObject({ outcome: 'abandoned' })
    expect(led.ok && led.revokedSeq).toBeGreaterThan(0)
    expect(led.ok && led.revokedSeq).toBe(records()[0].endSeq)
  }, 30_000)

  it('6. an unwritable cache dir => exit 2 "cannot record the attempt", and docker was never asked to ps or run', async () => {
    writeFileSync(join(tmp, 'a-file'), '')
    const r = await start([SPEC_PATH], runnerEnv({ SQLARMS_CACHE_DIR: join(tmp, 'a-file', 'cache'), FAKE_DOCKER_MODE: 'fail' })).done
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/^verify-sql-arms: cannot record the attempt/)
    expect(logLines().filter((l) => /^(ps|run)\b/.test(l))).toEqual([])
    expect(logLines()).toEqual([])
  }, 30_000)

  it('7. CI=true => no ledger directory is created', async () => {
    const r = await start([SPEC_PATH], runnerEnv({ FAKE_DOCKER_MODE: 'fail', CI: 'true' })).done
    expect(r.code).toBe(1)
    expect(existsSync(join(cache, 'ledger'))).toBe(false)
    expect(existsSync(cache)).toBe(false)
  }, 30_000)

  it('8a. the terminal record cannot be written (ledger lock held) => "could not record", exit 1, still running, later abandoned', async () => {
    const env = runnerEnv({ FAKE_DOCKER_MODE: 'fail-after-ready' })
    const { done } = start([SPEC_PATH], env)
    await waitFor('the barrier', () => existsSync(ready()))
    const locks = join(cache, 'locks')
    const lock = await acquire(ledgerLockName(SPEC), { waitMs: 5000, pollMs: 20, dir: locks } as Parameters<typeof acquire>[1])
    let r: Done
    try {
      writeFileSync(resume(), '')
      r = await done // END waits 30 s for the lock this test keeps
    } finally {
      release(lock)
    }
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/could not record the fail in the ledger/)
    expect(r.stderr).toMatch(/treated as abandoned/)
    expect(records()).toHaveLength(1)
    expect(records()[0].outcome).toBe('running')
    const led = await readLedger(SPEC, { env: { SQLARMS_CACHE_DIR: cache, PIPELINE_MACHINE_ID: ME } as unknown as NodeJS.ProcessEnv })
    expect(records()[0]).toMatchObject({ outcome: 'abandoned' })
    expect(led.ok && led.revokedSeq).toBe(records()[0].endSeq)
  }, 60_000)

  it('8b. state.json cannot be checkpointed after the record => "could not record", the record says fail, a read reconciles', async () => {
    const env = runnerEnv({ FAKE_DOCKER_MODE: 'fail-after-ready' })
    const { done } = start([SPEC_PATH], env)
    await waitFor('the barrier', () => existsSync(ready()))
    const statePath = join(ledgerDir(), 'state.json')
    rmSync(statePath)
    mkdirSync(statePath)
    writeFileSync(resume(), '')
    const r = await done
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/could not record the fail in the ledger/)
    expect(records()).toHaveLength(1)
    const rec = records()[0]
    expect(rec.outcome).toBe('fail')
    rmSync(statePath, { recursive: true })
    const rlEnv = { SQLARMS_CACHE_DIR: cache, PIPELINE_MACHINE_ID: ME } as unknown as NodeJS.ProcessEnv
    const led = await readLedger(SPEC, { env: rlEnv })
    expect(led.ok && led.revokedSeq).toBe(rec.endSeq)
    const next = await start([SPEC_PATH], runnerEnv({ FAKE_DOCKER_MODE: 'fail' })).done
    expect(next.code).toBe(1)
    expect(records().map((x) => x.startSeq).sort((a, b) => a - b)).toContain(rec.endSeq + 1)
  }, 60_000)

  it('9. reusing the attempt id of a finished run => exit 2 and no docker call at all', async () => {
    await start([SPEC_PATH, '--attempt-id', ID], runnerEnv({ FAKE_DOCKER_MODE: 'fail' })).done
    expect(records()).toHaveLength(1)
    writeFileSync(dockerLog(), '')
    const r = await start([SPEC_PATH, '--attempt-id', ID], runnerEnv({ FAKE_DOCKER_MODE: 'fail' })).done
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/cannot record the attempt/)
    expect(logLines()).toEqual([])
    expect(records()).toHaveLength(1)
  }, 60_000)
})
