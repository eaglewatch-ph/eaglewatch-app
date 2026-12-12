// scripts/lib/tsc-memory.mjs
//
// Read how much heap `tsc --noEmit` used in CI and say so BEFORE it runs out.
//
// WHY THIS EXISTS. The type-check runs as one tsc program over the whole repo, and
// the program only grows. Its heap limit (NODE_OPTIONS in checks.yml) was set to
// 4096 when peak use was ~2.7GB; a month later use had crept to ~4.5GB with no
// signal at all, until two PRs OOMed in one afternoon (2026-10-05, run
// 37293914087) and passed only on retry. An OOM reads like a crash, not a type
// error, so each one costs a log excavation. This turns the slow creep into a
// visible number on every run and a warning while there is still headroom.
//
// #2992 (TS 7): the compiler is now a Go program with no V8 heap, so the report also reads the step's `/usr/bin/time -v` output
// (peak RSS) and the runner's MemAvailable before the run, and its ladder never calls a run with no telemetry healthy.
//
// INPUT. The step's combined stdout+stderr from `tsc --noEmit --diagnostics`,
// whose tail carries
//
//     Memory used:    3014066K
//
// (KiB). A run that dies of heap exhaustion never prints that line; node prints
// `FATAL ERROR: … JavaScript heap out of memory` and exits 134 instead.

/** Warn once use passes this share of the heap limit. */
export const WARN_RATIO = 0.8

/**
 * Heap used, in MB, from tsc's `--diagnostics` output; null when absent.
 * @param {string} log
 * @returns {number | null}
 */
export function parseMemoryUsedMB(log) {
  const m = /^\s*Memory used:\s+(\d+)K\s*$/m.exec(log)
  return m ? Math.round(Number(m[1]) / 1024) : null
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
 * @param {string} log
 * @param {number} exitCode
 */
export function isHeapOOM(log, exitCode) {
  return exitCode === 134 || /JavaScript heap out of memory/.test(log)
}

/**
 * Telemetry the CI step collects around the compiler (#2992): the peak RSS of the process from `/usr/bin/time -v`, and the runner's
 * MemAvailable just before it started. The compiler's own "Memory used" sits 17-25% BELOW the real peak RSS on TS 7, so a healthy-looking
 * diagnostic percentage can hide a run close to the machine's limit.
 * @typedef {{ peakRssKb: number | null, wallSec: number | null, cpuPercent: number | null }} TimeV
 */

/**
 * Peak RSS, wall time and CPU share from the tail of `/usr/bin/time -v`; null fields when a line is absent.
 * @param {string} text
 * @returns {TimeV}
 */
export function parseTimeV(text) {
  const rss = /Maximum resident set size \(kbytes\):\s*(\d+)/.exec(text)
  const cpu = /Percent of CPU this job got:\s*(\d+)%/.exec(text)
  const wall = /Elapsed \(wall clock\) time \(h:mm:ss or m:ss\):\s*(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)/.exec(text)
  return {
    peakRssKb: rss ? Number(rss[1]) : null,
    cpuPercent: cpu ? Number(cpu[1]) : null,
    wallSec: wall ? Number(wall[1] ?? 0) * 3600 + Number(wall[2]) * 60 + Number(wall[3]) : null,
  }
}

/**
 * MemAvailable in KiB from a /proc/meminfo line (`MemAvailable:    7123456 kB`); null when absent.
 * @param {string} text
 * @returns {number | null}
 */
export function parseMemAvailableKb(text) {
  const m = /^MemAvailable:\s+(\d+)\s*kB/m.exec(text)
  return m ? Number(m[1]) : null
}

/** TS 7 warns when the runner had less than this much memory left at the compiler's peak (1,500 MB, the headroom bar chosen with the 2026-12-11 runner measurement). */
export const MIN_HEADROOM_MB = 1500

/** @param {string} log */
const hasDiagnosticsSummary = (log) => /^\s*Memory used:\s+\d+K\s*$/m.test(log) || /^\s*Total time:\s/m.test(log)
/** @param {string} log */
const hasTypeErrors = (log) => /error TS\d+:/.test(log)

/**
 * @typedef {{ level: 'ok' | 'warning' | 'error', title: string, message: string, summary: string }} MemoryVerdict
 */

/**
 * The verdict LADDER (the compiler's exit status stays authoritative; this only reports):
 *  1. heap OOM text or exit 134 -> error.
 *  2. exit 137 -> error "killed by SIGKILL: out-of-memory SUSPECT", whatever the log says.
 *  3. exit != 0 with no `error TS` line and no diagnostics summary -> warning "unknown, possibly killed" (npm can turn a signal into exit 1).
 *  4. exit 0 with no telemetry at all -> warning, NEVER ok (a killed or silent run must not look healthy).
 *  5. ts7 with telemetry: headroom = MemAvailable at start - peak RSS (an ESTIMATE, not a pass verdict); warning below MIN_HEADROOM_MB.
 *  6. ts5 (and ts7 without RSS): the heap-percentage logic (80% of the NODE_OPTIONS limit), RSS added to the summary.
 * A type-error failure (`error TS` lines plus a summary) is NOT flagged killed.
 * @param {{
 *   log: string, exitCode: number, nodeOptions?: string, warnRatio?: number,
 *   compiler?: 'ts5' | 'ts7', telemetry?: { peakRssKb: number | null, memAvailableAtStartKb: number | null, wallSec?: number | null } | null,
 * }} input
 * @returns {MemoryVerdict}
 */
export function memoryVerdict({ log, exitCode, nodeOptions, warnRatio = WARN_RATIO, compiler = 'ts5', telemetry = null }) {
  const name = compiler === 'ts7' ? 'tsc (TS 7)' : 'tsc'
  const limit = heapLimitMB(nodeOptions)
  const limitText = limit === null ? 'the default heap' : `${limit} MB`
  if (isHeapOOM(log, exitCode)) {
    return {
      level: 'error',
      title: `${name} ran out of heap`,
      message:
        `${name} exhausted ${limitText} (exit ${exitCode}). This is NOT a type error: the type-check ` +
        `program outgrew its heap. Re-measure with \`npx tsc --noEmit --extendedDiagnostics\` ` +
        `("Memory used") and raise --max-old-space-size in .github/workflows/checks.yml.`,
      summary: `tsc heap: **out of memory** at ${limitText} (exit ${exitCode})`,
    }
  }
  if (exitCode === 137) {
    return {
      level: 'error',
      title: `${name} was killed (SIGKILL)`,
      message:
        `${name} exited 137: killed by SIGKILL, an out-of-memory SUSPECT (not confirmed; look at \`dmesg\` on the runner). ` +
        'This is NOT a type error: the type-check program no longer fits the runner.',
      summary: `${name}: **killed by SIGKILL (exit 137), out-of-memory suspect**`,
    }
  }
  const used = parseMemoryUsedMB(log)
  const rssMb = telemetry?.peakRssKb != null ? Math.round(telemetry.peakRssKb / 1024) : null
  if (exitCode !== 0 && !hasTypeErrors(log) && !hasDiagnosticsSummary(log)) {
    return {
      level: 'warning',
      title: `${name} stopped without a result`,
      message: `${name} exited ${exitCode} with no type error and no diagnostics summary: unknown, possibly killed (out of memory). Check the step log and the runner's dmesg.`,
      summary: `${name}: exit ${exitCode} with no result, possibly killed ⚠️`,
    }
  }
  if (exitCode === 0 && used === null && rssMb === null) {
    return {
      level: 'warning',
      title: `${name} memory unknown`,
      message: `${name} passed but printed no "Memory used" line and no RSS telemetry: unknown (possibly killed or telemetry missing), so no headroom can be reported.`,
      summary: `${name}: memory not reported ⚠️`,
    }
  }
  if (compiler === 'ts7' && rssMb !== null) {
    const startMb = telemetry?.memAvailableAtStartKb != null ? Math.round(telemetry.memAvailableAtStartKb / 1024) : null
    const wall = telemetry?.wallSec != null ? `, ${Math.round(telemetry.wallSec)} s` : ''
    const usedText = used === null ? '' : ` (compiler's own count ${used} MB)`
    if (startMb === null) {
      return { level: 'ok', title: name, message: `${name} peak RSS ${rssMb} MB${usedText}; MemAvailable at start unknown, no headroom estimate.`, summary: `${name}: peak RSS ${rssMb} MB${wall}` }
    }
    const headroom = startMb - rssMb
    const text = `peak RSS ${rssMb} MB, MemAvailable at start ${startMb} MB, estimated headroom ${headroom} MB (an estimate, not a pass verdict)${wall}`
    if (headroom < MIN_HEADROOM_MB) {
      return {
        level: 'warning',
        title: `${name} runner headroom low`,
        message:
          `${name}: ${text}; warn below ${MIN_HEADROOM_MB} MB. The type-check is close to the runner's memory: it will start being killed. ` +
          'Split the program (a 3-way split of the project) or move to a bigger runner; do not keep raising limits.',
        summary: `${name}: ${text} ⚠️`,
      }
    }
    return { level: 'ok', title: name, message: `${name}: ${text}.`, summary: `${name}: ${text}` }
  }
  if (compiler === 'ts7' && used !== null) {
    // No RSS telemetry (GNU time absent or unparseable): TS 7 has no V8 heap, so the TS 5.9 heap-percentage maths and its
    // --max-old-space-size advice do not apply; report the compiler's own count and say the runner headroom is unknown.
    return {
      level: 'warning',
      title: `${name} runner headroom unknown`,
      message: `${name}: compiler's own count ${used} MB; no peak-RSS telemetry (/usr/bin/time -v missing or unreadable), so the runner headroom is unknown. The compiler's count sits 17-25% below the real peak.`,
      summary: `${name}: compiler's own count ${used} MB, runner headroom unknown ⚠️`,
    }
  }
  if (used === null) {
    // a type-error failure with no diagnostics line: nothing to say about memory
    return { level: 'ok', title: 'tsc heap', message: 'tsc printed no "Memory used" line; nothing to report.', summary: 'tsc heap: not reported' }
  }
  const rssText = rssMb === null ? '' : `, peak RSS ${rssMb} MB`
  if (limit === null) {
    return {
      level: 'ok',
      title: 'tsc heap',
      message: `${name} used ${used} MB (no --max-old-space-size set).`,
      summary: `tsc heap: ${used} MB used (no explicit limit)${rssText}`,
    }
  }
  const pct = Math.round((used / limit) * 100)
  const summary = `tsc heap: ${used} MB of ${limit} MB (${pct}%)${rssText}`
  if (used >= limit * warnRatio) {
    return {
      level: 'warning',
      title: 'tsc heap nearly full',
      message:
        `tsc used ${used} MB of its ${limit} MB heap (${pct}%, warn at ${Math.round(warnRatio * 100)}%). ` +
        `It will start OOMing soon. Raise --max-old-space-size in .github/workflows/checks.yml ` +
        `(mind the runner's RAM) or shrink the program (e.g. per-API packages instead of umbrella SDKs).`,
      summary: `${summary} ⚠️`,
    }
  }
  return { level: 'ok', title: 'tsc heap', message: `tsc used ${used} MB of ${limit} MB (${pct}%).`, summary }
}

/**
 * A GitHub Actions workflow command for the verdict ('' for ok).
 * @param {MemoryVerdict} v
 */
export function annotation(v) {
  if (v.level === 'ok') return ''
  /** @param {string} s */
  const esc = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
  /** @param {string} s */
  const escProp = (s) => esc(s).replace(/:/g, '%3A').replace(/,/g, '%2C')
  return `::${v.level} title=${escProp(v.title)}::${esc(v.message)}`
}

/**
 * Classify one TS 5.9 PARITY SAMPLE (the temporary nightly step, #2992) that ran after TS 7 passed on the SAME commit.
 * Only a TS 5.9 type error with `error TS` lines is a MISMATCH (a diagnostic TS 7 missed); an install problem, a kill, an OOM or a
 * run with no result is never one. `not-completed:oom` means the TS 5.9 rollback no longer fits its heap.
 * @param {{ log: string, exitCode: number, versionOk: boolean }} o
 * @returns {{ marker: string, fail: boolean, warn: string | null }}
 */
export function classifyParity({ log, exitCode, versionOk }) {
  if (!versionOk) return { marker: 'TS5-PARITY not-completed:install', fail: false, warn: 'TS 5.9 parity sample: node_modules/typescript is not 5.9.x or its launcher failed' }
  // A clean sample needs the diagnostics summary the step asks for: an empty log with exit 0 is no evidence the compiler ran.
  // 124 = `timeout` ended the run (the step's own time budget): a slow runner is an incomplete sample, never a mismatch.
  if (exitCode === 124) return { marker: 'TS5-PARITY not-completed:timeout', fail: false, warn: 'TS 5.9 parity sample hit its time limit (exit 124): not counted as a completed sample' }
  if (exitCode === 0) {
    if (!hasDiagnosticsSummary(log)) return { marker: 'TS5-PARITY not-completed:other', fail: false, warn: 'TS 5.9 parity sample exited 0 but printed no diagnostics summary: not counted as a completed sample' }
    return { marker: 'TS5-PARITY completed:clean', fail: false, warn: null }
  }
  if (isHeapOOM(log, exitCode) || exitCode === 137 || (!hasTypeErrors(log) && !hasDiagnosticsSummary(log))) {
    return { marker: 'TS5-PARITY not-completed:oom', fail: false, warn: 'TS 5.9 fallback no longer fits: the parity sample ran out of memory or was killed (exit ' + exitCode + '). The rollback compiler is not usable as-is; the next lever is splitting the program, not a bigger heap.' }
  }
  if ((exitCode === 1 || exitCode === 2) && hasTypeErrors(log)) return { marker: 'TS5-PARITY completed:MISMATCH', fail: true, warn: 'TS 5.9 reports type errors on a commit where TS 7 passed: a diagnostic TS 7 missed' }
  return { marker: 'TS5-PARITY not-completed:other', fail: false, warn: `TS 5.9 parity sample ended with exit ${exitCode} and no usable result` }
}
