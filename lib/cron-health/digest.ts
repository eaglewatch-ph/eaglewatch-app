// lib/cron-health/digest.ts
//
// Pure message builder for the weekly ALWAYS-FIRE cron-health digest (item 6,
// PR2). Unlike the drift/completeness digests there is no fingerprint gate —
// the green light IS the signal: if this digest stops arriving, the digest
// cron (or the whole cron layer) is down. No DB / no server deps.
import type { CronHealthReport } from './types'

export type CronHealthDigestMessage = {
  title: string
  body: string
  healthy: number
  total: number
  /** Human labels needing a look: non-ok verdicts + slow-but-ok jobs. */
  attention: string[]
}

const MAX_LISTED = 8

export function buildCronHealthDigestMessage(reports: CronHealthReport[]): CronHealthDigestMessage {
  const total = reports.length
  const healthy = reports.filter((r) => r.verdict === 'ok').length
  const attention = [
    ...reports.filter((r) => r.verdict !== 'ok').map((r) => `${r.cron.label} (${r.verdict})`),
    // Slow-but-ok jobs are advisory: still healthy, still worth a look.
    ...reports.filter((r) => r.verdict === 'ok' && r.slow).map((r) => `${r.cron.label} (slow runs)`),
  ]

  if (attention.length === 0) {
    return {
      title: `Cron health: all ${total} jobs healthy`,
      body: `All ${total} monitored jobs ran on schedule this week. This green-light digest sends every Monday — if this digest stops arriving, check Cron Health.`,
      healthy, total, attention,
    }
  }

  const shown = attention.slice(0, MAX_LISTED)
  const more = attention.length - shown.length
  const list = shown.join(', ') + (more > 0 ? `, +${more} more` : '')
  return {
    title: `Cron health: ${healthy} of ${total} jobs healthy`,
    body: `Needs attention: ${list}. Open Cron Health to investigate.`,
    healthy, total, attention,
  }
}
