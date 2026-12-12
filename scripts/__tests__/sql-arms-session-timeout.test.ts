// The runner caps every psql session (SESSION_TIMEOUT_MS, 60s). A session that hangs must be killed (client AND server
// backend), reported as a TIMEOUT failure, and must not leak the throwaway container. None of that had a test, because the
// cap is 60s and the real thing needs Docker.
//
// DOCKER-FREE. The real runner (`node scripts/verify-sql-arms.mjs <spec>`) runs as a child process with a FAKE `docker`
// first on PATH. The fake keeps a log of every call and tracks which containers are "up" (run adds, rm removes), answers
// the runner's plumbing (readiness, role creation and read-back) and HANGS on the arm session, the way a lock wait or a
// pg_sleep would. The timeout is shortened to 2000 ms through SQLARMS_SESSION_TIMEOUT_MS (well above a cold fake-docker start, so the
// runner's own setup psql calls cannot trip it), the test-only override read by
// sessionTimeoutMs() (scripts/lib/sql-arms-exec.mjs); the default is pinned separately below.
//
// Mutation proof (each turns a named test red; restore afterwards):
//   * delete `removeContainer()` in the runner's `finally`            -> "removes the container it created" (live set not empty)
//   * delete `if (r.timedOut) await terminateBackends(appName)`       -> "terminates the server backend of the hung session"
//   * make runPsql return `timeout: ''`                               -> "fails the arm and names the timeout"
//   * change DEFAULT_SESSION_TIMEOUT_MS from 60_000                   -> "defaults to 60 seconds"
//   * replace `sessionTimeoutMs(...)` in the runner with a literal      -> "SESSION_TIMEOUT_MS is assigned only from sessionTimeoutMs(...)"
//   * runner passes `undefined` instead of spec.sessionTimeoutMs        -> "passes the spec's sessionTimeoutMs" and "a spec's out-of-range sessionTimeoutMs exits 2"
//   * sessionTimeoutMs ignores specMs (returns the default)             -> "uses the spec's value when no env override is set"
//   * check the spec value before the env var (env no longer wins)      -> "the env override wins over the spec" (unit and runner level)
//   * drop the lower bound (specMs < DEFAULT) or the upper bound        -> "rejects an out-of-range or non-integer spec value" (59_999 / 600_001)
//   * drop Number.isSafeInteger for the spec (60_000.5, 300_000.5 pass; '300000' still fails the bounds, 1.5 is below the floor)
//                                                                     -> "rejects an out-of-range or non-integer spec value" (60_000.5 / 300_000.5)
//   (a spec value below the 60 s floor cannot be used to shorten a runner-level test, hence the env override at runner level)
import { describe, it, expect, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_SESSION_TIMEOUT_MS, MAX_SPEC_SESSION_TIMEOUT_MS, sessionTimeoutMs } from '../lib/sql-arms-exec.mjs'

const RUNNER = path.resolve('scripts/verify-sql-arms.mjs')

// Plain-JS fake. Any docker verb the runner has no reason to call exits 99, so a runner change that starts using a new
// verb fails loudly here instead of silently passing against a fake that says yes to everything.
const FAKE_DOCKER = `#!${process.execPath}
const fs = require('node:fs')
const log = (o) => fs.appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(o) + '\\n')
const a = process.argv.slice(2)
const verb = a[0]
if (verb === 'ps') process.exit(0)
if (verb === 'run') { log({ op: 'run', name: a[a.indexOf('--name') + 1], args: a }); process.exit(0) }
if (verb === 'rm') { log({ op: 'rm', args: a.slice(1) }); process.exit(0) }
if (verb === 'exec') {
  const sql = a.indexOf('-c') !== -1 ? a[a.indexOf('-c') + 1] : ''
  if (sql.includes('pg_terminate_backend')) { log({ op: 'terminate', sql }); process.exit(0) }
  if (!a.includes('psql')) process.exit(0) // readiness probe, sleep
  const app = (a.find((x) => x.startsWith('PGAPPNAME=')) || '').slice('PGAPPNAME='.length)
  const db = a[a.indexOf('-d') + 1]
  let input = ''
  process.stdin.on('data', (d) => { input += d })
  process.stdin.on('end', () => {
    if (input.includes('sqlarms-roles=')) { console.log('sqlarms-roles=3'); process.exit(0) }
    if (db === 'arm') { log({ op: 'arm-session', app }); setInterval(() => {}, 1000); return } // hang until killed
    process.exit(0) // role creation, DROP/CREATE DATABASE
  })
  return
}
console.error('fake docker: unexpected verb ' + verb)
process.exit(99)
`

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }) })

type LogLine = { op: string; name?: string; app?: string; sql?: string; args?: string[] }

async function runRunner(extraEnv: Record<string, string>, specFields = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlarms-timeout-'))
  dirs.push(dir)
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 })
  const spec = path.join(dir, 'hang-spec.mjs')
  fs.writeFileSync(spec, `export default { fixture: '', payload: 'SELECT pg_sleep(3600);', ${specFields}arms: [{ name: 'hangs-forever', expect: 'pass' }] }\n`)
  const logFile = path.join(dir, 'docker.log')
  fs.writeFileSync(logFile, '')

  const p = spawn(process.execPath, [RUNNER, spec], {
    env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_DOCKER_LOG: logFile, NODE_ENV: 'test', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  p.stdout!.on('data', (d) => { out += d })
  p.stderr!.on('data', (d) => { out += d })
  const t0 = Date.now()
  const killer = setTimeout(() => p.kill('SIGKILL'), 60_000) // a runner that ignores the cap must fail the test, not hang it
  const code = await new Promise<number | null>((r) => p.on('close', (c) => r(c)))
  clearTimeout(killer)
  const log: LogLine[] = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const live = new Set<string>()
  for (const l of log) {
    if (l.op === 'run') live.add(l.name!)
    if (l.op === 'rm') for (const n of l.args!) live.delete(n)
  }
  return { code, out, log, live, elapsedMs: Date.now() - t0 }
}

describe('verify-sql-arms: a psql session that outlives the cap', () => {
  it('fails the arm and names the timeout (not a hang, not a pass)', async () => {
    const r = await runRunner({ SQLARMS_SESSION_TIMEOUT_MS: '2000' })
    expect(r.elapsedMs).toBeLessThan(30_000)
    expect(r.code).toBe(1)
    expect(r.out).toContain('✗ hangs-forever')
    expect(r.out).toContain('TIMEOUT: psql session exceeded 2s and was killed')
    expect(r.out).toContain('0/1 arms matched.')
  })

  it('terminates the server backend of the hung session (killing the client alone leaves it running)', async () => {
    const r = await runRunner({ SQLARMS_SESSION_TIMEOUT_MS: '2000' })
    const arm = r.log.find((l) => l.op === 'arm-session')
    expect(arm?.app).toMatch(/^sqlarms_\d+_sync_\d+$/)
    const kills = r.log.filter((l) => l.op === 'terminate')
    expect(kills).toHaveLength(1)
    expect(kills[0].sql).toContain(`application_name = '${arm!.app}'`)
  })

  it('removes the container it created, and only that one', async () => {
    const r = await runRunner({ SQLARMS_SESSION_TIMEOUT_MS: '2000' })
    const runs = r.log.filter((l) => l.op === 'run')
    expect(runs).toHaveLength(1)
    const name = runs[0].name!
    expect(name).toMatch(/^sqlarms-\d+-[0-9a-f]{6}$/)
    const rms = r.log.filter((l) => l.op === 'rm')
    expect(rms).toEqual([{ op: 'rm', args: ['-f', '-v', name] }]) // exactly our container (and its anonymous volumes, #1394), by name, no pattern
    expect([...r.live]).toEqual([]) // nothing left up
    // cleanup comes after the backend kill, not instead of it
    expect(r.log.findIndex((l) => l.op === 'terminate')).toBeLessThan(r.log.findIndex((l) => l.op === 'rm'))
  })

  it('rejects a bad SQLARMS_SESSION_TIMEOUT_MS before it starts any container', async () => {
    const r = await runRunner({ SQLARMS_SESSION_TIMEOUT_MS: 'soon' })
    expect(r.code).toBe(2)
    expect(r.out).toContain('SQLARMS_SESSION_TIMEOUT_MS must be an integer')
    expect(r.log.filter((l) => l.op === 'run')).toEqual([])
  })
})

describe('verify-sql-arms: a spec-declared sessionTimeoutMs', () => {
  it.each(['59999', '600001', '1.5', '60000.5', '300000.5', "'300000'"])('exits 2 on spec.sessionTimeoutMs = %s before it starts any container', async (v) => {
    const r = await runRunner({}, `sessionTimeoutMs: ${v}, `)
    expect(r.code).toBe(2)
    expect(r.out).toContain('spec.sessionTimeoutMs must be an integer from 60000 to 600000')
    expect(r.log.filter((l) => l.op === 'run')).toEqual([])
  })

  it('is overridden by SQLARMS_SESSION_TIMEOUT_MS: a 300 s spec still times out at the env value (2 s)', async () => {
    const r = await runRunner({ SQLARMS_SESSION_TIMEOUT_MS: '2000' }, 'sessionTimeoutMs: 300000, ')
    expect(r.elapsedMs).toBeLessThan(30_000)
    expect(r.code).toBe(1)
    expect(r.out).toContain('TIMEOUT: psql session exceeded 2s and was killed')
  })

  it('an out-of-range spec value is ignored while the env override is set (env wins before the spec is validated)', async () => {
    const r = await runRunner({ SQLARMS_SESSION_TIMEOUT_MS: '2000' }, 'sessionTimeoutMs: 5, ')
    expect(r.code).toBe(1)
    expect(r.out).toContain('exceeded 2s')
  })
})

describe('sessionTimeoutMs', () => {
  it('uses the spec\'s value when no env override is set', () => {
    expect(sessionTimeoutMs({}, undefined)).toBe(60_000)
    expect(sessionTimeoutMs({}, 300_000)).toBe(300_000)
    expect(sessionTimeoutMs({ SQLARMS_SESSION_TIMEOUT_MS: '' }, 300_000)).toBe(300_000)
    expect(sessionTimeoutMs({}, 60_000)).toBe(60_000)
    expect(sessionTimeoutMs({}, MAX_SPEC_SESSION_TIMEOUT_MS)).toBe(600_000)
  })

  it('the env override wins over the spec', () => {
    expect(sessionTimeoutMs({ SQLARMS_SESSION_TIMEOUT_MS: '2000' }, 300_000)).toBe(2000)
    expect(sessionTimeoutMs({ SQLARMS_SESSION_TIMEOUT_MS: '2000' }, 5)).toBe(2000)
    expect(() => sessionTimeoutMs({ SQLARMS_SESSION_TIMEOUT_MS: 'soon' }, 300_000)).toThrow(/SQLARMS_SESSION_TIMEOUT_MS/)
  })

  it.each([59_999, 600_001, 1.5, 60_000.5, 300_000.5, '300000', NaN, Infinity, 0, -60_000, null] as unknown[])('rejects an out-of-range or non-integer spec value %j', (v) => {
    expect(() => sessionTimeoutMs({}, v as number)).toThrow(/spec\.sessionTimeoutMs/)
    expect(() => sessionTimeoutMs({}, v as number)).toThrow(RangeError)
  })

  it('defaults to 60 seconds when the override is unset or empty', () => {
    expect(DEFAULT_SESSION_TIMEOUT_MS).toBe(60_000)
    expect(sessionTimeoutMs({})).toBe(60_000)
    expect(sessionTimeoutMs({ SQLARMS_SESSION_TIMEOUT_MS: '' })).toBe(60_000)
  })

  it('reads a valid override', () => {
    expect(sessionTimeoutMs({ SQLARMS_SESSION_TIMEOUT_MS: '500' })).toBe(500)
  })

  it.each(['0', '-5', '1.5', '1e3', 'soon', ' ', '3600001'])('throws on %j rather than silently using the default', (v) => {
    expect(() => sessionTimeoutMs({ SQLARMS_SESSION_TIMEOUT_MS: v })).toThrow(/SQLARMS_SESSION_TIMEOUT_MS/)
  })
})

describe('the runner takes its cap from sessionTimeoutMs() and applies it to every session', () => {
  // The runner's whole job runs at module scope and a real 60s hang is too slow to wait for, so the "no override means 60s"
  // wiring is pinned on the source, the way sql-arms-sentinel.test.ts pins the sentinel wiring. A literal here would make
  // the 60s default (pinned above) and the override stop applying to the runner at all.
  const src = fs.readFileSync(new URL('../verify-sql-arms.mjs', import.meta.url), 'utf8')

  it('SESSION_TIMEOUT_MS is assigned only from sessionTimeoutMs(...), never a literal', () => {
    expect(src.match(/SESSION_TIMEOUT_MS\s*=[^=]/g)).toEqual(['SESSION_TIMEOUT_MS = '])
    expect(src).toMatch(/SESSION_TIMEOUT_MS = sessionTimeoutMs\(/)
    expect(src).toMatch(/import \{[^}]*\bsessionTimeoutMs\b[^}]*\} from '\.\/lib\/sql-arms-exec\.mjs'/)
  })

  it('passes the spec\'s sessionTimeoutMs', () => {
    expect(src).toMatch(/SESSION_TIMEOUT_MS = sessionTimeoutMs\(process\.env, spec\.sessionTimeoutMs\)/)
  })

  it('runPsql caps the session at SESSION_TIMEOUT_MS', () => {
    expect(src).toMatch(/\{ input: sql, timeoutMs: SESSION_TIMEOUT_MS \}/)
  })
})
