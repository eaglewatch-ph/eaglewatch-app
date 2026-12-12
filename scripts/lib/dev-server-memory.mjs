// scripts/lib/dev-server-memory.mjs
//
// Count the e2e dev server's memory-threshold restarts and summarise the
// runner's memory, so a restart is a visible number instead of a flaky test.
//
// WHY THIS EXISTS. The Playwright jobs (e2e.yml, tap-target-measure.yml) boot
// `npm run dev` (next dev). Next 15.5's dev server checks its heap after EVERY
// request (next/dist/server/lib/start-server.js) and, when used heap passes 80%
// of the limit, logs
//
//     ⚠ Server is approaching the used memory threshold, restarting...
//
// and exits so its parent can fork a fresh one. Every other in-flight request
// dies with it and the new process cold-compiles each route again. On the CI
// runner that happened 4–5 times per e2e run, and each restart that landed
// inside a test's first attempt sank it (run 37294070120, 2026-10-06: 3 of 5
// restarts lined up with 3 flaky first attempts). With no NODE_OPTIONS, next
// dev gives its server half the machine's RAM as heap (next/dist/cli/next-dev.js),
// which on the runner is too little for the whole suite's routes.
//
// INPUTS.
//   • The Playwright step's combined output. Next's warning arrives prefixed
//     `[WebServer] ` and wrapped in ANSI colour codes.
//   • A sampler log (scripts/sample-memory.sh), one line every few seconds:
//
//         t=08:26:03 mem_total_kb=8123456 mem_avail_kb=2345678 swap_total_kb=4194300 swap_free_kb=4194300 next_rss_kb=2100000

/** Next's restart warning (stable text since Next 13.4's memory restarts). */
export const RESTART_PATTERN = /Server is approaching the used memory threshold, restarting/g

/** Warn when the runner's free RAM ever drops below this share of total. */
export const LOW_MEMORY_RATIO = 0.1

/**
 * How many times next dev restarted itself over the memory threshold.
 * @param {string} log
 */
export function countRestarts(log) {
  return (log.match(RESTART_PATTERN) ?? []).length
}

/**
 * The --max-old-space-size value from NODE_OPTIONS, in MB; null when unset.
 * @param {string | undefined} nodeOptions
 * @returns {number | null}
 */
export function heapLimitMB(nodeOptions) {
  const m = /--max-old-space-size=(\d+)/.exec(nodeOptions ?? '')
  return m ? Number(m[1]) : null
}

/**
 * @typedef {{ samples: number, totalMB: number | null, minAvailMB: number | null,
 *   peakSwapMB: number | null, peakNextRssMB: number | null }} MemoryStats
 */

/**
 * Fold the sampler log into peaks. Lines that do not parse are skipped, so a
 * sampler killed mid-write cannot break the report.
 * @param {string} log
 * @returns {MemoryStats}
 */
export function parseSamples(log) {
  /** @type {MemoryStats} */
  const stats = { samples: 0, totalMB: null, minAvailMB: null, peakSwapMB: null, peakNextRssMB: null }
  /** @param {number} kb */
  const mb = (kb) => Math.round(kb / 1024)
  for (const line of log.split('\n')) {
    /** @type {Record<string, number>} */
    const f = {}
    for (const m of line.matchAll(/(\w+)=(\d+)/g)) f[m[1]] = Number(m[2])
    if (f.mem_total_kb === undefined || f.mem_avail_kb === undefined) continue
    stats.samples += 1
    stats.totalMB = mb(f.mem_total_kb)
    const avail = mb(f.mem_avail_kb)
    stats.minAvailMB = stats.minAvailMB === null ? avail : Math.min(stats.minAvailMB, avail)
    if (f.swap_total_kb !== undefined && f.swap_free_kb !== undefined) {
      const swap = mb(f.swap_total_kb - f.swap_free_kb)
      stats.peakSwapMB = Math.max(stats.peakSwapMB ?? 0, swap)
    }
    if (f.next_rss_kb !== undefined) {
      stats.peakNextRssMB = Math.max(stats.peakNextRssMB ?? 0, mb(f.next_rss_kb))
    }
  }
  return stats
}

/**
 * @typedef {{ level: 'ok' | 'warning', title: string, message: string, summary: string }} DevServerVerdict
 */

/**
 * `server` is which server Playwright booted: 'dev' (next dev, the default — local
 * runs and the WebKit tap-target workflows) or 'start' (next start on a
 * production build — e2e.yml sets E2E_SERVER=start). Only next dev has the
 * "half the runner's RAM" default heap, so a production run shows a heap part
 * only when NODE_OPTIONS sets one.
 * @param {{ log: string, samples?: string, nodeOptions?: string, lowMemoryRatio?: number, server?: 'dev' | 'start' }} input
 * @returns {DevServerVerdict}
 */
export function devServerVerdict({ log, samples = '', nodeOptions, lowMemoryRatio = LOW_MEMORY_RATIO, server = 'dev' }) {
  const prod = server === 'start'
  const restarts = countRestarts(log)
  const limit = heapLimitMB(nodeOptions)
  const limitText =
    limit !== null ? `a ${limit} MB heap` : prod ? "Node's default heap" : "next dev's default heap (half the runner's RAM)"
  const s = parseSamples(samples)

  const parts = [`${restarts} memory restart${restarts === 1 ? '' : 's'}`]
  if (limit !== null) parts.push(`heap limit ${limit} MB`)
  else if (!prod) parts.push('default heap')
  if (s.peakNextRssMB !== null) parts.push(`peak next-server RSS ${s.peakNextRssMB} MB`)
  if (s.minAvailMB !== null && s.totalMB !== null) parts.push(`min free RAM ${s.minAvailMB} of ${s.totalMB} MB`)
  if (s.peakSwapMB !== null) parts.push(`peak swap ${s.peakSwapMB} MB`)
  const line = `${prod ? 'app server (next start)' : 'dev server'}: ${parts.join(' · ')}`

  if (restarts > 0) {
    return {
      level: 'warning',
      title: `e2e ${prod ? 'app' : 'dev'} server restarted`,
      message:
        `${prod ? 'next start' : 'next dev'} restarted ${restarts} time${restarts === 1 ? '' : 's'} with ${limitText}: its heap passed 80% ` +
        `of the limit, so it exited and every in-flight request died. A test that failed its first ` +
        `attempt near a "[WebServer] ⚠ Server is approaching the used memory threshold" line is a ` +
        `restart casualty, not a regression. Raise --max-old-space-size in the workflow (mind the ` +
        `runner's RAM — see the min free RAM in the job summary).`,
      summary: `${line} ⚠️`,
    }
  }
  if (s.minAvailMB !== null && s.totalMB !== null && s.minAvailMB < s.totalMB * lowMemoryRatio) {
    return {
      level: 'warning',
      title: 'e2e runner low on memory',
      message:
        `Free RAM fell to ${s.minAvailMB} MB of ${s.totalMB} MB (below ${Math.round(lowMemoryRatio * 100)}%)` +
        `${s.peakSwapMB ? `, ${s.peakSwapMB} MB swapped` : ''}. The ${prod ? 'app' : 'dev'} server shares the runner with ` +
        `Supabase and the browser; a heap limit too large for the runner trades restarts for swapping.`,
      summary: `${line} ⚠️`,
    }
  }
  return { level: 'ok', title: `e2e ${prod ? 'app' : 'dev'} server`, message: `${line}.`, summary: line }
}

/**
 * A GitHub Actions workflow command for the verdict ('' for ok).
 * @param {DevServerVerdict} v
 */
export function annotation(v) {
  if (v.level === 'ok') return ''
  /** @param {string} s */
  const esc = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
  /** @param {string} s */
  const escProp = (s) => esc(s).replace(/:/g, '%3A').replace(/,/g, '%2C')
  return `::${v.level} title=${escProp(v.title)}::${esc(v.message)}`
}
