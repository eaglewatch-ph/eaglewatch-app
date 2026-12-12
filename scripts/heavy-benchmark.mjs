#!/usr/bin/env node
// scripts/heavy-benchmark.mjs - measure the real peak cost of each heavy check.
//
//   node scripts/heavy-benchmark.mjs [--kinds tsc,tsc7,eslint,build,vitest] [--runs N=1]
//     [--vitest-workers 2,4] [--max-load-per-core 0.25] [--force] [--json <file>]
//
// Runs each check ALONE (the heavy-check queue is switched off for the child:
// this measures one check, it must not queue behind or beside anything), samples
// its whole process tree every 250 ms with `ps`, and prints peak MB / peak cores /
// average cores / wall time next to the current `costFor` reservation and a
// suggested one (peak x 1.15 rounded up). It CHANGES NOTHING: the owner copies
// numbers into scripts/lib/heavy-slots.mjs by hand. Helpers: lib/heavy-benchmark.mjs.
//
// QUIET MACHINE ONLY. Other sessions' work would inflate the numbers, so it
// refuses (exit 2) when the 1-minute load average is above cores x
// --max-load-per-core, unless --force. Before every later run it waits (printing
// what it waits on) for the load to settle, and gives up after 10 minutes with
// exit 75, the same "busy, not failed" code as run-heavy.
//
// Default kinds are tsc, tsc7, eslint, vitest. `build` is opt-in: next build needs a
// local Supabase env (.env.local). Check exit codes are reported but do not stop
// the measurement. Ctrl-C / SIGTERM kills the running check's whole process group, launches
// nothing further, writes no results and exits 128 + signal (a second signal SIGKILLs at once).
//
// A failed `ps` sample (ps error / non-zero exit / the check's root process missing while
// it still runs) is counted as FAILED, never as a zero reading: the run is marked
// incomplete with a warning, its suggested cost is withheld ("n/a: N of M samples failed"),
// and if every sample of every run failed the script exits 1.

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { REPO_ROOT, costFor, goMaxProcsFor } from './lib/heavy-slots.mjs'
import { typecheckPlan } from './lib/typecheck-compiler.mjs'
import {
  PS_ARGS, aggregateRuns, createRunController, machineQuiet, parsePs, runSteps, suggestCost, summarise, takeSample, waitForQuiet,
} from './lib/heavy-benchmark.mjs'

const SAMPLE_MS = 250
const MAX_WAIT_MS = 10 * 60_000
const ALL_KINDS = ['tsc', 'tsc7', 'eslint', 'build', 'vitest']
const DEFAULT_KINDS = ['tsc', 'tsc7', 'eslint', 'vitest']

const USAGE = `usage: node scripts/heavy-benchmark.mjs [options]
  --kinds <list>             comma list of tsc,tsc7,eslint,build,vitest (default tsc,tsc7,eslint,vitest; build is opt-in: needs .env.local; tsc = the TS 5.9 rollback, tsc7 = what npm run typecheck runs)
  --runs <N>                 runs per check (default 1)
  --vitest-workers <list>    worker counts to run vitest at (default 2,4)
  --max-load-per-core <x>    refuse unless 1-min load <= cores x x (default 0.25)
  --force                    measure even when the machine is not quiet (numbers will be inflated)
  --json <file>              write results here (default .verify/heavy-benchmark.json)
  --help
Measures each check alone and prints suggested costFor values. Changes nothing.`

/** @param {string[]} argv */
function parseArgs(argv) {
  const o = { kinds: DEFAULT_KINDS, runs: 1, workers: [2, 4], maxLoadPerCore: 0.25, force: false, json: '.verify/heavy-benchmark.json', help: false }
  /** @param {number} i @param {string} flag */
  const val = (i, flag) => {
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`)
    return v
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') o.help = true
    else if (a === '--force') o.force = true
    else if (a === '--kinds') {
      o.kinds = val(i++, a).split(',').map((s) => s.trim()).filter(Boolean)
      const bad = o.kinds.filter((k) => !ALL_KINDS.includes(k))
      if (bad.length || o.kinds.length === 0) throw new Error(`--kinds: unknown kind ${bad.join(',') || '(none)'}; use ${ALL_KINDS.join(',')}`)
    } else if (a === '--runs') {
      o.runs = Number(val(i++, a))
      if (!Number.isInteger(o.runs) || o.runs < 1) throw new Error('--runs must be a positive integer')
    } else if (a === '--vitest-workers') {
      o.workers = val(i++, a).split(',').map((s) => Number(s.trim()))
      if (o.workers.some((w) => !Number.isInteger(w) || w < 1)) throw new Error('--vitest-workers must be positive integers, e.g. 2,4')
    } else if (a === '--max-load-per-core') {
      o.maxLoadPerCore = Number(val(i++, a))
      if (!(o.maxLoadPerCore > 0)) throw new Error('--max-load-per-core must be a positive number')
    } else if (a === '--json') o.json = val(i++, a)
    else throw new Error(`unknown option ${a}`)
  }
  return o
}

let opts
try {
  opts = parseArgs(process.argv.slice(2))
} catch (e) {
  process.stderr.write(`heavy-benchmark: ${/** @type {Error} */ (e).message}\n${USAGE}\n`)
  process.exit(2)
}
if (opts.help) {
  process.stdout.write(`${USAGE}\n`)
  process.exit(0)
}

const bin = (/** @type {string} */ name) => path.join(REPO_ROOT, 'node_modules', '.bin', name)
const cores = os.availableParallelism()
const log = (/** @type {string} */ m) => process.stdout.write(`${m}\n`)

/** The command for one planned run. @returns {{ cmd: string, args: string[], env: Record<string,string> }} */
function commandFor(/** @type {string} */ kind, /** @type {number | undefined} */ workers) {
  switch (kind) {
    // --incremental false: a warm .tsbuildinfo would make tsc look far cheaper than the cold run CI and fresh worktrees do.
    // `tsc` measures the TS 5.9 rollback by explicit path (`.bin/tsc` is not trustworthy once the typescript7 alias is installed).
    case 'tsc': return { cmd: process.execPath, args: [path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit', '--incremental', 'false'], env: {} }
    // `tsc7` measures the ACTUAL command of `npm run typecheck` (typecheck-compiler.mjs), GOMAXPROCS pinned as run-heavy pins it.
    case 'tsc7': {
      const plan = typecheckPlan({ compiler: 'ts7', root: REPO_ROOT })
      return { cmd: plan.command === 'node' ? process.execPath : plan.command, args: plan.args, env: { GOMAXPROCS: goMaxProcsFor('tsc7', undefined) ?? '' } }
    }
    case 'eslint': return { cmd: bin('eslint'), args: ['app', 'components', 'hooks', 'lib', '--max-warnings=0'], env: {} }
    case 'build': return { cmd: bin('next'), args: ['build', '--turbopack'], env: { NEXT_TELEMETRY_DISABLED: '1' } }
    case 'vitest': return { cmd: bin('vitest'), args: ['run'], env: { EW_VITEST_WORKERS: String(workers) } }
    default: throw new Error(`unknown kind ${kind}`)
  }
}

/** Env for the child: queue off, CI-ish switches cleared (CI would remove vitest's local worker cap). */
function childEnv(/** @type {Record<string,string>} */ extra) {
  const env = { ...process.env, ...extra, EW_HEAVY_QUEUE: '0' }
  for (const k of ['CI', 'VERCEL', 'EW_HEAVY_HELD']) delete env[k]
  env.PATH = `${path.join(REPO_ROOT, 'node_modules', '.bin')}${path.delimiter}${env.PATH ?? ''}`
  return env
}

/** The `ps` table, or null when `ps` itself failed (error or non-zero exit). */
function psRows() {
  const r = spawnSync('ps', PS_ARGS, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return r.error || r.status !== 0 ? null : parsePs(r.stdout)
}

/** @param {number} groupId @param {NodeJS.Signals} sig */
function killGroup(groupId, sig) {
  try { process.kill(-groupId, sig) } catch { /* already gone */ }
}
// Every kill is bound to the group id it was started for; after a signal nothing launches again.
const controller = createRunController({ kill: killGroup, exit: (code) => process.exit(code) })
for (const sig of /** @type {NodeJS.Signals[]} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
  process.on(sig, () => controller.cancel(os.constants.signals[sig] ?? 0))
}

/** Run one check, sampling its tree. @returns {Promise<{ summary: import('./lib/heavy-benchmark.mjs').Summary, exit: number | string }>} */
function runOnce(/** @type {string} */ kind, /** @type {number | undefined} */ workers, /** @type {string} */ logFile) {
  controller.assertCanLaunch()
  const { cmd, args, env } = commandFor(kind, workers)
  const fd = fs.openSync(logFile, 'w')
  const t0 = Date.now()
  const child = spawn(cmd, args, { cwd: REPO_ROOT, env: childEnv(env), stdio: ['ignore', fd, fd], detached: true })
  fs.closeSync(fd)
  const pid = child.pid
  if (!pid) return Promise.reject(new Error(`could not start ${cmd}`))
  controller.track(pid)
  /** @type {import('./lib/heavy-benchmark.mjs').Sample[]} */
  const samples = []
  const take = (running = true) => {
    const s = takeSample(psRows(), pid, Date.now() - t0, { running })
    if (s) samples.push(s)
  }
  take()
  return new Promise((resolve, reject) => {
    const timer = setInterval(take, SAMPLE_MS)
    child.on('error', (e) => {
      clearInterval(timer)
      controller.groupGone(pid)
      reject(e)
    })
    child.on('exit', (code, signal) => {
      clearInterval(timer)
      take(false)
      killGroup(pid, 'SIGKILL') // stragglers (orphaned workers) must not outlive the run or pollute the next
      controller.groupGone(pid) // after a cancel this leaves the process (128 + n)
      resolve({ summary: summarise(samples, { wallMs: Date.now() - t0 }), exit: signal ?? code ?? 1 })
    })
  })
}

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms))
const quietNow = () => machineQuiet({ loadavg: os.loadavg(), cores, maxLoadPerCore: opts.maxLoadPerCore })

// Refuse up front on a busy machine.
if (!opts.force) {
  const q = quietNow()
  if (!q.ok) {
    process.stderr.write(
      `heavy-benchmark: the machine is not quiet (${q.reason}; load average ${os.loadavg().map((n) => n.toFixed(2)).join(' ')}).\n` +
      'Other sessions would inflate the numbers. Try again when it is idle, or pass --force to measure anyway.\n',
    )
    process.exit(2)
  }
}

// The plan: [kind, workers?] per configuration, each repeated --runs times.
/** @type {{ kind: string, workers?: number }[]} */
const plan = []
for (const kind of opts.kinds) {
  if (kind === 'vitest') for (const w of opts.workers) plan.push({ kind, workers: w })
  else plan.push({ kind })
}

const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).stdout?.trim() || null
const startedAt = new Date().toISOString()
const loadStart = os.loadavg()
const logDir = path.resolve(REPO_ROOT, path.dirname(opts.json), 'heavy-benchmark-logs')
fs.mkdirSync(logDir, { recursive: true })
fs.mkdirSync(path.dirname(path.resolve(REPO_ROOT, opts.json)), { recursive: true })

/** @typedef {{ summary: import('./lib/heavy-benchmark.mjs').Summary, exit: number | string }} Run */
/** @type {{ kind: string, workers?: number, runs: Run[] }[]} */
const results = []
/** @type {{ item: { kind: string, workers?: number }, entry: { kind: string, workers?: number, runs: Run[] }, n: number }[]} */
const steps = []
for (const item of plan) {
  const entry = { ...item, runs: /** @type {Run[]} */ ([]) }
  results.push(entry)
  for (let n = 1; n <= opts.runs; n++) steps.push({ item, entry, n })
}

let first = true
const { cancelled } = await runSteps(steps, controller, async ({ item, entry, n }) => {
  if (!first && !opts.force) {
    const w = await waitForQuiet({
      check: quietNow,
      sleep,
      now: Date.now,
      timeoutMs: MAX_WAIT_MS,
      isCancelled: () => controller.cancelled,
      onWait: (reason, waited) => log(`waiting for the machine to settle before ${item.kind}${item.workers ? ` x${item.workers}` : ''} (${reason}; waited ${Math.round(waited / 1000)}s)`),
    })
    if (w.cancelled) return
    if (!w.ok) {
      process.stderr.write(`heavy-benchmark: gave up after ${Math.round(w.waitedMs / 60_000)} min waiting for a quiet machine (${w.reason}). Partial results not written.\n`)
      process.exit(75)
    }
  }
  if (controller.cancelled) return
  first = false
  const label = `${item.kind}${item.workers ? ` x${item.workers}` : ''} run ${n}/${opts.runs}`
  const logFile = path.join(logDir, `${item.kind}${item.workers ? `-w${item.workers}` : ''}-${n}.log`)
  log(`running ${label} ... (output: ${path.relative(REPO_ROOT, logFile)})`)
  const run = await runOnce(item.kind, item.workers, logFile)
  entry.runs.push(run)
  const s = run.summary
  log(`  ${label}: peak ${Math.round(s.peakMemMb)} MB, avg ${s.avgCores.toFixed(1)} cores, ${(s.wallMs / 1000).toFixed(1)} s, exit ${run.exit}`)
  if (s.incomplete) log(`  WARNING ${label}: ${s.failedSamples} of ${s.samples} samples failed (ps error or the check's process missing); this measurement is incomplete`)
})
if (cancelled) {
  // The controller exits 128 + n once the group is gone; never fall through to write partial results.
  process.stderr.write('heavy-benchmark: interrupted; no results written.\n')
  await new Promise(() => {})
}

// One table row per configuration (vitest: one per worker count; the suggestion is a linear fit across the counts).
/** @typedef {{ memMb: number, cores: number }} Cost */
/** @type {{ kind: string, runs: number, agg: import('./lib/heavy-benchmark.mjs').Summary, current: Cost, suggested: Cost | null, withheld?: string }[]} */
const rows = []
/** @type {string[]} */
const notes = []
for (const kind of opts.kinds) {
  const entries = results.filter((r) => r.kind === kind)
  if (kind === 'vitest') {
    const perCount = entries.map((e) => ({ workers: /** @type {number} */ (e.workers), agg: aggregateRuns(e.runs.map((r) => r.summary)), n: e.runs.length }))
    const sug = suggestCost('vitest', perCount.map((p) => ({ ...p.agg, workers: p.workers })))
    for (const p of perCount) {
      const suggested = sug.withheld ? null
        : sug.base === null ? (perCount.length === 1 ? { memMb: /** @type {number} */ (sug.memMb), cores: /** @type {number} */ (sug.cores) } : null)
          : { memMb: /** @type {number} */ (sug.base) + /** @type {number} */ (sug.perWorker) * p.workers, cores: p.workers + 1 }
      rows.push({ kind: `vitest x${p.workers}`, runs: p.n, agg: p.agg, current: costFor('vitest', p.workers), suggested, withheld: sug.withheld })
    }
    notes.push(sug.withheld ? `vitest: suggested cost withheld (${sug.withheld}); rerun on a machine where ps works`
      : sug.base === null
      ? 'vitest: only one worker count measured, so no base + per-worker fit (pass --vitest-workers 2,4)'
      : `vitest fit: memMb = ${sug.base} + ${sug.perWorker} x workers (today ${sug.current.base} + ${sug.current.perWorker} x workers); cores = workers + 1`)
  } else {
    const agg = aggregateRuns(entries[0].runs.map((r) => r.summary))
    const sug = suggestCost(/** @type {'tsc' | 'tsc7' | 'eslint' | 'build'} */ (kind), agg)
    rows.push({
      kind, runs: entries[0].runs.length, agg, current: sug.current, withheld: sug.withheld,
      suggested: sug.withheld ? null : { memMb: /** @type {number} */ (sug.memMb), cores: /** @type {number} */ (sug.cores) },
    })
  }
}

const cost = (/** @type {Cost | null} */ c) => (c ? `${c.memMb} MB / ${c.cores}c` : '-')
const suggestedCell = (/** @type {typeof rows[number]} */ r) => r.withheld ?? cost(r.suggested)
const cols = ['kind', 'runs', 'peak MB', 'peak cores', 'avg cores', 'wall s', 'current cost', 'suggested cost']
const body = rows.map((r) => [
  r.kind, String(r.runs), String(Math.round(r.agg.peakMemMb)), r.agg.peakCores.toFixed(1), r.agg.avgCores.toFixed(1),
  (r.agg.wallMs / 1000).toFixed(1), cost(r.current), suggestedCell(r),
])
const widths = cols.map((c, i) => Math.max(c.length, ...body.map((row) => row[i].length)))
const line = (/** @type {string[]} */ cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd()
log('')
log(line(cols))
for (const row of body) log(line(row))
for (const n of notes) log(n)
const failed = results.flatMap((e) => e.runs.filter((r) => r.exit !== 0).map((r) => `${e.kind}${e.workers ? ` x${e.workers}` : ''} exited ${r.exit}`))
if (failed.length) log(`\nnote: ${failed.join('; ')} (ignored for measurement; see the logs in ${path.relative(REPO_ROOT, logDir)})`)

const out = path.resolve(REPO_ROOT, opts.json)
fs.writeFileSync(out, `${JSON.stringify({
  startedAt,
  finishedAt: new Date().toISOString(),
  gitHead: head,
  nodeVersion: process.version,
  cpuCount: cores,
  totalMemMb: Math.round(os.totalmem() / 1024 / 1024),
  loadavgStart: loadStart,
  loadavgEnd: os.loadavg(),
  options: { kinds: opts.kinds, runs: opts.runs, vitestWorkers: opts.workers, maxLoadPerCore: opts.maxLoadPerCore, force: opts.force },
  results: results.map((e) => ({ kind: e.kind, workers: e.workers ?? null, runs: e.runs })),
  table: rows.map((r) => ({ kind: r.kind, runs: r.runs, ...r.agg, current: r.current, suggested: r.suggested, withheld: r.withheld ?? null })),
  notes,
}, null, 2)}\n`)
log(`\nwrote ${path.relative(REPO_ROOT, out)}`)

// Every sample of every run failed: there is nothing to trust, say so loudly.
const totalSamples = results.reduce((a, e) => a + e.runs.reduce((b, r) => b + r.summary.samples, 0), 0)
const totalFailed = results.reduce((a, e) => a + e.runs.reduce((b, r) => b + r.summary.failedSamples, 0), 0)
if (totalSamples === 0 || totalFailed === totalSamples) {
  process.stderr.write(`heavy-benchmark: every sample failed (${totalFailed} of ${totalSamples}): \`ps\` could not read the checks' process trees. No cost was suggested; fix \`ps\` access and rerun.\n`)
  process.exit(1)
}
