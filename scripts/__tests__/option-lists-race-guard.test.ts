// Guards of scripts/race/option-lists-rename-race.mjs, the script that DELETES rows in whatever database
// SUPABASE_DB_URL names. Two layers, neither needs a database:
//   1. the pure helpers in scripts/race/lib/race-guard.mjs (marker verdict, fail-fast plan loop, interrupt handler);
//   2. the real script run as a child process against a STUB psql (PSQL_BIN). The stub answers the handful of
//      guard queries from env vars and records every SQL text it is fed, so each test can say what the script
//      did and, just as important, what it never ran (a refused run must not send a DELETE anywhere).
// The stub never opens a socket: nothing here can reach a real database, local or otherwise.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  checkDbUrl,
  checkProjectId,
  evaluateMarker,
  markerSql,
  runPlan,
  describeRun,
  createInterruptHandler,
  INTERRUPT_EXIT_CODE,
} from '../race/lib/race-guard.mjs'

const SCRIPT = path.resolve('scripts/race/option-lists-rename-race.mjs')
const ISOLATED_URL = 'postgresql://postgres:postgres@127.0.0.1:55722/postgres'
const SHARED_URL = 'postgresql://postgres:postgres@127.0.0.1:55322/postgres'

// ── 1. pure helpers ──────────────────────────────────────────────────────────
describe('evaluateMarker', () => {
  it('refuses a database with no marker table, and names the one command that fixes it', () => {
    const r = evaluateMarker({ exists: 'f', projectIds: [] })
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/no isolated-stack marker/)
    expect(r.reason).toMatch(/--mark-isolated=<project_id>/)
    expect(r.reason).toMatch(/supabase db reset/)
  })
  it('refuses a marker table with no row, or more than one', () => {
    expect(evaluateMarker({ exists: 't', projectIds: [] }).ok).toBe(false)
    expect(evaluateMarker({ exists: 't', projectIds: ['a', 'b'] }).ok).toBe(false)
  })
  it('refuses a marker that names the shared project', () => {
    const r = evaluateMarker({ exists: 't', projectIds: ['e2e-ci'] })
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/e2e-ci/)
  })
  it('refuses a marker whose project id is malformed', () => {
    expect(evaluateMarker({ exists: 't', projectIds: ["x'; drop table y; --"] }).ok).toBe(false)
  })
  it('accepts one well-formed marker and returns its project id', () => {
    expect(evaluateMarker({ exists: 't', projectIds: ['managed-combobox'] })).toMatchObject({ ok: true, projectId: 'managed-combobox' })
  })
})

describe('checkProjectId / markerSql', () => {
  it('refuses the shared project id unless overridden, and malformed ids always', () => {
    expect(checkProjectId('e2e-ci', {}).ok).toBe(false)
    expect(checkProjectId('E2E-CI', {}).ok).toBe(false)
    expect(checkProjectId('e2e-ci', { allowShared: true }).ok).toBe(true)
    expect(checkProjectId('', {}).ok).toBe(false)
    expect(checkProjectId("a'b", { allowShared: true }).ok).toBe(false)
    expect(checkProjectId('managed-combobox', {}).ok).toBe(true)
  })
  it('writes a locked-down singleton table in one transaction', () => {
    const s = markerSql('managed-combobox')
    expect(s).toMatch(/^\s*BEGIN;/)
    expect(s).toMatch(/COMMIT;\s*$/)
    expect(s).toMatch(/CREATE TABLE IF NOT EXISTS public\._race_isolated/)
    expect(s).toMatch(/ENABLE ROW LEVEL SECURITY/)
    expect(s).toMatch(/REVOKE ALL ON public\._race_isolated FROM PUBLIC, anon, authenticated/)
    expect(s).toMatch(/'managed-combobox'/)
  })
  it('refuses to build SQL for a malformed id', () => {
    expect(() => markerSql("x'); DROP SCHEMA public; --")).toThrow()
  })
})

describe('checkDbUrl keeps its guards (second layer behind the marker)', () => {
  it('still refuses the shared ports and redirecting parameters', () => {
    expect(checkDbUrl(SHARED_URL).ok).toBe(false)
    expect(checkDbUrl(SHARED_URL, { allowShared: true }).ok).toBe(true)
    expect(checkDbUrl(ISOLATED_URL + '?host=db.example.com').ok).toBe(false)
    expect(checkDbUrl(ISOLATED_URL).ok).toBe(true)
  })
})

describe('runPlan (fail fast)', () => {
  const plan = [{ id: '1' }, { id: '2' }, { id: '3' }]
  it('runs every scenario when every cleanup succeeds', async () => {
    const seen: string[] = []
    const r = await runPlan(plan, async (s: { id: string }) => { seen.push(s.id); return { recorded: true, cleanupOk: true } })
    expect(seen).toEqual(['1', '2', '3'])
    expect(r).toEqual({ ran: 3, total: 3, aborted: null })
    expect(describeRun(r)).toBeNull()
  })
  it('stops after the first failed cleanup: later scenarios never start', async () => {
    const seen: string[] = []
    const r = await runPlan(plan, async (s: { id: string }) => { seen.push(s.id); return { recorded: true, cleanupOk: s.id !== '2' } })
    expect(seen).toEqual(['1', '2'])
    expect(r).toEqual({ ran: 2, total: 3, aborted: 'cleanup' })
    expect(describeRun(r)).toBe('ran 2 of 3 (aborted after cleanup failure)')
  })
  it('does not count a scenario that recorded no result', async () => {
    const r = await runPlan(plan, async (s: { id: string }) => ({ recorded: s.id !== '1', cleanupOk: true }))
    expect(r.ran).toBe(2)
    expect(describeRun(r)).toBe('ran 2 of 3')
  })
  it('stops when interrupted', async () => {
    let n = 0
    const r = await runPlan(plan, async () => { n++; return { recorded: true, cleanupOk: true } }, { interrupted: () => n >= 1 })
    expect(n).toBe(1)
    expect(r.aborted).toBe('interrupted')
  })
})

describe('createInterruptHandler', () => {
  const make = (over: Record<string, unknown> = {}) => {
    const calls: string[] = []
    const exits: number[] = []
    const h = createInterruptHandler({
      kill: () => { calls.push('kill') },
      cleanup: async () => { calls.push('cleanup') },
      exit: (c: number) => { exits.push(c) },
      log: () => {},
      timeoutMs: 100,
      ...over,
    })
    return { h, calls, exits }
  }
  it('kills children, then cleans up, then exits 130 (in that order)', async () => {
    const { h, calls, exits } = make()
    await h.onSignal('SIGINT')
    expect(calls).toEqual(['kill', 'cleanup'])
    expect(exits).toEqual([INTERRUPT_EXIT_CODE])
    expect(INTERRUPT_EXIT_CODE).toBe(130)
    expect(h.interrupted).toBe(true)
  })
  it('skips the cleanup (but still exits 130) when the guards have not passed yet', async () => {
    const { h, calls, exits } = make({ shouldCleanup: () => false })
    await h.onSignal('SIGTERM')
    expect(calls).toEqual(['kill'])
    expect(exits).toEqual([130])
  })
  it('bounds a cleanup that hangs', async () => {
    const { h, exits } = make({ cleanup: () => new Promise(() => {}), timeoutMs: 50 })
    const t0 = Date.now()
    await h.onSignal('SIGINT')
    expect(Date.now() - t0).toBeLessThan(1500)
    expect(exits).toEqual([130])
  })
  it('still exits 130 when the cleanup throws', async () => {
    const { h, exits } = make({ cleanup: async () => { throw new Error('boom') } })
    await h.onSignal('SIGINT')
    expect(exits).toEqual([130])
  })
  it('exits at once on a second signal, without a second cleanup', async () => {
    let release: () => void = () => {}
    const hang = new Promise<void>((r) => { release = r })
    const { h, calls, exits } = make({ cleanup: () => { calls2.push('cleanup'); return hang }, timeoutMs: 5000 })
    const calls2: string[] = []
    const first = h.onSignal('SIGINT')
    await h.onSignal('SIGINT')
    expect(exits).toEqual([130])
    expect(calls2).toEqual(['cleanup'])
    expect(calls).toEqual(['kill'])
    release()
    await first
  })
})

// ── 2. the real script against a stub psql ───────────────────────────────────
const STUB_MJS = String.raw`
import fs from 'node:fs'
const log = process.env.FAKE_LOG
const app = process.env.PGAPPNAME || ''
const rec = (o) => fs.appendFileSync(log, JSON.stringify(o) + '\n')
const hang = () => setInterval(() => {}, 1000)
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => {
  buf += d
  if (app === 'race_obs') for (const m of d.matchAll(/\\echo (@@\d+@@)/g)) process.stdout.write(m[1] + '\n')
})
process.stdin.on('end', () => {
  if (app === 'race_obs') return
  rec({ app, pid: process.pid, sql: buf })
  const cleanups = fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('DELETE FROM public.employees') && l.includes('"race_admin"')).length
  if (buf.includes('DELETE FROM public.employees') && process.env.FAKE_HANG_CLEANUP_FROM && cleanups >= Number(process.env.FAKE_HANG_CLEANUP_FROM)) return hang()
  if (process.env.FAKE_HANG_APP && app === process.env.FAKE_HANG_APP) return hang()
  const out = (s) => process.stdout.write(s + '\n')
  // The stub keeps just enough state to read a marker back: --mark-isolated writes it, the queries then see it.
  const stateFile = log + '.marker'
  const marker = () => process.env.FAKE_MARKER !== undefined ? process.env.FAKE_MARKER : (fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : undefined)
  if (buf.includes('CREATE TABLE IF NOT EXISTS public._race_isolated')) { fs.writeFileSync(stateFile, buf.match(/VALUES \(true, '([^']*)'\)/)[1]); return }
  if (/^\s*SELECT 1;/.test(buf)) out('1')
  else if (buf.includes('inet_server_addr')) out(process.env.FAKE_WHERE || 'ok')
  else if (buf.includes("to_regclass('public._race_isolated')")) out(marker() === undefined ? 'f' : 't')
  else if (buf.includes('SELECT project_id FROM public._race_isolated')) { for (const p of (marker() || '').split(',').filter(Boolean)) out(p) }
})
`

let dir = ''
let stubBin = ''
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'race-guard-'))
  fs.writeFileSync(path.join(dir, 'stub.mjs'), STUB_MJS)
  stubBin = path.join(dir, 'psql')
  fs.writeFileSync(stubBin, `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, 'stub.mjs')}" "$@"\n`, { mode: 0o755 })
})
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }) })

type Run = { code: number | null; stdout: string; stderr: string; log: { app: string; pid: number; sql: string }[] }
let seq = 0
function start(args: string[], env: Record<string, string | undefined> = {}) {
  const logFile = path.join(dir, `log-${++seq}.jsonl`)
  fs.writeFileSync(logFile, '')
  const childEnv: Record<string, string | undefined> = { ...process.env, PSQL_BIN: stubBin, FAKE_LOG: logFile, SUPABASE_DB_URL: ISOLATED_URL, ...env }
  for (const k of ['PGHOST', 'PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE']) delete childEnv[k]
  for (const k of Object.keys(childEnv)) if (childEnv[k] === undefined) delete childEnv[k]
  const child = spawn(process.execPath, [SCRIPT, ...args], { env: childEnv as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d) => { stdout += d })
  child.stderr.on('data', (d) => { stderr += d })
  const readLog = () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) as Run['log']
  const done = new Promise<Run>((res) => child.on('close', (code) => res({ code, stdout, stderr, log: readLog() })))
  return { child, done, readLog }
}
const run = (args: string[], env: Record<string, string | undefined> = {}) => start(args, env).done
const ranCleanup = (r: { log: Run['log'] }) => r.log.filter((e) => e.sql.includes('DELETE FROM public.employees')).length
const waitUntil = async (cond: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms
  while (Date.now() < end) { if (cond()) return true; await new Promise((r) => setTimeout(r, 25)) }
  return cond()
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const T = 40_000

describe('option-lists-rename-race.mjs marker gate', () => {
  it('--self-test passes and covers the marker verdicts', async () => {
    const r = await run(['--self-test'], { SUPABASE_DB_URL: undefined })
    expect(r.code).toBe(0)
    expect(r.stdout).toMatch(/self-test ok/)
    expect(r.stdout).toMatch(/marker/)
  }, T)

  // FAKE_WHERE=ok is the verdict the script's own SQL returns for a Docker bridge address (192.168.x): a server
  // address in the private range passes the second layer, and the missing marker alone must still refuse the run.
  it('refuses a database without the marker (exit 2) even on a private-range server address, names the fix, and sends no DELETE', async () => {
    const r = await run(['--only=1'], { FAKE_WHERE: 'ok' })
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/no isolated-stack marker/)
    expect(r.stderr).toMatch(/--mark-isolated=<project_id>/)
    expect(ranCleanup(r)).toBe(0)
    expect(r.log.some((e) => /INSERT INTO|DELETE FROM|UPDATE public/.test(e.sql))).toBe(false)
  }, T)

  it('still refuses a public server address even with a marker', async () => {
    const r = await run(['--only=1'], { FAKE_MARKER: 'managed-combobox', FAKE_WHERE: '203.0.113.9' })
    expect(r.code).toBe(2)
    expect(r.stderr).toMatch(/203\.0\.113\.9/)
    expect(ranCleanup(r)).toBe(0)
  }, T)

  it('refuses a marker that names the shared project', async () => {
    const r = await run(['--only=1'], { FAKE_MARKER: 'e2e-ci' })
    expect(r.code).toBe(2)
    expect(ranCleanup(r)).toBe(0)
  }, T)

  it('refuses a shared port even when the marker is present (second layer)', async () => {
    const r = await run(['--only=1'], { SUPABASE_DB_URL: SHARED_URL, FAKE_MARKER: 'managed-combobox' })
    expect(r.code).toBe(2)
    expect(r.log).toHaveLength(0)
  }, T)

  it('runs when the marker is present: the gate passes and the cleanup runs', async () => {
    const r = await run(['--only=1'], { FAKE_MARKER: 'managed-combobox' })
    expect(r.stdout).toMatch(/isolated-stack marker ok: managed-combobox/)
    expect(ranCleanup(r)).toBeGreaterThan(0)
  }, T)

  it('--i-know-this-is-shared overrides both the shared port and the missing marker', async () => {
    const r = await run(['--only=1', '--i-know-this-is-shared'], { SUPABASE_DB_URL: SHARED_URL })
    expect(r.stdout + r.stderr).toMatch(/SHARED/)
    expect(ranCleanup(r)).toBeGreaterThan(0)
  }, T)
})

// CLEANUP_ARMED wiring. A behavioural test is not possible: every guard before the arming line runs through a
// synchronous spawnSync, so a signal cannot be handled until the guards are done (the handler's own "not armed" arm is
// covered in createInterruptHandler above). So pin the SOURCE ORDER instead: the interrupt handler reads the flag,
// and the one place it is set to true comes after every guard that can refuse the run, and before the first scenario.
describe('option-lists-rename-race.mjs CLEANUP_ARMED wiring (source order)', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8')
  const at = (needle: string) => {
    const i = src.indexOf(needle)
    expect(i, `script no longer contains: ${needle}`).toBeGreaterThan(-1)
    return i
  }
  it('the interrupt cleanup is gated on the flag, which starts false and is set true exactly once', () => {
    at('let CLEANUP_ARMED = false;')
    at('shouldCleanup: () => CLEANUP_ARMED')
    expect(src.match(/CLEANUP_ARMED = true/g)).toHaveLength(1)
  })
  it('is armed only after the server-address guard, the --mark-isolated exit and the marker refusal, and before the observer starts', () => {
    const armed = at('CLEANUP_ARMED = true')
    expect(at('REFUSING to run: the connected server')).toBeLessThan(armed)
    expect(at('--mark-isolated: the marker was written')).toBeLessThan(armed)
    expect(at('REFUSING to run: ${m.reason}')).toBeLessThan(armed)
    expect(at('cannot reach the database at')).toBeLessThan(armed)
    expect(armed).toBeLessThan(at('obs = new Observer();'))
  })
})

describe('option-lists-rename-race.mjs --mark-isolated', () => {
  it('writes the marker and exits 0 without running any scenario', async () => {
    const r = await run(['--mark-isolated=managed-combobox'])
    expect(r.code).toBe(0)
    expect(r.log.filter((e) => e.sql.includes('CREATE TABLE IF NOT EXISTS public._race_isolated'))).toHaveLength(1)
    expect(ranCleanup(r)).toBe(0)
  }, T)
  it('refuses the shared project id', async () => {
    const r = await run(['--mark-isolated=e2e-ci'])
    expect(r.code).toBe(2)
    expect(r.log.some((e) => e.sql.includes('CREATE TABLE'))).toBe(false)
  }, T)
  it('refuses a malformed project id and a missing one', async () => {
    expect((await run(["--mark-isolated=x';drop"])).code).toBe(2)
    expect((await run(['--mark-isolated'])).code).toBe(2)
  }, T)
  it('refuses a shared port: the marker is never written to the shared stack', async () => {
    const r = await run(['--mark-isolated=managed-combobox'], { SUPABASE_DB_URL: SHARED_URL })
    expect(r.code).toBe(2)
    expect(r.log).toHaveLength(0)
  }, T)
  it('refuses to be combined with scenario flags', async () => {
    const r = await run(['--mark-isolated=managed-combobox', '--timing'])
    expect(r.code).toBe(2)
    expect(r.log).toHaveLength(0)
  }, T)
})

describe('option-lists-rename-race.mjs fail fast', () => {
  it('stops after a failed per-scenario cleanup: ran 1 of 2, non-zero exit, scenario 2 never starts', async () => {
    const r = await run(['--only=1,2', '--fail-cleanup-after=1'], { FAKE_MARKER: 'managed-combobox' })
    expect(r.code).toBe(1)
    expect(r.stdout).toMatch(/ran 1 of 2 \(aborted after cleanup failure\)/)
    expect(r.log.some((e) => e.sql.includes('Race Type'))).toBe(false)
  }, T)
  it('control: without the failure flag both scenarios run', async () => {
    const r = await run(['--only=1,2'], { FAKE_MARKER: 'managed-combobox' })
    expect(r.stdout).not.toMatch(/aborted/)
    expect(r.log.some((e) => e.sql.includes('Race Type'))).toBe(true)
  }, T)
  it('--fail-cleanup-after needs a known scenario id that is in the plan', async () => {
    expect((await run(['--only=1', '--fail-cleanup-after=99'], { FAKE_MARKER: 'managed-combobox' })).code).toBe(2)
    expect((await run(['--only=1', '--fail-cleanup-after=2'], { FAKE_MARKER: 'managed-combobox' })).code).toBe(2)
  }, T)
})

describe('option-lists-rename-race.mjs SIGINT / SIGTERM cleanup', () => {
  // race_B hangs in the stub, so the scenario is genuinely mid-flight when the signal arrives.
  const midFlight = (env: Record<string, string | undefined> = {}) =>
    start(['--only=1'], { FAKE_MARKER: 'managed-combobox', FAKE_HANG_APP: 'race_B', ...env })

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    it(`${sig}: kills the sessions, runs the fixture cleanup, exits 130`, async () => {
      const p = midFlight()
      expect(await waitUntil(() => p.readLog().some((e) => e.app === 'race_B'))).toBe(true)
      const before = ranCleanup({ log: p.readLog() })
      expect(before).toBe(1) // the pre-run cleanup only
      p.child.kill(sig)
      const r = await p.done
      expect(r.code).toBe(INTERRUPT_EXIT_CODE)
      expect(ranCleanup(r)).toBe(before + 1)
      const bPid = r.log.find((e) => e.app === 'race_B')!.pid
      expect(alive(bPid)).toBe(false)
    }, T)
  }

  it('a second SIGINT exits immediately, even while the cleanup hangs, and leaves no orphan', async () => {
    const p = midFlight({ FAKE_HANG_CLEANUP_FROM: '2', RACE_INTERRUPT_CLEANUP_MS: '20000' })
    expect(await waitUntil(() => p.readLog().some((e) => e.app === 'race_B'))).toBe(true)
    p.child.kill('SIGINT')
    expect(await waitUntil(() => ranCleanup({ log: p.readLog() }) === 2)).toBe(true) // the interrupt cleanup started (and hangs)
    const t0 = Date.now()
    p.child.kill('SIGINT')
    const r = await p.done
    expect(r.code).toBe(130)
    expect(Date.now() - t0).toBeLessThan(5000)
    const hung = r.log.filter((e) => e.sql.includes('DELETE FROM public.employees')).pop()!
    expect(await waitUntil(() => !alive(hung.pid), 3000)).toBe(true)
  }, T)

  it('a cleanup that hangs is cut off after the time bound', async () => {
    const p = midFlight({ FAKE_HANG_CLEANUP_FROM: '2', RACE_INTERRUPT_CLEANUP_MS: '600' })
    expect(await waitUntil(() => p.readLog().some((e) => e.app === 'race_B'))).toBe(true)
    const t0 = Date.now()
    p.child.kill('SIGINT')
    const r = await p.done
    expect(r.code).toBe(130)
    expect(Date.now() - t0).toBeLessThan(8000)
    const hung = r.log.filter((e) => e.sql.includes('DELETE FROM public.employees')).pop()!
    expect(await waitUntil(() => !alive(hung.pid), 3000)).toBe(true)
  }, T)
})
