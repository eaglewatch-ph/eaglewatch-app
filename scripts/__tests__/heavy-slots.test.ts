// The machine-wide queue for heavy local checks (tsc, eslint, next build, full
// vitest). Admission is a perl flock script (scripts/lib/heavy-admit.pl): these
// tests drive the REAL perl and real processes against tmp state dirs, because
// the whole point is what the kernel does with the lock when a process dies,
// is suspended, or is replaced by exec. Budget used throughout: 6000 MB / 10
// cores, so a tsc (4500) fits next to an eslint (1500) but not next to another tsc, and a tsc7 (6000, the native TS 7 compiler)
// fills it alone.
import { describe, it, expect, afterEach } from 'vitest'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  admitArgv,
  bypassedByEnv,
  budgetFor,
  costFor,
  findPerl,
  forcesSingleWorker,
  goMaxProcsFor,
  heapNodeOptions,
  inferKind,
  localMaxWorkers,
  maxWaitMs,
  resolveWorkers,
  shouldQueueVitest,
} from '../lib/heavy-slots.mjs'
import { admitVitest } from '../lib/vitest-heavy-slot.mjs'

const NODE = process.execPath
const WRAPPER = path.resolve('scripts/run-heavy.mjs')
const VITEST_SLOT = path.resolve('scripts/lib/vitest-heavy-slot.mjs')
const BUDGET = { EW_HEAVY_MEM_MB: '6000', EW_HEAVY_CORES: '10' }

const dirs: string[] = []
const children: ChildProcess[] = []
const pids: number[] = []
const mkTmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-queue-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const c of children.splice(0)) if (c.pid) pids.push(c.pid)
  for (const p of pids.splice(0)) {
    for (const sig of ['SIGCONT', 'SIGKILL'] as const) {
      try { process.kill(p, sig) } catch { /* gone */ }
    }
  }
  for (const d of dirs.splice(0)) {
    // A failed assertion can leave a workload nobody registered: its marker file holds its pid.
    for (const name of fs.existsSync(d) ? fs.readdirSync(d) : []) {
      const text = fs.statSync(path.join(d, name)).isFile() ? fs.readFileSync(path.join(d, name), 'utf8') : ''
      if (/^\d+$/.test(text)) { try { process.kill(Number(text), 'SIGKILL') } catch { /* gone */ } }
    }
    // SIGKILL is delivered asynchronously: a dying child can still create a file while the tree is removed (ENOTEMPTY), so retry.
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

/** The ambient env minus anything that would bypass the queue, plus overrides. */
const cleanEnv = (extra: Record<string, string> = {}) => ({
  ...process.env,
  CI: '', VERCEL: '', EW_HEAVY_HELD: '', EW_HEAVY_QUEUE: '', EW_HEAVY_SLOTS: '', EW_HEAVY_MAX_WAIT_MS: '',
  ...extra,
})

// These tests start real perl + node processes. On a shared Mac at load ~50 a spawn alone can take >15 s (seen
// 2026-10-09: four timeouts at the 15 s default, all green on rerun), so process tests get a minute.
const SPAWN_TEST_TIMEOUT_MS = 60_000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
// A wait gives up only just before the test's own timeout, so the test timeout is the single arbiter: a 30 s window here failed
// startHolder (one lone node start) at machine load ~150 although the test had 60 s, and no queue behaviour was wrong.
const waitFor = async (cond: () => boolean, ms = SPAWN_TEST_TIMEOUT_MS - 5_000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await sleep(25)
  }
  return cond()
}

type Run = {
  child: ChildProcess
  exited: Promise<{ code: number | null; signal: string | null }>
  err: () => string
  out: () => string
}
const spawnRun = (file: string, args: string[], env: Record<string, string>): Run => {
  const child = spawn(NODE, [file, ...args], { env: cleanEnv(env), stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(child)
  let stderr = ''
  let stdout = ''
  child.stderr!.on('data', (d) => { stderr += d })
  child.stdout!.on('data', (d) => { stdout += d })
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.on('exit', (code, signal) => resolve({ code, signal })))
  return { child, exited, err: () => stderr, out: () => stdout }
}

/** `run-heavy <kind>` around a workload that writes its pid to `marker`, then idles. */
const runWorkload = (dir: string, kind: string, marker: string, env: Record<string, string> = {}) =>
  spawnRun(WRAPPER, [
    '--kind', kind, NODE, '-e',
    `require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000)`,
  ], { EW_HEAVY_QUEUE_DIR: dir, ...BUDGET, ...env })

const markerPid = (marker: string) => Number(fs.readFileSync(marker, 'utf8'))
const jobFiles = (dir: string) => {
  const j = path.join(dir, 'jobs')
  return fs.existsSync(j) ? fs.readdirSync(j).filter((f) => f.endsWith('.json')) : []
}
/** A tsc that is running (marker written), with its workload pid. */
const startHolder = async (dir: string, kind: string, tag: string) => {
  const marker = path.join(dir, `${tag}.marker`)
  fs.mkdirSync(dir, { recursive: true })
  const run = runWorkload(dir, kind, marker)
  expect(await waitFor(() => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') !== '')).toBe(true)
  const pid = markerPid(marker)
  pids.push(pid)
  return { run, pid }
}

describe('admission', { timeout: SPAWN_TEST_TIMEOUT_MS }, () => {
  it('a job that fits starts immediately, with no waiting line', async () => {
    const dir = mkTmp()
    const marker = path.join(dir, 'm')
    const r = runWorkload(dir, 'tsc', marker)
    expect(await waitFor(() => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') !== '')).toBe(true)
    pids.push(markerPid(marker))
    // "Immediately" = never took the waiting path. The waiting line is printed on the first attempt that finds
    // no room, so its absence is load-independent; a wall-clock bound here only measured how long perl + node
    // took to start on a busy Mac (the waitFor above is the hard upper bound).
    expect(r.err()).not.toMatch(/waiting/)
    expect(jobFiles(dir)).toHaveLength(1)
    const rec = JSON.parse(fs.readFileSync(path.join(dir, 'jobs', jobFiles(dir)[0]), 'utf8'))
    expect(rec).toMatchObject({ kind: 'tsc', memMb: 4500, cores: 1 })
    expect(rec.cwd).toBe(process.cwd())
    expect(rec.startedAtIso).toMatch(/^\d{4}-\d\d-\d\dT/)
  })

  it('a job that fits NEXT TO a live one backfills at once (tsc 4500 + eslint 1500 = 6000)', async () => {
    const dir = mkTmp()
    await startHolder(dir, 'tsc', 'a')
    const marker = path.join(dir, 'b')
    const r = runWorkload(dir, 'eslint', marker)
    expect(await waitFor(() => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') !== '')).toBe(true)
    pids.push(markerPid(marker))
    expect(r.err()).not.toMatch(/waiting/)
    expect(jobFiles(dir)).toHaveLength(2)
  })

  // Catches: TS 7 reserved like the 4500 MB TS 5.9 compiler, which would admit it next to an eslint AND a second one and put a
  // 5.2 GB peak on a Mac the queue believes has room.
  it('a tsc7 (6000 MB) fills the whole 6000 MB budget: a lone one starts, an eslint or a second tsc7 waits', async () => {
    const dir = mkTmp()
    await startHolder(dir, 'tsc7', 'a')
    const e = runWorkload(dir, 'eslint', path.join(dir, 'e'))
    const t = runWorkload(dir, 'tsc7', path.join(dir, 't'))
    expect(await waitFor(() => /waiting for room/.test(e.err()) && /waiting for room/.test(t.err()))).toBe(true)
    await sleep(500)
    expect(fs.existsSync(path.join(dir, 'e'))).toBe(false)
    expect(fs.existsSync(path.join(dir, 't'))).toBe(false)
    expect(jobFiles(dir)).toHaveLength(1)
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'jobs', jobFiles(dir)[0]), 'utf8'))).toMatchObject({ kind: 'tsc7', memMb: 6000, cores: 2 })
  })

  // Catches (R1-B1): the TS 7 node launcher process.execve()s the native compiler, and that exec drops the inherited flock, so a
  // 6000 MB reservation vanished while the compiler still ran and the next queue admission reclaimed it. This drives the REAL
  // `run-heavy --typecheck` path (real perl admitter, real native compiler, a tiny project in --watch mode so it keeps running).
  it('the real --typecheck TS 7 launch keeps its reservation for as long as the native compiler runs', async () => {
    const dir = mkTmp()
    const proj = mkTmp()
    fs.writeFileSync(path.join(proj, 'a.ts'), 'export const a: number = 1\n')
    fs.writeFileSync(path.join(proj, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, files: ['a.ts'] }))
    const r = spawnRun(WRAPPER, ['--typecheck', '--compiler', 'ts7', '-p', path.join(proj, 'tsconfig.json'), '--watch'], { EW_HEAVY_QUEUE_DIR: dir, ...BUDGET })
    expect(await waitFor(() => jobFiles(dir).length === 1)).toBe(true)
    const compilerPid = Number(jobFiles(dir)[0].split('-')[0]) // the job file is named after the admitted process
    pids.push(compilerPid)
    const command = () => { try { return execFileSync('ps', ['-o', 'command=', '-p', String(compilerPid)], { encoding: 'utf8' }) } catch { return '' } }
    // the holder is the native executable (a node launcher would exec into it a moment later and lose the lock)
    expect(await waitFor(() => /@typescript\/typescript-[^/]+\/lib\/tsc /.test(command()))).toBe(true)
    await sleep(700)
    const second = runWorkload(dir, 'tsc7', path.join(dir, 'second'))
    await waitFor(() => /waiting for room/.test(second.err()) || fs.existsSync(path.join(dir, 'second')))
    await sleep(700)
    expect(fs.existsSync(path.join(dir, 'second')), 'the second tsc7 was admitted: the reservation was lost').toBe(false)
    expect(second.err()).toMatch(/waiting for room/)
    expect(jobFiles(dir)).toHaveLength(1)
    expect(r.err()).not.toMatch(/Error|ERR_/)
  })

  it('an over-budget job waits (naming what it waits on) until the holder is SIGKILLed, then starts', async () => {
    const dir = mkTmp()
    const a = await startHolder(dir, 'tsc', 'a')
    const markerB = path.join(dir, 'b')
    const b = runWorkload(dir, 'tsc', markerB)
    expect(await waitFor(() => /waiting for room/.test(b.err()))).toBe(true)
    expect(b.err()).toMatch(/running: tsc in [^\s(]+ \(/) // kind, worktree basename, how long
    await sleep(700)
    expect(fs.existsSync(markerB)).toBe(false)

    process.kill(a.pid, 'SIGKILL') // the kernel drops the flock; nothing else to clean up
    // B starts once its next poll sees the freed room (250 ms in practice). No wall-clock bound beyond this
    // waitFor: the marker is written by a freshly started node, so the elapsed time is dominated by process
    // startup under load (6.4 s seen with 40 CPU hogs running), not by the queue.
    expect(await waitFor(() => fs.existsSync(markerB) && fs.readFileSync(markerB, 'utf8') !== '')).toBe(true)
    pids.push(markerPid(markerB))
    // The dead job's file was swept; only the new holder remains.
    expect(jobFiles(dir)).toHaveLength(1)
  })

  it('a lone job starts even when its own cost exceeds the whole budget', async () => {
    const dir = mkTmp()
    const marker = path.join(dir, 'm')
    const r = runWorkload(dir, 'tsc', marker, { EW_HEAVY_MEM_MB: '1000', EW_HEAVY_CORES: '1' })
    expect(await waitFor(() => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') !== '')).toBe(true)
    pids.push(markerPid(marker))
    expect(r.err()).not.toMatch(/waiting/)
  })

  it('two admitters racing for the last room: exactly one is admitted', async () => {
    for (let round = 0; round < 3; round++) {
      const dir = mkTmp()
      await startHolder(dir, 'eslint', 'a') // 1500 of 6000 used: room for ONE tsc
      const m1 = path.join(dir, 'b1')
      const m2 = path.join(dir, 'b2')
      const b1 = runWorkload(dir, 'tsc', m1)
      const b2 = runWorkload(dir, 'tsc', m2)
      const started = () => [m1, m2].filter((m) => fs.existsSync(m) && fs.readFileSync(m, 'utf8') !== '')
      expect(await waitFor(() => started().length >= 1)).toBe(true)
      expect(await waitFor(() => /waiting for room/.test(b1.err()) || /waiting for room/.test(b2.err()))).toBe(true)
      await sleep(800) // several polls: a second admission would have happened by now
      expect(started()).toHaveLength(1)
      expect(jobFiles(dir)).toHaveLength(2) // eslint + the one winner
      for (const m of started()) pids.push(markerPid(m))
    }
  }, 60_000)

  it('killing the run-heavy WRAPPER does not free the reservation while the workload lives', async () => {
    const dir = mkTmp()
    const a = await startHolder(dir, 'tsc', 'a')
    process.kill(a.run.child.pid!, 'SIGKILL') // the node wrapper, not the workload
    await a.run.exited
    const markerB = path.join(dir, 'b')
    const b = runWorkload(dir, 'tsc', markerB)
    expect(await waitFor(() => /waiting for room/.test(b.err()))).toBe(true)
    await sleep(1000)
    expect(fs.existsSync(markerB)).toBe(false)
    expect(() => process.kill(a.pid, 0)).not.toThrow() // the workload really is still alive

    process.kill(a.pid, 'SIGKILL')
    expect(await waitFor(() => fs.existsSync(markerB) && fs.readFileSync(markerB, 'utf8') !== '')).toBe(true)
    pids.push(markerPid(markerB))
  }, 60_000)

  it('a SIGSTOPped (suspended) holder stays counted', async () => {
    const dir = mkTmp()
    const a = await startHolder(dir, 'tsc', 'a')
    process.kill(a.pid, 'SIGSTOP')
    const markerB = path.join(dir, 'b')
    const b = runWorkload(dir, 'tsc', markerB)
    expect(await waitFor(() => /waiting for room/.test(b.err()))).toBe(true)
    await sleep(1200)
    expect(fs.existsSync(markerB)).toBe(false)
    expect(b.err()).toMatch(/running: tsc/)

    process.kill(a.pid, 'SIGCONT')
    process.kill(a.pid, 'SIGKILL')
    expect(await waitFor(() => fs.existsSync(markerB) && fs.readFileSync(markerB, 'utf8') !== '')).toBe(true)
    pids.push(markerPid(markerB))
  }, 60_000)

  it('a stale job file (its holder is dead) is ignored and removed', async () => {
    const dir = mkTmp()
    fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true })
    const stale = path.join(dir, 'jobs', '1-deadbeef0000.json')
    // A reservation that would block everything if it counted: 999 GB, nobody holds its lock.
    fs.writeFileSync(stale, JSON.stringify({ kind: 'tsc', memMb: 999_000, cores: 99, label: 'x', cwd: '/x/gone', startedAtIso: '2020-01-01T00:00:00Z' }))
    const marker = path.join(dir, 'm')
    const r = runWorkload(dir, 'tsc', marker)
    expect(await waitFor(() => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') !== '')).toBe(true)
    pids.push(markerPid(marker))
    expect(r.err()).not.toMatch(/waiting/)
    expect(fs.existsSync(stale)).toBe(false)
  })

  it('a bounded wait that runs out exits 75 with the busy message and starts nothing', async () => {
    const dir = mkTmp()
    await startHolder(dir, 'tsc', 'a')
    const markerB = path.join(dir, 'b')
    const b = runWorkload(dir, 'tsc', markerB, { EW_HEAVY_MAX_WAIT_MS: '1200' })
    const { code } = await b.exited
    expect(code).toBe(75)
    expect(b.err()).toMatch(/heavy-check queue busy \(waited [^)]*running: tsc in /)
    expect(b.err()).toMatch(/not a failed check/)
    expect(fs.existsSync(markerB)).toBe(false)
    expect(jobFiles(dir)).toHaveLength(1) // only the holder; the loser registered nothing
  }, 60_000)

  /** pids of waiting/holding admission scripts for this state dir (pgrep must work, or the "gone" checks below are vacuous). */
  const admitters = (dir: string, mode: string) => new Promise<string>((resolve) => {
    const p = spawn('pgrep', ['-f', `heavy-admit.pl ${mode} ${dir}`], { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    p.stdout.on('data', (d) => { out += d })
    p.on('exit', () => resolve(out.trim()))
  })

  it('a waiter whose wrapper is SIGKILLed gives up instead of starting later', async () => {
    const dir = mkTmp()
    const a = await startHolder(dir, 'tsc', 'a')
    const markerB = path.join(dir, 'b')
    const b = runWorkload(dir, 'tsc', markerB)
    expect(await waitFor(() => /waiting for room/.test(b.err()))).toBe(true)
    expect(await admitters(dir, 'exec')).not.toBe('') // the waiting perl really is there
    process.kill(b.child.pid!, 'SIGKILL') // the run-heavy wrapper, while its check is still queued
    await b.exited
    let gone = false
    for (let i = 0; i < 40 && !gone; i++) { gone = (await admitters(dir, 'exec')) === ''; if (!gone) await sleep(100) }
    expect(gone).toBe(true)
    process.kill(a.pid, 'SIGKILL') // room appears: nobody must start
    await sleep(1500)
    expect(fs.existsSync(markerB)).toBe(false)
    expect(jobFiles(dir)).toHaveLength(1) // only the killed holder's stale record: the abandoned waiter registered nothing
  }, 60_000)

  it('the wait deadline ignores wall-clock jumps (monotonic): +1h does not expire it early, -1h does not stretch it', async () => {
    const dir = mkTmp()
    await startHolder(dir, 'tsc', 'a')
    // The perl script's test hook jumps its WALL clock by this much half a second after start.
    const fwd = runWorkload(dir, 'tsc', path.join(dir, 'f'), { EW_HEAVY_MAX_WAIT_MS: '3500', EW_HEAVY_TEST_WALL_JUMP_S: '3600' })
    let done = false
    void fwd.exited.then(() => { done = true })
    expect(await waitFor(() => /waiting for room/.test(fwd.err()))).toBe(true)
    await sleep(2000)
    expect(done, 'a +1h wall jump expired the wait early').toBe(false)
    expect((await fwd.exited).code).toBe(75)

    const back = runWorkload(dir, 'tsc', path.join(dir, 'g'), { EW_HEAVY_MAX_WAIT_MS: '1500', EW_HEAVY_TEST_WALL_JUMP_S: '-3600' })
    const t0 = Date.now()
    expect((await back.exited).code).toBe(75)
    expect(Date.now() - t0, 'a -1h wall jump stretched the wait').toBeLessThan(10_000)
  }, 60_000)

  it('an unusable state dir runs the command unqueued, with a warning', async () => {
    const tmp = mkTmp()
    const blocker = path.join(tmp, 'file')
    fs.writeFileSync(blocker, 'x')
    const r = spawnRun(WRAPPER, ['--kind', 'tsc', NODE, '-e', 'console.log("ran")'], { EW_HEAVY_QUEUE_DIR: path.join(blocker, 'sub') })
    expect((await r.exited).code).toBe(0)
    expect(r.out()).toBe('ran\n')
    expect(r.err()).toMatch(/queue unavailable/)
  })
})

describe('run-heavy wrapper', { timeout: SPAWN_TEST_TIMEOUT_MS }, () => {
  it('passes the exit code, extra args, NODE_OPTIONS and a held marker through', async () => {
    const dir = mkTmp()
    const r = spawnRun(WRAPPER, [
      '--kind', 'tsc', NODE, '-e',
      'console.log(JSON.stringify({ a: process.argv.slice(1), no: process.env.NODE_OPTIONS, held: process.env.EW_HEAVY_HELD })); process.exit(7)',
      'one', '--two', 'x y',
    ], { EW_HEAVY_QUEUE_DIR: dir, NODE_OPTIONS: '--max-old-space-size=1234' })
    expect((await r.exited).code).toBe(7)
    expect(JSON.parse(r.out())).toEqual({ a: ['one', '--two', 'x y'], no: '--max-old-space-size=1234', held: '1' })
  })

  it('tsc gets a 6 GB heap in NODE_OPTIONS unless the caller set one; other kinds are untouched', async () => {
    const show = 'console.log(JSON.stringify(process.env.NODE_OPTIONS ?? null))'
    const seen = async (kind: string, nodeOptions: string, extra: Record<string, string> = {}) => {
      const r = spawnRun(WRAPPER, ['--kind', kind, NODE, '-e', show], { EW_HEAVY_QUEUE_DIR: mkTmp(), NODE_OPTIONS: nodeOptions, ...extra })
      expect((await r.exited).code).toBe(0)
      return JSON.parse(r.out())
    }
    expect(await seen('tsc', '')).toBe('--max-old-space-size=6144')
    expect(await seen('tsc', '--trace-warnings')).toBe('--trace-warnings --max-old-space-size=6144')
    expect(await seen('tsc', '--max-old-space-size=2048')).toBe('--max-old-space-size=2048')
    expect(await seen('eslint', '--trace-warnings')).toBe('--trace-warnings')
    expect(await seen('tsc', '', { CI: '1' })).toBe('--max-old-space-size=6144') // the bypass is only a queue skip
    // the TS 7 compiler is a Go program: no V8 heap flag, whatever NODE_OPTIONS held
    expect(await seen('tsc7', '')).toBe('')
    expect(await seen('tsc7', '--trace-warnings')).toBe('--trace-warnings')
  })

  // Catches: a 2-core reservation for a compiler that then takes every core of the Mac (3.6 cores with two checkers measured),
  // and a caller's explicit GOMAXPROCS being overridden.
  it('tsc7 gets GOMAXPROCS = its reserved cores unless the caller set one; other kinds never get one', async () => {
    const show = 'console.log(JSON.stringify(process.env.GOMAXPROCS ?? null))'
    const seen = async (kind: string, gomax: string) => {
      const r = spawnRun(WRAPPER, ['--kind', kind, NODE, '-e', show], { EW_HEAVY_QUEUE_DIR: mkTmp(), GOMAXPROCS: gomax })
      expect((await r.exited).code).toBe(0)
      return JSON.parse(r.out())
    }
    expect(await seen('tsc7', '')).toBe('2')
    expect(await seen('tsc7', '4')).toBe('4')
    expect(await seen('tsc', '')).toBe('')
  })

  it('a signalled command exits 128 + n; the reservation is gone afterwards', async () => {
    const dir = mkTmp()
    const r = spawnRun(WRAPPER, ['--kind', 'tsc', NODE, '-e', 'process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 5000)'], { EW_HEAVY_QUEUE_DIR: dir })
    expect((await r.exited).code).toBe(143)
    const next = runWorkload(dir, 'tsc', path.join(dir, 'm'))
    expect(await waitFor(() => fs.existsSync(path.join(dir, 'm')) && fs.readFileSync(path.join(dir, 'm'), 'utf8') !== '')).toBe(true)
    pids.push(markerPid(path.join(dir, 'm')))
    expect(next.err()).not.toMatch(/waiting/)
  })

  it('forwards SIGTERM to the running command', async () => {
    const dir = mkTmp()
    const a = await startHolder(dir, 'tsc', 'a')
    process.kill(a.run.child.pid!, 'SIGTERM')
    expect((await a.run.exited).code).toBe(143)
    expect(() => process.kill(a.pid, 0)).toThrow()
  })

  it.each([
    ['CI', { CI: '1' }],
    ['VERCEL', { VERCEL: '1' }],
    ['EW_HEAVY_QUEUE=0', { EW_HEAVY_QUEUE: '0' }],
    ['EW_HEAVY_SLOTS=0', { EW_HEAVY_SLOTS: '0' }],
    ['EW_HEAVY_HELD (started under an admitted check)', { EW_HEAVY_HELD: '1' }],
  ])('%s bypasses the queue: no state dir, the command still runs', async (_name, extra) => {
    const dir = path.join(mkTmp(), 'never-created')
    const r = spawnRun(WRAPPER, ['--kind', 'tsc', NODE, '-e', 'process.exit(5)'], { EW_HEAVY_QUEUE_DIR: dir, ...extra })
    expect((await r.exited).code).toBe(5)
    expect(fs.existsSync(dir)).toBe(false)
  })

  it('infers the kind from the command and refuses one it cannot place', async () => {
    expect(inferKind('tsc')).toBe('tsc')
    expect(inferKind('/x/node_modules/.bin/eslint')).toBe('eslint')
    expect(inferKind('next', ['build'])).toBe('build')
    expect(inferKind('npx', ['-y', 'tsc'])).toBe('tsc')
    expect(inferKind('node')).toBeNull()
    const r = spawnRun(WRAPPER, [NODE, '-e', '0'], {})
    expect((await r.exited).code).toBe(2)
    expect(r.err()).toMatch(/pass --kind/)
  })
})

describe('vitest globalSetup (hold mode)', { timeout: SPAWN_TEST_TIMEOUT_MS }, () => {
  const vitestEnv = (dir: string, extra: Record<string, string> = {}) => cleanEnv({ EW_HEAVY_QUEUE_DIR: dir, ...BUDGET, ...extra })

  it('admits, blocks others while held, and gives the room back on teardown', async () => {
    const dir = mkTmp()
    const env = vitestEnv(dir, { EW_HEAVY_MEM_MB: '5000' }) // vitest(2 workers) = 4050 MB; a tsc (4500) cannot join it
    const stop = await admitVitest({ env, argv: [], workers: 2 })
    expect(stop).toBeTypeOf('function')
    expect(env.EW_HEAVY_HELD).toBe('1') // its workers must not queue behind it
    const rec = JSON.parse(fs.readFileSync(path.join(dir, 'jobs', jobFiles(dir)[0]), 'utf8'))
    expect(rec).toMatchObject({ kind: 'vitest', memMb: 4050, cores: 3 })

    const markerB = path.join(dir, 'b')
    const b = runWorkload(dir, 'tsc', markerB, { EW_HEAVY_MEM_MB: '5000' })
    expect(await waitFor(() => /waiting for room/.test(b.err()))).toBe(true)
    expect(b.err()).toMatch(/running: vitest in /)
    await sleep(600)
    expect(fs.existsSync(markerB)).toBe(false)

    stop!()
    expect(await waitFor(() => fs.existsSync(markerB) && fs.readFileSync(markerB, 'utf8') !== '')).toBe(true)
    pids.push(markerPid(markerB))
  }, 60_000)

  /** Run admitVitest in a throwaway node process, then end it the given way. */
  const holderProcess = (dir: string, ending: string, extra: Record<string, string> = {}) =>
    spawnRun('--input-type=module', [
      '-e',
      `import { admitVitest } from ${JSON.stringify(VITEST_SLOT)}
       const stop = await admitVitest({ argv: [], workers: 2 })
       console.log(stop ? 'ADMITTED' : 'NOT-ADMITTED')
       ${ending}`,
    ], vitestEnv(dir, { EW_HEAVY_MEM_MB: '5000', ...extra }))

  it.each([
    ['process.exit() (exit listener)', 'process.exit(0)'],
    ['SIGKILL of vitest itself (the holder notices its parent died)', 'process.kill(process.pid, "SIGKILL")'],
  ])('frees the room when vitest ends by %s', async (_name, ending) => {
    const dir = mkTmp()
    const holder = holderProcess(dir, `${ending}; setInterval(() => {}, 1000)`)
    await holder.exited
    expect(holder.out()).toContain('ADMITTED')
    const markerB = path.join(dir, 'b')
    const b = runWorkload(dir, 'tsc', markerB, { EW_HEAVY_MEM_MB: '5000' })
    expect(await waitFor(() => fs.existsSync(markerB) && fs.readFileSync(markerB, 'utf8') !== '', 20_000)).toBe(true)
    pids.push(markerPid(markerB))
    expect(b.err()).not.toMatch(/Error/)
  }, 60_000)

  it('a bounded wait that runs out exits vitest with 75 and the busy message', async () => {
    const dir = mkTmp()
    await startHolder(dir, 'tsc', 'a')
    const holder = holderProcess(dir, 'stop()', { EW_HEAVY_MAX_WAIT_MS: '1200', EW_HEAVY_MEM_MB: '4600' })
    const { code } = await holder.exited
    expect(code).toBe(75)
    expect(holder.err()).toMatch(/heavy-check queue busy/)
    expect(holder.out()).not.toContain('ADMITTED')
  }, 60_000)

  it('Ctrl-C style death while still WAITING leaves nothing behind', async () => {
    const dir = mkTmp()
    await startHolder(dir, 'tsc', 'a')
    const holder = holderProcess(dir, 'stop()', { EW_HEAVY_MEM_MB: '4600' })
    expect(await waitFor(() => /waiting for room/.test(holder.err()))).toBe(true)
    holder.child.kill('SIGKILL')
    await holder.exited
    await sleep(1500) // the orphaned holder notices its parent is gone and exits
    expect(jobFiles(dir)).toHaveLength(1) // only the tsc; the waiter never registered
    const probe = spawn('pgrep', ['-f', `heavy-admit.pl hold ${dir}`], { stdio: ['ignore', 'pipe', 'ignore'] })
    let found = ''
    probe.stdout.on('data', (d) => { found += d })
    await new Promise((r) => probe.on('exit', r))
    expect(found.trim()).toBe('')
  }, 60_000)

  it('aborts the vitest run when the reservation HOLDER dies after admission', async () => {
    const dir = mkTmp()
    const holder = holderProcess(dir, `
      const { execFileSync } = await import('node:child_process')
      const pid = Number(execFileSync('pgrep', ['-f', 'heavy-admit.pl hold ' + process.env.EW_HEAVY_QUEUE_DIR]).toString().trim().split('\\n')[0])
      process.kill(pid, 'SIGKILL')
      setTimeout(() => console.log('SURVIVED'), 8000)`)
    const { code } = await holder.exited
    expect(holder.out()).toContain('ADMITTED')
    expect(holder.out()).not.toContain('SURVIVED')
    expect(code).toBe(1)
    expect(holder.err()).toMatch(/reservation holder died - aborting this vitest run/)
  }, 60_000)

  it('does NOT abort when the holder is stopped by our own teardown', async () => {
    const dir = mkTmp()
    const holder = holderProcess(dir, "stop(); setTimeout(() => console.log('FINE'), 1500)")
    const { code } = await holder.exited
    expect(code).toBe(0)
    expect(holder.out()).toContain('FINE')
    expect(holder.err()).not.toMatch(/holder died/)
  }, 60_000)

  it('an unusable queue dir runs vitest unqueued without aborting', async () => {
    const tmp = mkTmp()
    const blocker = path.join(tmp, 'file')
    fs.writeFileSync(blocker, 'x')
    const holder = holderProcess(blocker + '/sub', "console.log('AFTER'); setTimeout(() => {}, 1200)")
    const { code } = await holder.exited
    expect(code).toBe(0)
    expect(holder.out()).toContain('NOT-ADMITTED')
    expect(holder.out()).toContain('AFTER')
    expect(holder.err()).toMatch(/queue unavailable/)
  }, 60_000)

  it('exempts: vitest related, a focused run, watch mode, CI and queue-off - none touches the state dir', async () => {
    const dir = path.join(mkTmp(), 'never-created')
    const env = vitestEnv(dir)
    const thisFile = path.resolve('scripts/__tests__/heavy-slots.test.ts')
    expect(await admitVitest({ env, argv: ['related', '--run', '--passWithNoTests', 'lib/a.ts'], workers: 2 })).toBeNull()
    expect(await admitVitest({ env, argv: ['run', thisFile], workers: 2 })).toBeNull()
    expect(await admitVitest({ env, argv: [], workers: 2, watch: true })).toBeNull()
    expect(await admitVitest({ env: { ...env, CI: '1' }, argv: [], workers: 2 })).toBeNull()
    expect(await admitVitest({ env: { ...env, EW_HEAVY_QUEUE: '0' }, argv: [], workers: 2 })).toBeNull()
    expect(fs.existsSync(dir)).toBe(false)
  })
})

describe('pure helpers', () => {
  it('heapNodeOptions: tsc appends a 6144 MB heap, keeps other flags, lets an explicit value win; other kinds unchanged', () => {
    expect(heapNodeOptions('tsc', undefined)).toBe('--max-old-space-size=6144')
    expect(heapNodeOptions('tsc', '')).toBe('--max-old-space-size=6144')
    expect(heapNodeOptions('tsc', '  ')).toBe('--max-old-space-size=6144')
    expect(heapNodeOptions('tsc', '--trace-warnings --no-deprecation')).toBe('--trace-warnings --no-deprecation --max-old-space-size=6144')
    expect(heapNodeOptions('tsc', '--max-old-space-size=2048')).toBe('--max-old-space-size=2048')
    expect(heapNodeOptions('tsc', '--max-old-space-size 2048')).toBe('--max-old-space-size 2048')
    expect(heapNodeOptions('tsc', '--trace-warnings --max-old-space-size=8192')).toBe('--trace-warnings --max-old-space-size=8192')
    expect(heapNodeOptions('eslint', undefined)).toBeUndefined()
    expect(heapNodeOptions('eslint', '--trace-warnings')).toBe('--trace-warnings')
    expect(heapNodeOptions('build', '')).toBe('')
    // tsc7 = the Go compiler: no V8 flag, NODE_OPTIONS (here: the CI step's 6144 line for the 5.9 fallback) comes back untouched
    expect(heapNodeOptions('tsc7', undefined)).toBeUndefined()
    expect(heapNodeOptions('tsc7', '--trace-warnings')).toBe('--trace-warnings')
    expect(heapNodeOptions('tsc7', '--max-old-space-size=6144')).toBe('--max-old-space-size=6144')
  })

  it('goMaxProcsFor: only tsc7, = its cores, an explicit value wins', () => {
    expect(goMaxProcsFor('tsc7', undefined)).toBe('2')
    expect(goMaxProcsFor('tsc7', ' ')).toBe('2')
    expect(goMaxProcsFor('tsc7', '8')).toBe('8')
    expect(goMaxProcsFor('tsc', undefined)).toBeUndefined()
    expect(goMaxProcsFor('eslint', '3')).toBeUndefined()
  })

  it('costs: tsc 4500/1, tsc7 6000/2, eslint 1500/1, build 4000/4, vitest 1550+1250w / w+1', () => {
    expect(costFor('tsc')).toEqual({ memMb: 4500, cores: 1 })
    expect(costFor('tsc7')).toEqual({ memMb: 6000, cores: 2 })
    expect(costFor('eslint')).toEqual({ memMb: 1500, cores: 1 })
    expect(costFor('build')).toEqual({ memMb: 4000, cores: 4 })
    expect(costFor('vitest', 7)).toEqual({ memMb: 10300, cores: 8 })
  })

  it('budget defaults to 12000 MB / 10 cores and takes overrides; max wait defaults to forever', () => {
    expect(budgetFor({})).toEqual({ memMb: 12000, cores: 10 })
    expect(budgetFor({ EW_HEAVY_MEM_MB: '8000', EW_HEAVY_CORES: '6' })).toEqual({ memMb: 8000, cores: 6 })
    expect(budgetFor({ EW_HEAVY_MEM_MB: 'x', EW_HEAVY_CORES: '0' })).toEqual({ memMb: 12000, cores: 10 })
    expect(maxWaitMs({})).toBe(0)
    expect(maxWaitMs({ EW_HEAVY_MAX_WAIT_MS: '90000' })).toBe(90000)
    expect(maxWaitMs({ EW_HEAVY_MAX_WAIT_MS: 'soon' })).toBe(0)
  })

  it('bypassedByEnv: CI / VERCEL / queue off / held; junk and falsy values do not bypass', () => {
    for (const on of [{ CI: '1' }, { CI: 'true' }, { VERCEL: '1' }, { EW_HEAVY_SLOTS: '0' }, { EW_HEAVY_QUEUE: '0' }, { EW_HEAVY_QUEUE: 'false' }, { EW_HEAVY_HELD: '1' }]) {
      expect(bypassedByEnv(on), JSON.stringify(on)).toBe(true)
    }
    for (const off of [{}, { CI: '' }, { CI: '0' }, { CI: 'false' }, { EW_HEAVY_SLOTS: '2' }, { EW_HEAVY_QUEUE: '1' }, { EW_HEAVY_HELD: '' }]) {
      expect(bypassedByEnv(off), JSON.stringify(off)).toBe(false)
    }
  })

  it('perl is found, and admitArgv puts the command after "--"', () => {
    expect(findPerl({ PATH: '' })).toBe('/usr/bin/perl')
    const a = admitArgv({
      mode: 'exec', dir: '/d', kind: 'tsc', label: 'tsc --noEmit', cost: { memMb: 4500, cores: 1 },
      budget: { memMb: 12000, cores: 10 }, maxWaitMs: 0, parentPid: 4242, rest: ['tsc', '--noEmit'],
    })
    expect(a.slice(1)).toEqual(['exec', '/d', 'tsc', '4500', '1', 'tsc --noEmit', '12000', '10', '0', '4242', '--', 'tsc', '--noEmit'])
  })

  it('shouldQueueVitest: full suite and patterns queue; focused file runs and `related` do not', () => {
    const f = path.resolve('scripts/__tests__/heavy-slots.test.ts')
    const dir = path.resolve('scripts/__tests__')
    expect(shouldQueueVitest([])).toBe(true)
    expect(shouldQueueVitest(['run'])).toBe(true)
    expect(shouldQueueVitest(['run', '--retry=2', '--reporter', 'default'])).toBe(true)
    expect(shouldQueueVitest(['run', '.test.ts'])).toBe(true) // a substring filter is the whole suite
    expect(shouldQueueVitest(['run', dir])).toBe(true)
    expect(shouldQueueVitest([f])).toBe(false)
    expect(shouldQueueVitest(['run', f, '--reporter', 'dot'])).toBe(false)
    expect(shouldQueueVitest(['run', path.resolve('scripts/__tests__/nope.test.ts')])).toBe(true)
    expect(shouldQueueVitest(Array(6).fill(f))).toBe(true)
    expect(shouldQueueVitest(['related', '--run', 'a.ts'])).toBe(false)
    expect(shouldQueueVitest(['related'])).toBe(false)
    expect(shouldQueueVitest(['list'])).toBe(false)
  })

  it('forcesSingleWorker: every way the effective vitest worker count is 1 (vmForks would batch dom files into one window)', () => {
    const one = (args: string[], env: Record<string, string> = {}, cores = 14) => forcesSingleWorker(args, env, cores)
    expect(one(['run', '--maxWorkers=1'])).toBe(true)
    expect(one(['run', '--maxWorkers', '1'])).toBe(true)
    expect(one(['run', '--no-file-parallelism'])).toBe(true)
    expect(one(['run', '--fileParallelism=false'])).toBe(true)
    expect(one(['run', '--maxWorkers=50%'], {}, 2)).toBe(true) // Vitest: round(0.5 * 2 cpus) = 1
    expect(one(['run', '--maxWorkers=50%'], {}, 3)).toBe(false) // round(1.5) = 2, not floor
    expect(one(['run', '--maxWorkers=21.5%'], {}, 7)).toBe(true) // Vitest parseInt()s the percent: round(0.21 * 7) = 1, not round(1.505) = 2
    expect(one(['run'], { VITEST_MAX_WORKERS: '1' })).toBe(true)
    expect(one(['run', '--maxWorkers=4'], { VITEST_MAX_WORKERS: '1' })).toBe(true) // the env beats the command line
    expect(one(['run', '--maxWorkers=1'], { VITEST_MAX_WORKERS: '4' })).toBe(false)
    expect(one(['run'], { EW_VITEST_WORKERS: '1' })).toBe(true)
    expect(one(['run'], { CI: '1' }, 2)).toBe(true) // no cap set: Vitest's cpus - 1 on a 2-core runner
    expect(one(['run', '--maxWorkers=100%'], { CI: '1' }, 2)).toBe(false) // what checks.yml passes
    expect(one(['run', '--maxWorkers=2'])).toBe(false)
    expect(one(['run', '--maxWorkers', '12'])).toBe(false)
    expect(one([])).toBe(false)
  })

  it('local worker cap stays about half the cores; resolveWorkers reads vitest numbers and percents', () => {
    expect(localMaxWorkers({}, 14)).toBe(7)
    expect(localMaxWorkers({}, 2)).toBe(2)
    expect(localMaxWorkers({ EW_VITEST_WORKERS: '3' }, 14)).toBe(3)
    expect(localMaxWorkers({ CI: '1' }, 14)).toBeUndefined()
    expect(resolveWorkers(5, 14, {})).toBe(5)
    expect(resolveWorkers('50%', 14, {})).toBe(7)
    expect(resolveWorkers('21.5%', 7, {})).toBe(1)
    expect(resolveWorkers('58.5%', 25, {})).toBe(14) // Vitest divides first: 58 / 100 * 25 = 14.499999999999998 -> 14, not 14.5 -> 15
    expect(resolveWorkers(undefined, 14, {})).toBe(7)
    expect(resolveWorkers(undefined, 14, { CI: '1' })).toBe(13)
  })
})
