// Pure planning logic for cron-health escalation (item 9): which stale unread
// cron.health_alert inbox rows deserve ONE louder cron.health_escalation per
// job. No I/O — the watchdog feeds rows in and applies the plan.

import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export type EscalationRow = {
  id: string
  created_at: string
  payload: Record<string, unknown> | null
}

export type EscalationPlan = {
  job: string
  /** Every candidate row id for this job (all get escalated_at stamped). */
  rowIds: string[]
  oldestCreatedAt: string
  /** Whole hours since the OLDEST unacknowledged fire. */
  ageHours: number
}

/** True when a row is escalation-eligible: has a job, is older than the window,
 *  and is a real fire (not a recovery notice, not a daily reminder, not a test, not already escalated). */
export function isEscalationCandidate(row: EscalationRow, nowMs: number, escalationHours: number): boolean {
  const p = row.payload ?? {}
  if (typeof p.job !== 'string' || p.job === '') return false
  if (p.recovered) return false
  if (p.reminder) return false
  if (p.test) return false
  if (p.escalated_at) return false
  const t = Date.parse(row.created_at)
  if (!Number.isFinite(t)) return false
  return nowMs - t >= escalationHours * 3600_000
}

/** Group candidates by job — ONE escalation per job per pass, stamping every
 *  candidate row so a second fire (stale→failing) can't re-escalate next hour. */
export function planEscalations(rows: EscalationRow[], nowMs: number, escalationHours: number): EscalationPlan[] {
  const byJob = new Map<string, EscalationRow[]>()
  for (const r of rows) {
    if (!isEscalationCandidate(r, nowMs, escalationHours)) continue
    const job = (r.payload as Record<string, unknown>).job as string
    const list = byJob.get(job) ?? []
    list.push(r)
    byJob.set(job, list)
  }
  const plans: EscalationPlan[] = []
  for (const [job, list] of byJob) {
    list.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
    const oldest = list[0]
    plans.push({
      job,
      rowIds: list.map((r) => r.id),
      oldestCreatedAt: oldest.created_at,
      ageHours: Math.floor((nowMs - Date.parse(oldest.created_at)) / 3600_000),
    })
  }
  return plans
}

/** Title + body for the escalation notification. `label` is the registry label
 *  when the job is known, else the raw payload job key. `firedAt` is the oldest alert's created_at: the text must not depend on the pass
 *  time, so a re-run of the same episode (a failed stamp) produces the same message. */
export function buildEscalationMessage(p: { label: string; firedAt: string; escalationHours: number }): { title: string; body: string } {
  const when = formatPhtDateTime(p.firedAt, 'mediumZone')
  return {
    title: `Unacknowledged: ${p.label} cron alert (since ${when})`,
    body:
      `A cron-health alert for ${p.label} fired at ${when} and is still unacknowledged in the admin inbox ` +
      `(escalation threshold: ${p.escalationHours}h). The job may still be broken — open the admin inbox to acknowledge it, ` +
      `or Cron Health to investigate.`,
  }
}
