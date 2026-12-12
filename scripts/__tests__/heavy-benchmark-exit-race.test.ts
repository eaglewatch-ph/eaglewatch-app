import { describe, it, expect } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { PS_ARGS, parsePs, takeSample } from '../lib/heavy-benchmark.mjs'

// Settles Codex R2-B1: a periodic sample (running = true) taken after the child has
// exited but before Node has delivered its 'exit' event. If the root pid is missing
// from `ps` in that window, takeSample records a failed sample. The counter-claim is
// that the unreaped child is still a zombie and `ps -A` lists it.
describe('heavy-benchmark sample vs child-exit race', () => {
  it.skipIf(process.platform === 'win32')(
    'a child that exited but is not yet reaped by Node is still present in ps (sample is not failed)',
    async () => {
      // 20 children are exited-but-unreaped TOGETHER behind one blocked loop, and ONE `ps` lists them all. The old shape
      // ran 20 x (sleep 0.3 + a full `ps -A`), so a loaded machine (a `ps` of the whole process table takes seconds at
      // load 100+) ran past the 30 s test timeout without any sample being wrong. Same claim, one process-table read.
      const children = Array.from({ length: 20 }, () => {
        const child = spawn('true', [], { detached: true, stdio: 'ignore' })
        const exited = new Promise<void>((resolve) => {
          child.on('exit', () => resolve())
          child.on('error', () => resolve())
        })
        return { pid: child.pid as number, exited }
      })
      // Block the loop: the children exit meanwhile, but Node cannot process their exit events yet.
      spawnSync('sleep', ['0.3'])
      const r = spawnSync('ps', PS_ARGS, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      const rows = r.error || r.status !== 0 ? null : parsePs(r.stdout)
      const failures: string[] = []
      children.forEach(({ pid }, i) => {
        const sample = takeSample(rows, pid, 0, { running: true })
        if (!sample || sample.failed) failures.push(`iteration ${i}: pid ${pid} sample=${JSON.stringify(sample)}`)
      })
      await Promise.all(children.map((c) => c.exited))
      expect(failures).toEqual([])
    },
    30_000,
  )
})
