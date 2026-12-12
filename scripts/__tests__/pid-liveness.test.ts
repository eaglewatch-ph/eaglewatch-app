// A killed process whose parent has not reaped it yet is a zombie: `kill(pid, 0)` still succeeds, so isPidAlive (scripts/
// pipeline/lib/locks.mjs) calls it alive. isProcessRunning must not (flaky test #1560: verify-sql-arms-ledger case 5).
import { spawn, spawnSync } from 'node:child_process'
import { describe, it, expect } from 'vitest'
import { isPidAlive } from '../pipeline/lib/locks.mjs'
import { isProcessRunning, pidIsAlive } from '../lib/sql-arms-containers.mjs'

const errno = (code: string) => Object.assign(new Error(code), { code })
const killOk = () => true as const
const killThrows = (code: string) => () => {
  throw errno(code)
}
const stateOf = (pid: number) => {
  const r = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })
  return (r.stdout ?? '').trim().charAt(0)
}

describe('isProcessRunning', () => {
  it.skipIf(process.platform === 'win32')('treats a real zombie as not running, though signal 0 succeeds', async () => {
    // `sleep 0.2 &` is a grandchild of the node child; the group leader execs `sleep 30`, so nobody ever reaps the grandchild
    // once it exits (the leader never waits): it stays a zombie until the group is killed.
    const child = spawn('sh', ['-c', 'sleep 0.2 & echo $!; exec sleep 30'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    try {
      const out = await new Promise<string>((resolve, reject) => {
        let buf = ''
        child.stdout!.on('data', (d) => {
          buf += d
          if (buf.includes('\n')) resolve(buf)
        })
        child.once('error', reject)
        child.once('close', () => resolve(buf))
      })
      const zombie = Number.parseInt(out.trim(), 10)
      expect(Number.isInteger(zombie) && zombie > 0).toBe(true)
      const deadline = Date.now() + 5000
      while (stateOf(zombie) !== 'Z' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
      expect(stateOf(zombie)).toBe('Z')
      expect(isPidAlive(zombie)).toBe(true) // the blind spot this module exists to close
      expect(isProcessRunning(zombie)).toBe(false)
    } finally {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {
        /* already gone */
      }
    }
  })

  it('is not running when signal 0 says ESRCH', () => {
    expect(isProcessRunning(123, { kill: killThrows('ESRCH'), procState: () => 'S' })).toBe(false)
  })
  it('is running when signal 0 says EPERM (owned by someone else) and the state is S', () => {
    expect(isProcessRunning(123, { kill: killThrows('EPERM'), procState: () => 'S' })).toBe(true)
  })
  it('is not running in state Z (zombie) or X (dead)', () => {
    expect(isProcessRunning(123, { kill: killOk, procState: () => 'Z' })).toBe(false)
    expect(isProcessRunning(123, { kill: killOk, procState: () => 'X' })).toBe(false)
  })
  it('is running in state R or S', () => {
    expect(isProcessRunning(123, { kill: killOk, procState: () => 'R' })).toBe(true)
    expect(isProcessRunning(123, { kill: killOk, procState: () => 'S' })).toBe(true)
  })
  it('fails safe: an unknown state, or a state probe that throws, means running', () => {
    expect(isProcessRunning(123, { kill: killOk, procState: () => null })).toBe(true)
    expect(isProcessRunning(123, { kill: killOk, procState: () => { throw new Error('boom') } })).toBe(true)
  })
  it('does not consult the state probe for a pid signal 0 already says is gone', () => {
    let asked = false
    isProcessRunning(123, { kill: killThrows('ESRCH'), procState: () => ((asked = true), 'S') })
    expect(asked).toBe(false)
  })
  it('the current process is running, with the default probe', () => {
    expect(isProcessRunning(process.pid)).toBe(true)
    expect(pidIsAlive(process.pid)).toBe(true)
  })
})
