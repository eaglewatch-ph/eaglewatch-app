// scripts/lib/heavy-benchmark.mjs
//
// Pure helpers for scripts/heavy-benchmark.mjs, which measures the real peak
// memory / cores of each heavy local check (tsc, eslint, next build, a full
// vitest run) when it runs ALONE on a quiet machine, so the reservations in
// `costFor` (heavy-slots.mjs) can be tuned from data. No I/O here: the CLI owns
// spawning, sampling and printing.
//
// CAVEAT. `ps %cpu` on macOS is a decaying average over the process's recent
// life, not an instantaneous reading, so `peakCores` is a smoothed peak and
// `avgCores` (the mean over the run) is the steadier number. RSS counts shared
// pages once per process, so a worker tree slightly over-states real memory;
// that errs on the safe side for a reservation.

import { costFor } from './heavy-slots.mjs'

/** @typedef {{ pid: number, ppid: number, rssKb: number, pcpu: number }} PsRow */
/** @typedef {{ t: number, memMb: number, cores: number, procs: number, failed?: boolean }} Sample */
/**
 * `samples` counts every sample taken, `failedSamples` those where `ps` failed or the
 * root was missing while the check still ran. `incomplete` is true when any failed or
 * none were taken: such a measurement must never feed a suggested cost.
 * @typedef {{ peakMemMb: number, peakCores: number, avgCores: number, wallMs: number, samples: number, failedSamples: number, incomplete: boolean }} Summary
 */

/** The `ps` invocation the CLI samples with; parsePs expects exactly this column order. */
export const PS_ARGS = ['-A', '-o', 'pid=,ppid=,rss=,pcpu=']

/**
 * Parse `ps -A -o pid=,ppid=,rss=,pcpu=` output. Blank or malformed lines
 * (wrong field count, non-numeric, negative) are skipped, never thrown on.
 * @param {string} text
 * @returns {PsRow[]}
 */
export function parsePs(text) {
  /** @type {PsRow[]} */
  const rows = []
  for (const line of String(text ?? '').split('\n')) {
    const f = line.trim().split(/\s+/)
    if (f.length !== 4) continue
    if (!/^\d+$/.test(f[0]) || !/^\d+$/.test(f[1]) || !/^\d+$/.test(f[2]) || !/^\d+(?:\.\d+)?$/.test(f[3])) continue
    rows.push({ pid: Number(f[0]), ppid: Number(f[1]), rssKb: Number(f[2]), pcpu: Number(f[3]) })
  }
  return rows
}

/**
 * The root process and all its descendants (children, grandchildren, ...). A
 * root that is not in the table yields [] (it already exited). Cycle-safe.
 * @param {PsRow[]} rows
 * @param {number} rootPid
 * @returns {PsRow[]}
 */
export function collectTree(rows, rootPid) {
  const byPid = new Map(rows.map((r) => [r.pid, r]))
  if (!byPid.has(rootPid)) return []
  /** @type {Map<number, number[]>} */
  const children = new Map()
  for (const r of rows) {
    if (r.pid === r.ppid) continue
    const list = children.get(r.ppid)
    if (list) list.push(r.pid)
    else children.set(r.ppid, [r.pid])
  }
  const seen = new Set([rootPid])
  const queue = [rootPid]
  while (queue.length) {
    const pid = /** @type {number} */ (queue.shift())
    for (const c of children.get(pid) ?? []) {
      if (seen.has(c)) continue
      seen.add(c)
      queue.push(c)
    }
  }
  return rows.filter((r) => seen.has(r.pid))
}

/**
 * One sample: total RSS (MB) and CPU (cores = %CPU / 100) of the tree under rootPid.
 * @param {PsRow[]} rows
 * @param {number} rootPid
 * @param {number} [t] ms timestamp to stamp on the sample
 * @returns {Sample}
 */
export function sampleTree(rows, rootPid, t = 0) {
  const tree = collectTree(rows, rootPid)
  let kb = 0
  let pcpu = 0
  for (const r of tree) {
    kb += r.rssKb
    pcpu += r.pcpu
  }
  return { t, memMb: kb / 1024, cores: pcpu / 100, procs: tree.length }
}

/**
 * A sample that could not be taken (`ps` failed, or the root vanished while the
 * check was still running). It is NOT a zero-resource reading: summarise counts it
 * as failed and flags the run incomplete.
 * @param {number} [t]
 * @returns {Sample}
 */
export function failedSample(t = 0) {
  return { t, memMb: 0, cores: 0, procs: 0, failed: true }
}

/**
 * Turn one `ps` result into a sample. `rows` is null when `ps` itself failed (error /
 * non-zero exit) and the sample is then a failed one. A root missing from the output
 * while the check is still `running` is also a failure; once the check has exited it
 * is expected, and no sample is taken (null) rather than a diluting zero one.
 * @param {PsRow[] | null} rows
 * @param {number} rootPid
 * @param {number} t
 * @param {{ running?: boolean }} [opts]
 * @returns {Sample | null}
 */
export function takeSample(rows, rootPid, t, { running = true } = {}) {
  if (rows === null) return failedSample(t)
  const s = sampleTree(rows, rootPid, t)
  if (s.procs === 0) return running ? failedSample(t) : null
  return s
}

/**
 * Reduce a run's samples to its headline numbers. `wallMs` defaults to the span
 * of the sample timestamps; pass the measured wall time when you have it.
 * @param {Sample[]} samples
 * @param {{ wallMs?: number }} [opts]
 * @returns {Summary}
 */
export function summarise(samples, opts = {}) {
  const failedSamples = samples.filter((s) => s.failed).length
  const good = samples.filter((s) => !s.failed)
  const incomplete = samples.length === 0 || failedSamples > 0
  if (good.length === 0) return { peakMemMb: 0, peakCores: 0, avgCores: 0, wallMs: opts.wallMs ?? 0, samples: samples.length, failedSamples, incomplete }
  let peakMemMb = 0
  let peakCores = 0
  let sumCores = 0
  for (const s of good) {
    if (s.memMb > peakMemMb) peakMemMb = s.memMb
    if (s.cores > peakCores) peakCores = s.cores
    sumCores += s.cores
  }
  const span = good[good.length - 1].t - good[0].t
  return { peakMemMb, peakCores, avgCores: sumCores / good.length, wallMs: opts.wallMs ?? span, samples: samples.length, failedSamples, incomplete }
}

/**
 * Combine several runs of the same check: worst peak, mean of the averages and
 * wall times (a single noisy run should not set the reservation by its average).
 * @param {(Omit<Summary, 'samples' | 'failedSamples' | 'incomplete'> & Partial<Summary>)[]} runs
 * @returns {Summary}
 */
export function aggregateRuns(runs) {
  if (runs.length === 0) return { peakMemMb: 0, peakCores: 0, avgCores: 0, wallMs: 0, samples: 0, failedSamples: 0, incomplete: true }
  const mean = (/** @type {number[]} */ xs) => xs.reduce((a, b) => a + b, 0) / xs.length
  return {
    peakMemMb: Math.max(...runs.map((r) => r.peakMemMb)),
    peakCores: Math.max(...runs.map((r) => r.peakCores)),
    avgCores: mean(runs.map((r) => r.avgCores)),
    wallMs: mean(runs.map((r) => r.wallMs)),
    samples: runs.reduce((a, r) => a + (r.samples ?? 0), 0),
    failedSamples: runs.reduce((a, r) => a + (r.failedSamples ?? 0), 0),
    incomplete: runs.some((r) => r.incomplete === true),
  }
}

/**
 * Why a measurement may not feed a suggestion, or null when it may.
 * @param {Partial<Summary> & { peakMemMb: number }} m
 * @returns {string | null}
 */
export function withheldReason(m) {
  if (m.samples === 0) return 'n/a: no samples taken'
  if (m.incomplete === true) return `n/a: ${m.failedSamples ?? 0} of ${m.samples ?? '?'} samples failed`
  if (!Number.isFinite(m.peakMemMb) || m.peakMemMb <= 0) return 'n/a: no memory measured'
  return null
}

/** @param {number} n @param {number} step */
const ceilTo = (n, step) => Math.ceil(n / step) * step

/**
 * Least-squares line through (workers, peakMemMb). Needs at least two distinct
 * worker counts; otherwise null. Intercept and slope are clamped at 0.
 * @param {{ workers: number, peakMemMb: number }[]} points
 * @returns {{ base: number, perWorker: number } | null}
 */
export function fitVitestMem(points) {
  const pts = points.filter((p) => Number.isFinite(p.workers) && Number.isFinite(p.peakMemMb))
  if (new Set(pts.map((p) => p.workers)).size < 2) return null
  const n = pts.length
  const mx = pts.reduce((a, p) => a + p.workers, 0) / n
  const my = pts.reduce((a, p) => a + p.peakMemMb, 0) / n
  let sxx = 0
  let sxy = 0
  for (const p of pts) {
    sxx += (p.workers - mx) ** 2
    sxy += (p.workers - mx) * (p.peakMemMb - my)
  }
  const perWorker = Math.max(0, sxy / sxx)
  const base = Math.max(0, my - perWorker * mx)
  return { base, perWorker }
}

/**
 * Suggested `costFor` value from a measurement, next to today's.
 *
 * tsc / eslint / build: `measured` is a Summary-like `{ peakMemMb, avgCores }`;
 * memMb = peak x headroom rounded UP to the next 250 MB, cores = max(1, round(avgCores)).
 *
 * vitest: `measured` is `{ peakMemMb, workers }[]`, one entry per worker count run.
 * With two or more distinct counts, base + perWorker come from a linear fit of peak
 * vs workers (each x headroom, rounded UP to 50 MB; base is then raised so every measured
 * run's peak x headroom is covered) and `memMb`/`cores` are the cost
 * at the LARGEST measured worker count (cores = workers + 1, as today). With only one
 * count there is no fit: memMb is peak x headroom rounded up to 250 and base /
 * perWorker are null.
 *
 * WITHHELD: when any input is incomplete (failed samples, none taken) or has no
 * positive peak, the result carries `withheld: 'n/a: ...'` and null memMb / cores
 * (and base / perWorker): a failed measurement must never become a 0 MB suggestion.
 * @param {'tsc' | 'tsc7' | 'eslint' | 'build' | 'vitest'} kind
 * @param {Partial<Summary> & { peakMemMb: number, avgCores?: number } | (Partial<Summary> & { peakMemMb: number, workers: number })[]} measured
 * @param {{ headroom?: number }} [opts]
 * @returns {{
 *   memMb: number | null, cores: number | null, workers?: number, base?: number | null, perWorker?: number | null,
 *   withheld?: string,
 *   current: { memMb: number, cores: number, base?: number, perWorker?: number },
 * }}
 */
export function suggestCost(kind, measured, { headroom = 1.15 } = {}) {
  if (kind === 'vitest') {
    const runs = /** @type {(Partial<Summary> & { peakMemMb: number, workers: number })[]} */ (Array.isArray(measured) ? measured : [])
    if (runs.length === 0) throw new Error('suggestCost(vitest): need at least one { peakMemMb, workers } run')
    const workers = Math.max(...runs.map((r) => Math.max(1, Math.floor(r.workers))))
    const one = costFor('vitest', 1)
    const perWorkerNow = costFor('vitest', 2).memMb - one.memMb
    const current = { ...costFor('vitest', workers), base: one.memMb - perWorkerNow, perWorker: perWorkerNow }
    const bad = runs.map((r) => withheldReason(r)).find((w) => w !== null)
    if (bad) return { memMb: null, cores: null, workers, base: null, perWorker: null, withheld: bad, current }
    const fit = fitVitestMem(runs)
    if (!fit) {
      const peak = Math.max(...runs.map((r) => r.peakMemMb))
      return { memMb: ceilTo(peak * headroom, 250), cores: workers + 1, workers, base: null, perWorker: null, current }
    }
    const perWorker = ceilTo(fit.perWorker * headroom, 50)
    // The fit (slope clamped at 0, line through the middle) can sit below a measured
    // peak. Raise base until every run's peak x headroom is covered; perWorker stays as fitted.
    const need = Math.max(...runs.map((r) => ceilTo(r.peakMemMb * headroom, 50) - perWorker * Math.max(1, Math.floor(r.workers))))
    const base = Math.max(ceilTo(fit.base * headroom, 50), ceilTo(need, 50))
    return { memMb: base + perWorker * workers, cores: workers + 1, workers, base, perWorker, current }
  }
  const m = /** @type {Partial<Summary> & { peakMemMb: number, avgCores?: number }} */ (measured)
  const bad = withheldReason(m)
  if (bad) return { memMb: null, cores: null, withheld: bad, current: costFor(kind) }
  return {
    memMb: ceilTo(m.peakMemMb * headroom, 250),
    cores: Math.max(1, Math.round(m.avgCores ?? 0)),
    current: costFor(kind),
  }
}

/**
 * Is the machine quiet enough for a clean solo measurement? Uses the 1-minute
 * load average against `cores x maxLoadPerCore`.
 * @param {{ loadavg: number[] | number, cores: number, maxLoadPerCore?: number }} o
 * @returns {{ ok: boolean, reason: string }}
 */
export function machineQuiet({ loadavg, cores, maxLoadPerCore = 0.25 }) {
  const load = Array.isArray(loadavg) ? loadavg[0] : loadavg
  if (!Number.isFinite(load) || !Number.isFinite(cores) || cores < 1) {
    return { ok: false, reason: 'cannot read the load average or core count' }
  }
  const limit = cores * maxLoadPerCore
  const l = load.toFixed(2)
  const lim = limit.toFixed(2)
  return load <= limit
    ? { ok: true, reason: `load ${l} <= ${lim} (${cores} cores x ${maxLoadPerCore})` }
    : { ok: false, reason: `load ${l} > ${lim} (${cores} cores x ${maxLoadPerCore})` }
}

/**
 * Wait until `check()` says quiet, polling every `pollMs`, giving up after
 * `timeoutMs`. Dependencies are injected so tests need no real clock.
 * @param {{
 *   check: () => { ok: boolean, reason: string },
 *   sleep: (ms: number) => Promise<void>,
 *   now: () => number,
 *   timeoutMs: number, pollMs?: number,
 *   onWait?: (reason: string, waitedMs: number) => void,
 *   isCancelled?: () => boolean,
 * }} o
 * @returns {Promise<{ ok: boolean, reason: string, waitedMs: number, cancelled?: boolean }>}
 */
export async function waitForQuiet({ check, sleep, now, timeoutMs, pollMs = 15_000, onWait, isCancelled }) {
  const start = now()
  for (;;) {
    if (isCancelled?.()) return { ok: false, reason: 'cancelled', waitedMs: now() - start, cancelled: true }
    const r = check()
    const waitedMs = now() - start
    if (r.ok) return { ok: true, reason: r.reason, waitedMs }
    if (waitedMs >= timeoutMs) return { ok: false, reason: r.reason, waitedMs }
    onWait?.(r.reason, waitedMs)
    await sleep(pollMs)
  }
}

/**
 * Cancellation for the benchmark run. SIGINT / SIGTERM / SIGHUP call `cancel(n)`:
 * the running check's group gets SIGTERM, then SIGKILL after `termGraceMs`. Each
 * kill is bound to the group id it was started for (never a shared "current" value
 * that a later launch could overwrite). Once cancelled, nothing may launch or write
 * results; the process leaves with 128 + n as soon as the group is gone (`groupGone`)
 * or after the SIGKILL fallback. A second signal SIGKILLs at once and leaves.
 * Everything with a side effect is injected so tests need no real processes or clocks.
 * @param {{
 *   kill: (groupId: number, sig: 'SIGTERM' | 'SIGKILL') => void,
 *   exit: (code: number) => void,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (handle: unknown) => void,
 *   termGraceMs?: number,
 * }} o
 */
export function createRunController({ kill, exit, setTimer = setTimeout, clearTimer = (h) => clearTimeout(/** @type {any} */ (h)), termGraceMs = 3000 }) {
  /** @type {number | null} */
  let current = null
  let cancelled = false
  let exitCode = 0
  /** @type {number | null} */
  let cancelGroup = null
  /** @type {unknown} */
  let killTimer = null
  const finish = () => {
    if (killTimer !== null) clearTimer(killTimer)
    killTimer = null
    exit(exitCode)
  }
  return {
    get cancelled() { return cancelled },
    get exitCode() { return exitCode },
    /** Throws once cancelled: call before spawning anything. */
    assertCanLaunch() {
      if (cancelled) throw new Error('cancelled: not launching another check')
    },
    /** @param {number} groupId */
    track(groupId) { current = groupId },
    /** The run for `groupId` is over and its stragglers are killed. */
    groupGone(/** @type {number} */ groupId) {
      if (current === groupId) current = null
      if (cancelled && cancelGroup === groupId) finish()
    },
    /** @param {number} signalNo */
    cancel(signalNo) {
      exitCode = 128 + signalNo
      if (cancelled) { // second signal: no more grace
        if (cancelGroup !== null) kill(cancelGroup, 'SIGKILL')
        finish()
        return
      }
      cancelled = true
      const gid = current
      if (gid === null) { finish(); return }
      cancelGroup = gid
      kill(gid, 'SIGTERM')
      killTimer = setTimer(() => {
        killTimer = null
        kill(gid, 'SIGKILL')
        finish()
      }, termGraceMs)
    },
  }
}

/**
 * Run `doStep` over `steps` in order, stopping for good once the controller is
 * cancelled (checked before every launch and again after each step).
 * @template T
 * @param {T[]} steps
 * @param {{ readonly cancelled: boolean }} controller
 * @param {(step: T) => Promise<void>} doStep
 * @returns {Promise<{ cancelled: boolean }>}
 */
export async function runSteps(steps, controller, doStep) {
  for (const step of steps) {
    if (controller.cancelled) return { cancelled: true }
    await doStep(step)
    if (controller.cancelled) return { cancelled: true }
  }
  return { cancelled: controller.cancelled }
}
