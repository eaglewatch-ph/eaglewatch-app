// verify-sql-arms used to shell out with execFileSync. A synchronous call
// blocks the event loop, so a SIGTERM that lands mid-psql (a slow arm, a
// pg_sleep, the 60s readiness wait) cannot run its handler until the call
// returns — and because the rest of the run was synchronous too, the handler
// never ran at all: the script finished, removed its container from `finally`
// and exited 0, reporting an interrupted run as a clean one. These tests pin
// the async replacement: a signal kills the in-flight call, the cleanup runs,
// and the process exits 130.
import { describe, it, expect, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createExec, installInterruptHandlers, INTERRUPT_EXIT_CODE } from '../lib/sql-arms-exec.mjs'

const NODE = process.execPath
const SLEEP_30S = ['-e', 'setTimeout(() => {}, 30000)']
const LIB_URL = pathToFileURL(path.resolve('scripts/lib/sql-arms-exec.mjs')).href

const settled = (p: Promise<unknown>, ms: number) =>
  Promise.race([p.then(() => true, () => true), new Promise((r) => setTimeout(() => r(false), ms))])

const waitFor = async (cond: () => boolean, ms: number) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return cond()
}

// A child that installs a SIGTERM handler is only safe to signal once the handler
// exists. `node -e` start-up takes ~50ms alone and >300ms on a loaded machine, and
// signalling earlier kills it with the default action (no cleanup, no delay) — so
// the child drops a file once it is ready and the test waits for THAT, not a
// fixed sleep. 15s is a ceiling for a starved machine, never reached when quiet.
const waitForFile = (file: string) => waitFor(() => fs.existsSync(file), 15_000)

const isAlive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch { return false }
}

const children: number[] = []
afterEach(() => {
  for (const pid of children.splice(0)) {
    try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
  }
})

describe('createExec().run', () => {
  it('feeds stdin and returns stdout, stderr and the exit code', async () => {
    const exec = createExec()
    const r = await exec.run(NODE, ['-e', 'process.stdin.pipe(process.stdout); console.error("err-side")'], { input: 'piped-in' })
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('piped-in')
    expect(r.stderr).toContain('err-side')
  })

  it('resolves (does not throw) on a non-zero exit, so psql output is still readable', async () => {
    const exec = createExec()
    const r = await exec.run(NODE, ['-e', 'console.log("ERROR:  boom"); process.exit(3)'])
    expect(r.code).toBe(3)
    expect(r.stdout).toContain('ERROR:  boom')
  })

  it('reports a command that cannot be spawned as a failure, not a hang', async () => {
    const exec = createExec()
    const r = await exec.run('definitely-not-a-binary-sqlarms', [])
    expect(r.code).not.toBe(0)
    expect(r.stderr).toMatch(/spawn failed/)
  })

  it('passes env and cwd to the child when given, and inherits both when not', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlarms-exec-cwd-')))
    try {
      const exec = createExec()
      const probe = ['-e', 'console.log(JSON.stringify({ cwd: process.cwd(), v: process.env.SQLARMS_EXEC_PROBE ?? null }))']
      const given = await exec.run(NODE, probe, { cwd: dir, env: { ...process.env, SQLARMS_EXEC_PROBE: 'given' } })
      expect(JSON.parse(given.stdout)).toEqual({ cwd: dir, v: 'given' })
      const inherited = await exec.run(NODE, probe)
      expect(JSON.parse(inherited.stdout)).toEqual({ cwd: fs.realpathSync(process.cwd()), v: null })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('kills a call that outlives timeoutMs and says so', async () => {
    const exec = createExec()
    const t0 = Date.now()
    const r = await exec.run(NODE, SLEEP_30S, { timeoutMs: 200 })
    expect(Date.now() - t0).toBeLessThan(5000)
    expect(r.timedOut).toBe(true)
    expect(r.code).not.toBe(0)
  })
})

describe('createExec().interrupt', () => {
  it('kills every in-flight child at once', async () => {
    const exec = createExec()
    const pending = [exec.run(NODE, SLEEP_30S), exec.run(NODE, SLEEP_30S)]
    expect(await waitFor(() => exec.inFlightPids().length === 2, 2000)).toBe(true)
    const pids = exec.inFlightPids()
    children.push(...pids)
    expect(exec.interrupt()).toBe(2)
    expect(await waitFor(() => pids.every((p) => !isAlive(p)), 2000)).toBe(true)
    // An interrupted call never settles: the caller must not carry on to its
    // next arm and print a ✗ for a run that was cancelled, not failed.
    expect(await settled(Promise.race(pending), 300)).toBe(false)
  })

  it('sends killSignal instead of SIGKILL when given one, so a child can clean up after itself', async () => {
    // --all runs each spec as a child; SIGKILL there would skip the spec's own
    // container cleanup, which is exactly the leak this file exists to stop.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlarms-exec-'))
    const marker = path.join(dir, 'got-term')
    const ready = path.join(dir, 'ready')
    const exec = createExec({ killSignal: 'SIGTERM' })
    exec.run(NODE, ['-e', `
      process.on('SIGTERM', () => { require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'); process.exit(130) })
      require('node:fs').writeFileSync(${JSON.stringify(ready)}, 'x'); setTimeout(() => {}, 30000)`])
    expect(await waitFor(() => exec.inFlightPids().length === 1, 10_000)).toBe(true)
    children.push(...exec.inFlightPids())
    expect(await waitForFile(ready)).toBe(true) // the child has installed its handler
    exec.interrupt()
    await exec.settled()
    expect(fs.existsSync(marker)).toBe(true)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('settled() resolves once every interrupted child has closed, and at once when none are running', async () => {
    const idle = createExec()
    expect(await settled(idle.settled(), 300)).toBe(true)

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlarms-exec-'))
    const ready = path.join(dir, 'ready')
    const exec = createExec({ killSignal: 'SIGTERM' })
    exec.run(NODE, ['-e', `process.on('SIGTERM', () => setTimeout(() => process.exit(0), 1000)); require('node:fs').writeFileSync(${JSON.stringify(ready)}, 'x'); setTimeout(() => {}, 30000)`])
    expect(await waitFor(() => exec.inFlightPids().length === 1, 10_000)).toBe(true)
    children.push(...exec.inFlightPids())
    expect(await waitForFile(ready)).toBe(true) // handler installed — see waitForFile
    exec.interrupt()
    // The child takes 1s to finish its own cleanup: settled() must wait for it.
    expect(await settled(exec.settled(), 100)).toBe(false)
    expect(await settled(exec.settled(), 15_000)).toBe(true)
    expect(exec.inFlightPids()).toEqual([])
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('refuses to start anything once interrupted', async () => {
    let spawned = 0
    const exec = createExec({
      spawn: ((...a: Parameters<typeof spawn>) => { spawned++; return spawn(...a) }) as typeof spawn,
    })
    exec.interrupt()
    const p = exec.run(NODE, ['-e', ''])
    expect(await settled(p, 300)).toBe(false)
    expect(spawned).toBe(0)
  })
})

describe('installInterruptHandlers (a real signal, end to end)', () => {
  // A throwaway script built on the real module: it parks on a 30s child, the
  // way the runner parks on a slow psql, and its cleanup writes a marker file.
  function writeFixture(dir: string) {
    const file = path.join(dir, 'fixture.mjs')
    fs.writeFileSync(file, `
      import fs from 'node:fs'
      import { createExec, installInterruptHandlers } from ${JSON.stringify(LIB_URL)}
      const exec = createExec()
      installInterruptHandlers({
        exec,
        cleanup: async () => {
          await new Promise((r) => setTimeout(r, 50))   // async cleanup is awaited
          fs.writeFileSync(${JSON.stringify(path.join(dir, 'cleaned'))}, 'yes')
        },
      })
      const p = exec.run(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'])
      const wait = setInterval(() => {
        const pids = exec.inFlightPids()
        if (pids.length) { clearInterval(wait); console.log('ready ' + pids[0]) }
      }, 10)
      await p
      console.log('carried on after the call')   // must never print
    `)
    return file
  }

  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    it(`${sig} mid-call kills the call, runs cleanup and exits ${INTERRUPT_EXIT_CODE}`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlarms-exec-'))
      const p = spawn(NODE, [writeFixture(dir)], { stdio: ['ignore', 'pipe', 'pipe'] })
      children.push(p.pid!)
      let out = ''
      p.stdout.on('data', (d) => { out += d })
      p.stderr.on('data', (d) => { out += d })
      const exited = new Promise<number | null>((r) => p.on('exit', (code) => r(code)))

      expect(await waitFor(() => /ready \d+/.test(out), 5000)).toBe(true)
      const grandchild = Number(out.match(/ready (\d+)/)![1])
      children.push(grandchild)

      const t0 = Date.now()
      p.kill(sig)
      const code = await exited
      expect(Date.now() - t0).toBeLessThan(2000)
      expect(code).toBe(INTERRUPT_EXIT_CODE)
      expect(fs.existsSync(path.join(dir, 'cleaned'))).toBe(true)
      expect(out).not.toContain('carried on')
      expect(await waitFor(() => !isAlive(grandchild), 2000)).toBe(true)
      fs.rmSync(dir, { recursive: true, force: true })
    })
  }

  it('a second signal during a slow cleanup does not run the cleanup twice', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlarms-exec-'))
    const file = path.join(dir, 'fixture.mjs')
    fs.writeFileSync(file, `
      import fs from 'node:fs'
      import { createExec, installInterruptHandlers } from ${JSON.stringify(LIB_URL)}
      const exec = createExec()
      installInterruptHandlers({
        exec,
        cleanup: async () => {
          fs.appendFileSync(${JSON.stringify(path.join(dir, 'count'))}, 'x')
          await new Promise((r) => setTimeout(r, 400))
        },
      })
      exec.run(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'])
      console.log('ready')
      setInterval(() => {}, 1000)
    `)
    const p = spawn(NODE, [file], { stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(p.pid!)
    let out = ''
    p.stdout.on('data', (d) => { out += d })
    const exited = new Promise<number | null>((r) => p.on('exit', (code) => r(code)))
    expect(await waitFor(() => out.includes('ready'), 5000)).toBe(true)
    p.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 100))
    p.kill('SIGTERM')
    expect(await exited).toBe(INTERRUPT_EXIT_CODE)
    expect(fs.readFileSync(path.join(dir, 'count'), 'utf8')).toBe('x')
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('createExec().run onSpawn / onClose (the parallel scheduler releases a slot lease on CLOSE)', () => {
  it('onSpawn gets the child synchronously, onClose the same child once it has closed, before run() resolves', async () => {
    const exec = createExec()
    const seen: string[] = []
    let spawned: unknown
    const p = exec.run(NODE, ['-e', 'console.log("x")'], { onSpawn: (c) => { spawned = c; seen.push('spawn') }, onClose: (c) => { seen.push(c === spawned ? 'close' : 'other child') } })
    expect(seen).toEqual(['spawn']) // synchronous inside run()
    const r = await p
    expect(r.code).toBe(0)
    expect(seen).toEqual(['spawn', 'close'])
  })

  it('after an interrupt run() never settles, but onClose still fires when the child has actually closed', async () => {
    const exec = createExec({ killSignal: 'SIGTERM' })
    let closed = false
    let resolved = false
    exec.run(NODE, SLEEP_30S, { onClose: () => { closed = true } }).then(() => { resolved = true })
    expect(exec.interrupt()).toBe(1)
    expect(await waitFor(() => closed, 10_000)).toBe(true)
    await new Promise((r) => setTimeout(r, 50))
    expect(resolved).toBe(false)
  })

  it('a command that cannot be spawned still reports a close, and a throwing onClose does not lose the result', async () => {
    const exec = createExec()
    let closes = 0
    const r = await exec.run('definitely-not-a-binary-sqlarms', [], { onClose: () => { closes++; throw new Error('callback bug') } })
    expect(r.code).not.toBe(0)
    expect(closes).toBe(1)
  })
})
