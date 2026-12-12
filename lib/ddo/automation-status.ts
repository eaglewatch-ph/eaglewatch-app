// Pure display logic for the "DDO automation" dashboard card. No server/timezone
// side effects — the caller passes today's PHT date + Date.now() in.

const STALE_MS = 30 * 3600 * 1000 // ~30h; cron runs every 6h so >30h = a real stall.

export type AutomationStatusInput = {
  today: string // YYYY-MM-DD (PHT)
  autoEmailMaster: boolean
  autogenEnabled: boolean
  autogenDay: number
  lastRunDate: string | null
  lastCronAt: string | null // ISO heartbeat
  reminderDay: number
  lastFiredDate: string | null
  lastReminderDate: string | null
  digestCount: number | null
  reminderCount: number | null
  lastCronRun: { generated: number; skipped: number; failed: number; createdAt: string } | null
  nowMs: number
}

export type AutomationStatusLines = {
  autogenLine: string
  digestLine: string
  reminderLine: string
  nextAutogenLine: string
  cadenceLine: string
  severity: 'ok' | 'warn' | 'danger'
  stale: boolean
}

function daysInMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate()
}

/** First occurrence of `day` on/after today, accounting for "already ran this
 *  month" (→ next month) and clamping `day` to each month's length. */
export function nextAutogenDate(today: string, day: number, lastRunDate: string | null): string {
  const [y, m] = today.split('-').map(Number) // m is 1-based
  const ranThisMonth = !!lastRunDate && lastRunDate.slice(0, 7) === today.slice(0, 7)
  const clamp = (yr: number, mo: number) => {
    const d = Math.min(day, daysInMonth(yr, mo))
    return `${yr}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  }
  const thisMonth = clamp(y, m)
  if (!ranThisMonth && today <= thisMonth) return thisMonth
  const ny = m === 12 ? y + 1 : y
  const nm = m === 12 ? 1 : m + 1
  return clamp(ny, nm)
}

function sameMonth(a: string | null, today: string): boolean {
  return !!a && a.slice(0, 7) === today.slice(0, 7)
}

export function buildAutomationStatusLines(input: AutomationStatusInput): AutomationStatusLines {
  const { today, autogenEnabled, autogenDay, lastRunDate, lastCronAt, reminderDay } = input

  // Autogen line.
  let autogenLine: string
  if (!autogenEnabled) autogenLine = 'Off'
  else if (input.lastCronRun) {
    const r = input.lastCronRun
    const runDatePHT = new Date(Date.parse(r.createdAt) + 8 * 3600 * 1000).toISOString().slice(0, 10)
    autogenLine = `Last run ${runDatePHT} — ${r.generated} generated / ${r.skipped} skipped / ${r.failed} failed`
  } else if (lastRunDate) autogenLine = `Last run ${lastRunDate}`
  else autogenLine = 'Never run'

  // Digest line.
  const digestLine = sameMonth(input.lastFiredDate, today)
    ? `Last sent ${input.lastFiredDate}${input.digestCount != null ? ` — ${input.digestCount} sites` : ''}`
    : 'Not yet this month'

  // Second-reminder line.
  const reminderLine = reminderDay === 0
    ? 'Off'
    : sameMonth(input.lastReminderDate, today)
      ? `Last sent ${input.lastReminderDate}${input.reminderCount != null ? ` — ${input.reminderCount} sites` : ''}`
      : 'Not yet this month'

  // Next-autogen line.
  const nextAutogenLine = autogenEnabled
    ? `Next: ${nextAutogenDate(today, autogenDay, lastRunDate)}`
    : 'Autogen off'

  const cadenceLine = input.autoEmailMaster ? 'On' : 'Off'

  // Severity + stall.
  const stale = lastCronAt != null && input.nowMs - Date.parse(lastCronAt) > STALE_MS
  const failedRun = (input.lastCronRun?.failed ?? 0) > 0
  const todayDay = Number(today.split('-')[2])
  const ranThisMonth = sameMonth(lastRunDate, today)
  const overdueAutogen = autogenEnabled && todayDay >= autogenDay && !ranThisMonth

  const severity: 'ok' | 'warn' | 'danger' =
    stale || failedRun ? 'danger' : overdueAutogen ? 'warn' : 'ok'

  return { autogenLine, digestLine, reminderLine, nextAutogenLine, cadenceLine, severity, stale }
}
