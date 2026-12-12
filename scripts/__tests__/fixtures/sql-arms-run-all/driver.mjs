// Runs runSpecs in its OWN process for sql-arms-run-all.test.ts (the loop installs process signal handlers and may exit the
// process, so it never runs inside the test worker). `node driver.mjs <config.json>`; prints `RESULT <json>` or `THROWN <name>: <message>`.
import fs from 'node:fs'
import { tryAcquire } from '../../../pipeline/lib/locks.mjs'
import { runSpecs } from '../../../lib/sql-arms-run-all.mjs'

const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const events = []
const results = []
let flipped = false
const skipLine = (n) => `SKIP  test  ${n}`

const opts = {
  runnerEntry: cfg.runnerEntry,
  names: cfg.names,
  specDir: cfg.specDir,
  slot: cfg.slot,
  lockOpts: { dir: cfg.lockDir },
  env: { ...process.env, FAKE_RUNNER_DIR: cfg.dir, FAKE_RUNNER_PROBE: 'probe-value' },
  cwd: cfg.cwd,
  onResult: (r) => { results.push(r) },
}
if (cfg.scenario === 'skip') opts.skip = (n) => (n === cfg.skipName ? skipLine(n) : null)
if (cfg.scenario === 'skip-after-slot') {
  opts.afterSlot = () => { events.push(`afterSlot (slot held: ${!tryAcquire('sqlarms-all-1', { dir: cfg.lockDir }).acquired})`); flipped = true }
  opts.skip = (n) => { events.push(`skip:${n}`); return flipped && n === cfg.skipName ? skipLine(n) : null }
}
if (cfg.scenario === 'before-spec') opts.beforeSpec = async (n) => ['--attempt-id', `id-${n}`]
if (cfg.scenario === 'after-slot-throws') opts.afterSlot = () => { throw new Error('stale plan') }

try {
  const r = await runSpecs(opts)
  console.log(`RESULT ${JSON.stringify({ failures: r.failures, executed: r.executed, skipped: r.skipped, results, events })}`)
} catch (e) {
  // Proof the slot was released: the lock is held by THIS live pid if it was not.
  const again = tryAcquire('sqlarms-all-1', { dir: cfg.lockDir })
  console.log(`THROWN ${e.name}: ${e.message} | slot free again: ${again.acquired}`)
  process.exit(3)
}
