// scripts/lib/playwright-flaky.mjs
//
// Pull the FLAKY list out of a GitHub Actions log for the Playwright suite.
//
// WHY THIS EXISTS. playwright.config.ts sets `retries: 2` in CI, so a spec that
// fails two attempts out of three is reported "flaky" and the run's conclusion is
// SUCCESS. Nothing in `gh pr checks` can see that. It is not a harmless wobble:
// e2e/uir-stats.spec.ts:43 was in the `5 flaky` list of run 34079321145 — the very
// run that gated its own merge in #1048 — and then hard-failed on every nightly
// afterwards. The defect (a client-only URL param routed through router.push on a
// force-dynamic page) was there from the first commit; the retry hid it for three
// days and cost a full log excavation to find.
//
// HOW PLAYWRIGHT PRINTS IT — and the trap. `--log-failed` and the console reporter
// both print failures and flakes INTERLEAVED and numbered `1) … 5)`, which reads as
// five failures. The split exists ONLY in the tail summary, as a `N failed` block
// and a separate `N flaky` block, each followed by its own indented test list. Parse
// THAT. (Getting this wrong once produced a memory note blaming the wrong tests.)
//
// The tail looks like this, with every line carrying the Actions log prefix
// `<job>\t<step>\t<ISO timestamp> ` and possibly ANSI colour:
//
//     2 failed
//       [chromium] › e2e/a.spec.ts:1:1 › … › …
//       [chromium] › e2e/b.spec.ts:2:2 › … › …
//     3 flaky
//       [chromium] › e2e/c.spec.ts:3:3 › … › …
//     5 skipped
//     67 passed (23.9m)

/** Strip the Actions log prefix (`job\tstep\t2026-09-09T20:45:55.5141880Z `) and ANSI. */
export function stripLogLine(line) {
  return line
    .replace(/^[^\t]*\t[^\t]*\t\S+Z /, '')
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\r$/, '')
}

const COUNT_RE = /^(\d+)\s+(failed|flaky|passed|skipped|interrupted|did not run)\b/
/** A test line in a summary block: `[project] › file.spec.ts:LINE:COL › …`. */
const TEST_RE = /^\[[^\]]+\]\s*›\s*\S+\.spec\.ts:\d+:\d+/

/** The job column of an Actions log line (`<job>\t<step>\t<ISO timestamp> …`); '' for an unprefixed (local) line. */
const jobOf = (raw) => (/^([^\t]*)\t[^\t]*\t\S+Z /.exec(raw) ?? [])[1] ?? ''

/**
 * Returns { failed: string[], flaky: string[] } from a full run log.
 *
 * The log is read PER JOB (the Actions prefix names it): the suite runs as parallel `--shard` jobs, each printing its own
 * tail summary, so one global "last header" would keep only the last shard's flakes. Within one job it reads the LAST
 * `N flaky` / `N failed` header — a re-run would otherwise let an earlier block win — and takes the indented test lines that
 * follow it, stopping at the next count header. A header whose count is 0, or that is followed by no test lines, yields
 * an empty list rather than a wrong one. The jobs' lists are joined in the order the jobs first appear.
 */
export function parseFlakyTests(logText) {
  const byJob = new Map()
  for (const raw of String(logText).split('\n')) {
    const job = jobOf(raw)
    if (!byJob.has(job)) byJob.set(job, [])
    byJob.get(job).push(stripLogLine(raw))
  }
  /** @type {{ failed: string[], flaky: string[] }} */
  const out = { failed: [], flaky: [] }
  for (const lines of byJob.values()) {
    const one = parseOneJob(lines)
    out.failed.push(...one.failed)
    out.flaky.push(...one.flaky)
  }
  return out
}

/** @param {string[]} lines one job's log lines, prefix already stripped */
function parseOneJob(lines) {
  /** @type {{ failed: string[], flaky: string[] }} */
  const out = { failed: [], flaky: [] }
  for (const bucket of ['failed', 'flaky']) {
    // Last header wins.
    let header = -1
    for (let i = 0; i < lines.length; i++) {
      const m = COUNT_RE.exec(lines[i].trim())
      if (m && m[2] === bucket) header = i
    }
    if (header === -1) continue
    const declared = Number(COUNT_RE.exec(lines[header].trim())[1])
    if (declared === 0) continue
    // Two independent stops, because either one alone has been enough to mis-read a
    // log: take at most `declared` entries (the header is the authority on how many
    // this block has), and stop at the first line that is not a test line anyway.
    // The count bound is what stops a block from running on into whatever follows if
    // the shape ever changes; the shape check is what stops a short block from
    // borrowing lines it never had.
    const found = []
    for (let i = header + 1; i < lines.length && found.length < declared; i++) {
      const t = lines[i].trim()
      if (!t) continue
      if (!TEST_RE.test(t)) break
      // Playwright pads some entries with a run of box-drawing dashes.
      found.push(t.replace(/\s*[─-]{3,}\s*$/, '').trim())
    }
    out[bucket] = found
  }
  return out
}
