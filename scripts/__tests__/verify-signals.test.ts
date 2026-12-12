// Signal forwarding for scripts/verify.mjs (scripts/lib/verify-signals.mjs). verify runs each step
// detached in its own process group, so without forwarding a SIGTERM to verify orphans the step and
// everything under it. The integration cases drive a REAL driver process (fixtures/verify-signals/
// driver.mjs: installs the forwarding, runs a step with runShellAsync like verify does) and check
// what actually survives the signal.
import { describe, it, expect, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { childGroupLeaders, installSignalForwarding } from '../lib/verify-signals.mjs'

const NODE = process.execPath
const DRIVER = path.resolve('scripts/__tests__/fixtures/verify-signals/driver.mjs')

describe('childGroupLeaders', () => {
  const ps = [
    '  100     1   100', // someone else's leader
    '  200   100   200', // child of 100, leads its own group
    '  201   200   200', // grandchild, same group as its parent
    '  300   100   100', // child of 100 in 100's own group: not a leader
    '  400   100   400', // second leader under 100
    '',
    'garbage line',
    '  500   100',
    '  600   1000   600',
  ].join('\n')

  it('keeps direct children that lead their own group', () => {
    expect(childGroupLeaders(ps, 100)).toEqual([200, 400])
  })
  it('drops other parents, non-leaders, blank and odd lines', () => {
    expect(childGroupLeaders(ps, 200)).toEqual([]) // 201 is in 200's group
    expect(childGroupLeaders(ps, 1000)).toEqual([600])
    expect(childGroupLeaders('', 100)).toEqual([])
  })
})

describe('installSignalForwarding (fake deps)', () => {
  // groups: pid -> whether it ignores everything but SIGKILL. A group dies on SIGKILL, or on any other real signal it does not ignore.
  const setup = (groups: Record<number, { ignores: boolean }>, opts: { leaders?: () => number[]; graceMs?: number; platform?: string } = {}) => {
    const target = new EventEmitter()
    const calls: Array<[number, string | number]> = []
    const exits: number[] = []
    const live = new Set(Object.keys(groups).map(Number))
    const uninstall = installSignalForwarding({
      graceMs: opts.graceMs ?? 150,
      listChildGroups: opts.leaders ?? (() => Object.keys(groups).map(Number)),
      kill: (pid, sig) => {
        calls.push([pid, sig])
        const g = -pid
        if (!live.has(g)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
        if (sig === 'SIGKILL' || (sig !== 0 && !groups[g].ignores)) live.delete(g)
      },
      exit: (code) => { exits.push(code) },
      target,
      platform: opts.platform,
    })
    return { target, calls, exits, live, uninstall }
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  it('forwards the signal to each leader group and exits 128+n once they are gone', async () => {
    const { target, calls, exits } = setup({ 11: { ignores: false }, 12: { ignores: false } })
    target.emit('SIGTERM')
    expect(calls.slice(0, 2)).toEqual([[-11, 'SIGTERM'], [-12, 'SIGTERM']])
    await sleep(50)
    expect(exits).toEqual([143])
  })

  it('exits at once when there are no child groups', () => {
    const { target, exits } = setup({})
    target.emit('SIGINT')
    expect(exits).toEqual([130])
  })

  it('SIGKILLs a group that outlives graceMs', async () => {
    const { target, calls, exits, live } = setup({ 21: { ignores: true } }, { graceMs: 120 })
    target.emit('SIGTERM')
    await sleep(60)
    expect(exits).toEqual([]) // still inside the grace
    await sleep(300)
    expect(calls).toContainEqual([-21, 'SIGKILL'])
    expect(live.has(21)).toBe(false)
    expect(exits).toEqual([143])
  })

  it('a second signal SIGKILLs immediately', () => {
    const { target, calls, exits } = setup({ 31: { ignores: true } }, { graceMs: 60_000 })
    target.emit('SIGTERM')
    expect(exits).toEqual([])
    target.emit('SIGINT')
    expect(calls).toContainEqual([-31, 'SIGKILL'])
    expect(exits).toEqual([130])
  })

  it('also signals a group that appears while waiting', async () => {
    let leaders = [41]
    const { target, calls, exits } = setup({ 41: { ignores: true }, 42: { ignores: false } }, { leaders: () => leaders, graceMs: 60_000 })
    target.emit('SIGHUP')
    leaders = [41, 42] // the next step started while verify was winding down
    await sleep(250)
    expect(calls).toContainEqual([-42, 'SIGHUP'])
    target.emit('SIGHUP') // second signal ends the wait
    expect(exits).toEqual([129])
  })

  it('does nothing on win32, and uninstall removes the handlers', () => {
    expect(setup({}, { platform: 'win32' }).target.listenerCount('SIGTERM')).toBe(0)
    const p = setup({})
    expect(p.target.listenerCount('SIGTERM')).toBe(1)
    p.uninstall()
    expect(p.target.listenerCount('SIGTERM')).toBe(0)
  })
})

const pids: number[] = []
const dirs: string[] = []
const children: ChildProcess[] = []
afterEach(() => {
  for (const c of children.splice(0)) if (c.pid) pids.push(c.pid)
  for (const pid of pids.splice(0)) {
    try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ }
    try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
  }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch { return false }
}
const until = async (what: string, cond: () => boolean, ms = 8000) => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

/** Starts the driver with a step that launches a background grandchild (a `sleep`) and records its pid. */
async function startDriver(stepBody: string, graceMs: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-signals-'))
  dirs.push(dir)
  const pidFile = path.join(dir, 'grandchild.pid')
  const stepFile = path.join(dir, 'step.pid')
  const step = `${stepBody}echo $$ > '${stepFile}'; sleep 300 & echo $! > '${pidFile}'; while :; do sleep 1; done`
  const driver = spawn(NODE, [DRIVER, step, String(graceMs)], { stdio: 'ignore' })
  children.push(driver)
  const exited = new Promise<number | null>((res) => driver.on('exit', (code) => res(code)))
  await until('grandchild pid file', () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '')
  const grandchild = Number(fs.readFileSync(pidFile, 'utf8').trim())
  pids.push(grandchild, Number(fs.readFileSync(stepFile, 'utf8').trim())) // the step's sh leads its own group: afterEach kills both
  expect(alive(grandchild)).toBe(true)
  return { driver, exited, grandchild }
}

describe.skipIf(process.platform === 'win32')('verify signal forwarding (real processes)', () => {
  it('SIGTERM to the driver takes the detached step and its grandchild down; driver exits 143', async () => {
    const { driver, exited, grandchild } = await startDriver('', 5000)
    driver.kill('SIGTERM')
    expect(await exited).toBe(143)
    await until('grandchild to die', () => !alive(grandchild), 4000)
  }, 20_000)

  it('a step that ignores SIGTERM is SIGKILLed after graceMs; driver still exits 143', async () => {
    const { driver, exited, grandchild } = await startDriver(`trap '' TERM; `, 600)
    const t0 = Date.now()
    driver.kill('SIGTERM')
    expect(await exited).toBe(143)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(500) // waited out the grace
    await until('grandchild to die', () => !alive(grandchild), 4000)
  }, 20_000)

  it('a second signal skips the grace period', async () => {
    const { driver, exited, grandchild } = await startDriver(`trap '' TERM INT; `, 60_000)
    driver.kill('SIGTERM')
    await new Promise((r) => setTimeout(r, 400))
    expect(alive(grandchild)).toBe(true) // still waiting out the grace
    driver.kill('SIGINT')
    expect(await exited).toBe(130)
    await until('grandchild to die', () => !alive(grandchild), 4000)
  }, 20_000)
})
