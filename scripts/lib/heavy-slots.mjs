// scripts/lib/heavy-slots.mjs
//
// Pure helpers for the machine-wide queue of heavy local checks (`tsc` 3-4GB,
// `eslint` ~1.4GB, `next build`, a full `vitest run`). Many Claude sessions share
// one Mac (36GB, 14 cores), each in its own worktree; too many of these at once
// and the machine swaps.
//
// MECHANISM (the lock itself lives in scripts/lib/heavy-admit.pl, not here).
// Every heavy check holds a kernel file lock (flock) on its own job file in
// `<git common dir>/heavy-check-queue/jobs/` for as long as it runs. The OS
// drops the lock the instant the holder dies - even by SIGKILL - so there are
// no pids, clocks, ages or takeovers to get wrong. Node has no flock, so the
// system perl does the admission and then `exec`s the workload: the process
// doing the work IS the lock holder (see heavy-admit.pl for the details).
//
// ADMISSION is a static reservation against a fixed budget (memory + cores):
// each kind of check declares a cost, and a job starts as soon as its cost fits
// next to the live ones. No job-count cap, no aging. With no other live job it
// always starts, even if its own cost exceeds the budget.
//
// LOCAL ONLY. CI / Vercel (`CI`, `VERCEL`), `EW_HEAVY_QUEUE=0` and
// `EW_HEAVY_SLOTS=0` bypass the queue before any fs / git / perl activity. A
// missing perl or an unusable state dir also runs the check unqueued: a broken
// queue costs memory, never a blocked developer.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

export const ADMIT_SCRIPT = fileURLToPath(new URL('./heavy-admit.pl', import.meta.url))
export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** Exit code when the bounded queue wait ran out (EX_TEMPFAIL): "busy", not "failed". */
export const EXIT_QUEUE_BUSY = 75

/**
 * How long a `heavy` verify step may wait for room in the queue (scripts/verify.mjs sets EW_HEAVY_MAX_WAIT_MS from these).
 * Neither mode has an outer clock (the Stop hook that ran quick mode under one was retired in pipeline revision Phase 1 and its
 * script, stop-verify, un-vendored in Phase 5); each step has its own deadline, which verify extends by the wait.
 */
export const QUEUE_WAIT_QUICK_MS = 5 * 60_000
export const QUEUE_WAIT_FULL_MS = 15 * 60_000

/** Fixed budget the live jobs' reservations must fit in (override: EW_HEAVY_MEM_MB / EW_HEAVY_CORES). */
export const DEFAULT_BUDGET_MEM_MB = 12000
export const DEFAULT_BUDGET_CORES = 10

/**
 * Reservation per kind of check (measured peaks, rounded): tsc 4.5GB/1 core (3.8GB cold peak plus headroom; see TSC_HEAP_MB),
 * tsc7 6GB/2 cores (the native TS 7 compiler, `--checkers 1`, cold: 5,172 MiB peak RSS and 2.0 cores over 17.6 s, measured
 * 2026-12-10 through this queue; 5,172 x 1.15 rounded up to 250 = 6000; `--checkers 2` would be 7000 MB / 4 cores; its
 * GOMAXPROCS is pinned to these cores, see goMaxProcsFor), eslint 1.5GB/1, next build 4GB/4. Vitest is per worker: 1550MB base + 1250MB each
 * (measured 2026-12-03 on the vmForks dom pool: `node scripts/heavy-benchmark.mjs --kinds vitest --vitest-workers 2,4 --force`;
 * peak RSS of the process tree x1.15, so load barely moves it, wall time and cores were inflated on a busy Mac),
 * workers + 1 cores (the main process works too). To re-measure these on a quiet
 * machine run `node scripts/heavy-benchmark.mjs` (it prints suggested values, edits nothing).
 * @param {'tsc' | 'tsc7' | 'eslint' | 'build' | 'vitest'} kind
 * @param {number} [workers] vitest only: the resolved maxWorkers
 * @returns {{ memMb: number, cores: number }}
 */
export function costFor(kind, workers = 1) {
  switch (kind) {
    case 'tsc': return { memMb: 4500, cores: 1 }
    case 'tsc7': return { memMb: 6000, cores: 2 }
    case 'eslint': return { memMb: 1500, cores: 1 }
    case 'build': return { memMb: 4000, cores: 4 }
    case 'vitest': {
      const w = Math.max(1, Math.floor(workers))
      return { memMb: 1550 + 1250 * w, cores: w + 1 }
    }
    default: throw new Error(`unknown heavy-check kind: ${kind}`)
  }
}

/**
 * Heap limit given to `tsc` when the caller has not set one (it can run out of memory on node's default).
 * Deliberately above costFor('tsc') (4500 MB): the reservation is the measured peak, this is only a ceiling that
 * keeps a run from dying. Measured 2026-11-09 (peak RSS, whole process): 3.8 GB cold (`--incremental false`),
 * 2.9 GB warm. Reserving the full cap (6144 + overhead) would admit one tsc at a time instead of two on the
 * default budget for no measured gain. Re-measure with `node scripts/heavy-benchmark.mjs`; raise the reservation
 * if the cold peak nears 4500 (issue #1697).
 */
export const TSC_HEAP_MB = 6144

/**
 * NODE_OPTIONS for a check of this kind. Only `tsc` changes: when NODE_OPTIONS has no --max-old-space-size yet, one is
 * appended (other flags are kept); an explicit value from the caller always wins. A limit, not an allocation, so it
 * applies outside the queue too (CI / bypass). Other kinds get NODE_OPTIONS back untouched, `tsc7` included: the TS 7
 * compiler is a Go program, so a V8 heap flag means nothing to it (the 5.9 fallback keeps its own 6144 MB policy).
 * @param {'tsc' | 'tsc7' | 'eslint' | 'build' | 'vitest'} kind
 * @param {string | undefined} nodeOptions
 * @returns {string | undefined}
 */
export function heapNodeOptions(kind, nodeOptions) {
  if (kind !== 'tsc') return nodeOptions
  if (/(^|\s)--max-old-space-size(=|\s|$)/.test(nodeOptions ?? '')) return nodeOptions
  return [(nodeOptions ?? '').trim(), `--max-old-space-size=${TSC_HEAP_MB}`].filter(Boolean).join(' ')
}

/**
 * GOMAXPROCS for a `tsc7` run: the cores its reservation holds, unless the caller set one. The Go compiler would otherwise
 * use every core of the machine (5.9 GB / 3.6 cores with two checkers on a 14-core Mac), so a reservation of 2 cores would
 * understate it. Like the heap limit it is a limit, so it applies outside the queue too (CI's 2 vCPU runner already is 2).
 * Other kinds: undefined (untouched).
 * @param {'tsc' | 'tsc7' | 'eslint' | 'build' | 'vitest'} kind
 * @param {string | undefined} current
 * @returns {string | undefined}
 */
export function goMaxProcsFor(kind, current) {
  if (kind !== 'tsc7') return undefined
  return current !== undefined && current.trim() !== '' ? current : String(costFor('tsc7').cores)
}

/** @param {string | undefined} v */
const truthy = (v) => v !== undefined && v !== '' && v !== '0' && v.toLowerCase() !== 'false'

/**
 * Should the queue be skipped entirely? CI, Vercel's build, the explicit
 * switches, or a check started BY an admitted one (it already holds a
 * reservation; queueing behind its own parent could wait forever).
 * Checked BEFORE anything touches fs / git / perl.
 * @param {Record<string, string | undefined>} env
 */
export function bypassedByEnv(env) {
  if (truthy(env.CI) || truthy(env.VERCEL) || truthy(env.EW_HEAVY_HELD)) return true
  return env.EW_HEAVY_SLOTS?.trim() === '0' || ['0', 'false'].includes((env.EW_HEAVY_QUEUE ?? '').trim().toLowerCase())
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @param {number} fallback
 */
function positiveInt(env, name, fallback) {
  const raw = env[name]
  return raw !== undefined && /^\d+$/.test(raw.trim()) && Number.parseInt(raw, 10) >= 1 ? Number.parseInt(raw, 10) : fallback
}

/** @param {Record<string, string | undefined>} env */
export function budgetFor(env) {
  return {
    memMb: positiveInt(env, 'EW_HEAVY_MEM_MB', DEFAULT_BUDGET_MEM_MB),
    cores: positiveInt(env, 'EW_HEAVY_CORES', DEFAULT_BUDGET_CORES),
  }
}

/**
 * How long a caller may wait for room, in ms. 0 (the default) = wait forever:
 * outside `scripts/verify.mjs` a queued check is never auto-run.
 * @param {Record<string, string | undefined>} env
 */
export function maxWaitMs(env) {
  const raw = env.EW_HEAVY_MAX_WAIT_MS
  return raw !== undefined && /^\d+$/.test(raw.trim()) ? Number.parseInt(raw, 10) : 0
}

/**
 * Where the queue state lives: one directory every worktree of the repo shares
 * (`<git common dir>` is the main checkout's .git no matter which worktree you
 * are in, and is writable from Claude's sandbox). null = cannot tell.
 * @param {Record<string, string | undefined>} env
 * @param {string} cwd
 * @returns {string | null}
 */
export function resolveQueueDir(env, cwd) {
  if (env.EW_HEAVY_QUEUE_DIR) return env.EW_HEAVY_QUEUE_DIR
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (!common) return null
    return path.join(path.resolve(cwd, common), 'heavy-check-queue')
  } catch {
    return null
  }
}

/**
 * The perl that does the admission: macOS's own /usr/bin/perl, else one on PATH.
 * @param {Record<string, string | undefined>} env
 * @returns {string | null}
 */
export function findPerl(env) {
  const candidates = ['/usr/bin/perl', ...(env.PATH ?? '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, 'perl'))]
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK)
      if (fs.statSync(c).isFile()) return c
    } catch { /* next */ }
  }
  return null
}

let warnedNoPerl = false
/** Warn (once per process) that the queue is off because perl is missing. */
export function warnNoPerl() {
  if (warnedNoPerl) return
  warnedNoPerl = true
  process.stderr.write('[heavy-check] perl not found - running unqueued (the heavy-check queue needs the system perl)\n')
}

/**
 * Kind of heavy check from the command being run (`npx tsc` counts as `tsc`).
 * @param {string} command
 * @param {string[]} [args]
 * @returns {'tsc' | 'eslint' | 'build' | null}
 */
export function inferKind(command, args = []) {
  let name = path.basename(command)
  if (name === 'npx') name = path.basename(args.find((a) => !a.startsWith('-')) ?? '')
  if (name === 'tsc') return 'tsc'
  if (name === 'eslint') return 'eslint'
  if (name === 'next') return 'build'
  return null
}

/**
 * argv for `perl heavy-admit.pl`.
 * @param {{
 *   mode: 'exec' | 'hold', dir: string, kind: string, label: string,
 *   cost: { memMb: number, cores: number }, budget: { memMb: number, cores: number },
 *   maxWaitMs: number, parentPid: number, rest: string[],
 * }} o
 */
export function admitArgv(o) {
  return [
    ADMIT_SCRIPT, o.mode, o.dir, o.kind, String(o.cost.memMb), String(o.cost.cores), o.label,
    String(o.budget.memMb), String(o.budget.cores), String(o.maxWaitMs), String(o.parentPid), '--', ...o.rest,
  ]
}

// ---------------------------------------------------------------------------
// Vitest. Sessions run `npx vitest run ...` directly, bypassing npm scripts, so
// the queue is hooked inside vitest itself (scripts/lib/vitest-heavy-slot.mjs,
// a globalSetup). A focused run - a few explicit test files - is cheap and is
// never queued; the full suite or a directory / name-pattern filter is.
// `vitest related` (quick verify's unit subset) is always exempt: it must not wait.
// ---------------------------------------------------------------------------

/** Most explicit test files a run may name and still skip the queue. */
export const MAX_UNQUEUED_TEST_FILES = 5

const VITEST_SUBCOMMANDS = new Set(['run', 'watch', 'dev', 'related', 'bench', 'list', 'init'])
/** Flags that take their value as the NEXT argument when not written `--flag=value`. */
const VALUE_FLAGS = new Set([
  '--project', '--config', '-c', '--reporter', '--root', '-r', '--dir', '--maxWorkers',
  '--testNamePattern', '-t', '--shard', '--environment', '--outputFile', '--pool',
  '--mode', '--coverage.provider', '--coverage.reportsDirectory', '--exclude',
])

/** @param {string} p */
function isFile(p) {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/**
 * Should this vitest invocation wait in the heavy-check queue? `args` are the
 * CLI arguments after `vitest` (process.argv.slice(2)). Vitest 4 filters are
 * SUBSTRING matches (`.test.ts` is the whole suite, `settings.test.ts` matches
 * 16 files), so a run skips the queue only when EVERY filter is an existing
 * regular file named *.test.ts(x) and there are at most five.
 * @param {string[]} args
 * @param {string} [cwd]
 */
export function shouldQueueVitest(args, cwd = process.cwd()) {
  /** @type {string[]} */
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') { positional.push(...args.slice(i + 1)); break }
    if (a.startsWith('-')) {
      if (!a.includes('=') && VALUE_FLAGS.has(a)) i++
      continue
    }
    positional.push(a)
  }
  if (positional[0] && VITEST_SUBCOMMANDS.has(positional[0])) {
    if (['list', 'init', 'related'].includes(positional[0])) return false
    positional.shift()
  }
  if (positional.length === 0) return true // the full suite
  if (positional.length > MAX_UNQUEUED_TEST_FILES) return true
  return !positional.every((p) => /\.test\.tsx?$/.test(p) && isFile(path.resolve(cwd, p)))
}

/**
 * Will this vitest run use ONE worker? vitest.config.ts uses it to keep the dom project on forks, where a one-worker run still isolates
 * each file (on vmForks it batches every file into one window). Mirrors how Vitest 4.1.4 resolves the count: `--no-file-parallelism` /
 * `--fileParallelism=false` mean one; otherwise VITEST_MAX_WORKERS beats the command line (`--maxWorkers N` / `--maxWorkers=N` /
 * `--maxWorkers=P%`), which beats the config cap (localMaxWorkers, EW_VITEST_WORKERS), then Vitest's own cores - 1 (resolveWorkers).
 * @param {string[]} args process.argv.slice(2), the same flag shapes shouldQueueVitest parses
 * @param {Record<string, string | undefined>} env
 * @param {number} cores
 */
export function forcesSingleWorker(args, env, cores) {
  /** @type {string | undefined} */
  let cli
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') break
    if (a === '--no-file-parallelism') return true
    const [flag, inline] = a.split('=', 2)
    const value = (inline ?? args[i + 1] ?? '').trim()
    if ((flag === '--fileParallelism' || flag === '--file-parallelism') && value === 'false') return true
    if (flag === '--maxWorkers' || flag === '--max-workers') cli = value
  }
  const fromEnv = Number.parseInt(env.VITEST_MAX_WORKERS ?? '', 10)
  return resolveWorkers(fromEnv >= 1 ? fromEnv : cli, cores, env) === 1
}

/**
 * Local cap on vitest workers: about half the cores, so a test run leaves room
 * for the other sessions. `undefined` on CI (unchanged: checks.yml passes
 * --maxWorkers itself). `EW_VITEST_WORKERS` (a positive integer) overrides.
 * @param {Record<string, string | undefined>} env
 * @param {number} cores
 * @returns {number | undefined}
 */
export function localMaxWorkers(env, cores) {
  if (truthy(env.CI)) return undefined
  const raw = env.EW_VITEST_WORKERS
  if (raw !== undefined && /^\d+$/.test(raw.trim()) && Number.parseInt(raw, 10) >= 1) {
    return Number.parseInt(raw, 10)
  }
  return Math.max(2, Math.floor(cores / 2))
}

/**
 * Vitest's resolved `maxWorkers` (a number, a numeric string or a "50%" string)
 * as a worker count, falling back to the local cap.
 * @param {unknown} value
 * @param {number} cores
 * @param {Record<string, string | undefined>} env
 */
export function resolveWorkers(value, cores, env) {
  if (typeof value === 'number' && value >= 1) return Math.floor(value)
  if (typeof value === 'string') {
    // Vitest's own rounding (getWorkersCountByPercentage): truncate the percent (parseInt), round to nearest, clamp to 1..cores.
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(value.trim())
    if (pct) return Math.max(1, Math.min(cores, Math.round((Number.parseInt(pct[1], 10) / 100) * cores)))
    if (/^\d+$/.test(value.trim()) && Number(value) >= 1) return Number(value)
  }
  return localMaxWorkers(env, cores) ?? Math.max(1, cores - 1)
}
