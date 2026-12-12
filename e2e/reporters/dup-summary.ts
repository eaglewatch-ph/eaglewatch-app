// Playwright reporter for the dup-window probe (e2e/fixtures/test.ts). Registered in playwright.config.ts AND
// e2e/smoke/playwright.smoke.config.ts.
//
// It does two jobs:
//   1. Summary — counts the probe's events over EVERY attempt (retries included: a run that ends green after a
//      retry may still have had a dup window) and, in onEnd, writes one line to $GITHUB_STEP_SUMMARY (when set)
//      plus an offenders table capped at 20 rows; the same line goes to stdout.
//   2. Adoption check — the fixture annotates every attempt it instruments with `dup-probe`. Any attempt that
//      ran (passed / failed / timedOut / interrupted) without that annotation did not go through
//      e2e/fixtures/test.ts, so the run is failed from onEnd, naming the tests. (The static counterpart is
//      `npm run lint:e2e-fixture`.) Dup windows never fail the run from here; the fixture fails the attempt itself (see its header).
//
// The pure counting / formatting logic lives in dup-summary-core.ts (unit-tested under Vitest).
import { appendFileSync } from 'node:fs'
import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter'
import {
  PROBE_ANNOTATION,
  PROBE_ATTACHMENT,
  formatOffendersTable,
  formatSummaryLine,
  runShouldFail,
  summarize,
  unmarkedTests,
  type Attempt,
  type DupProbeEvent,
} from './dup-summary-core'

function readEvents(result: TestResult): DupProbeEvent[] {
  const events: DupProbeEvent[] = []
  for (const att of result.attachments) {
    if (att.name !== PROBE_ATTACHMENT || !att.body) continue
    try {
      const parsed = JSON.parse(att.body.toString('utf8'))
      if (Array.isArray(parsed)) events.push(...(parsed as DupProbeEvent[]))
    } catch {
      // a malformed attachment must not take the reporter down; the attempt still counts as marked
    }
  }
  return events
}

export default class DupSummaryReporter implements Reporter {
  private attempts: Attempt[] = []

  printsToStdio(): boolean {
    return true
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    // result.annotations is per attempt; test.annotations is the fallback for older reporters' shape
    const annotations = result.annotations ?? test.annotations
    this.attempts.push({
      title: test.titlePath().filter(Boolean).slice(1).join(' › '),
      retry: result.retry,
      status: result.status,
      hasMarker: annotations.some((a) => a.type === PROBE_ANNOTATION),
      events: readEvents(result),
    })
  }

  async onEnd(_result: FullResult): Promise<{ status?: FullResult['status'] } | undefined> {
    if (this.attempts.length === 0) return undefined
    const summary = summarize(this.attempts)
    const line = formatSummaryLine(summary)
    const table = formatOffendersTable(summary)
    const unmarked = unmarkedTests(this.attempts)

    console.log(`\n${line}`)
    if (table) console.log(table)

    const file = process.env.GITHUB_STEP_SUMMARY
    if (file) {
      try {
        let md = `${line}\n`
        if (table) md += `\n${table}\n`
        if (unmarked.length) {
          md += `\n**Not instrumented (no \`dup-probe\` annotation — import \`test\` from \`e2e/fixtures/test.ts\`):**\n${unmarked.map((t) => `- ${t}`).join('\n')}\n`
        }
        appendFileSync(file, `${md}\n`)
      } catch (err) {
        console.error('dup-summary: could not write $GITHUB_STEP_SUMMARY', err)
      }
    }

    if (runShouldFail(this.attempts)) {
      console.error(
        `\ndup-summary: ${unmarked.length} test(s) ran without the dup-probe fixture — import { test, expect } from ` +
          `e2e/fixtures/test.ts instead of @playwright/test:\n${unmarked.map((t) => `  - ${t}`).join('\n')}`,
      )
      return { status: 'failed' }
    }
    return undefined
  }
}
