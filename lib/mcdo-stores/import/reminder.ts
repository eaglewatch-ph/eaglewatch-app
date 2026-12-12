// lib/mcdo-stores/import/reminder.ts
// Pure decision logic for the McDo quarterly org-chart import reminder cron.
// No server imports → unit-testable. Dates are PHT calendar strings (YYYY-MM-DD).

export const DEFAULT_STALE_DAYS = 90
export const DEFAULT_RENUDGE_DAYS = 14

function clampInt(raw: string | null | undefined, def: number, min: number, max: number): number {
  const n = Number.parseInt((raw ?? '').trim(), 10)
  if (!Number.isFinite(n)) return def
  return Math.min(max, Math.max(min, n))
}

export function parseStaleDays(raw: string | null | undefined): number {
  return clampInt(raw, DEFAULT_STALE_DAYS, 1, 3650)
}
export function parseRenudgeDays(raw: string | null | undefined): number {
  return clampInt(raw, DEFAULT_RENUDGE_DAYS, 1, 3650)
}

/** Whole days from `from` → `to` (both YYYY-MM-DD), noon-anchored so DST/TZ
 *  never shift the count. Negative if `to` precedes `from`. */
export function daysBetween(from: string, to: string): number {
  const a = new Date(`${from}T12:00:00Z`).getTime()
  const b = new Date(`${to}T12:00:00Z`).getTime()
  return Math.round((b - a) / 86_400_000)
}

export type ReminderInput = {
  latestCommittedAt: string | null // YYYY-MM-DD of the newest committed import, or null
  today: string                    // YYYY-MM-DD (PHT)
  staleDays: number
  renudgeDays: number
  lastNudgeDate: string | null     // YYYY-MM-DD cursor, or '' / null
}
export type ReminderDecision = {
  fire: boolean
  neverImported: boolean
  daysSinceImport: number | null
}

export function decideReminder(input: ReminderInput): ReminderDecision {
  const neverImported = !input.latestCommittedAt
  const daysSinceImport = neverImported ? null : daysBetween(input.latestCommittedAt as string, input.today)
  const overThreshold = neverImported || (daysSinceImport as number) >= input.staleDays
  const last = (input.lastNudgeDate ?? '').trim()
  const renudgeElapsed = !last || daysBetween(last, input.today) >= input.renudgeDays
  return { fire: overThreshold && renudgeElapsed, neverImported, daysSinceImport }
}

export function buildReminderMessage(d: ReminderDecision): { title: string; body: string } {
  if (d.neverImported) {
    return {
      title: "McDonald's org chart not yet imported",
      body: "No McDonald's org chart has been imported yet. Upload the latest quarterly org chart to keep store contacts (RGM/OM/OC) and reconciliation up to date.",
    }
  }
  const n = d.daysSinceImport ?? 0
  return {
    title: "McDonald's org chart import is due",
    body: `The last McDonald's org chart was imported ${n} day${n === 1 ? '' : 's'} ago. The current quarter's chart may be available — import it to refresh store contacts and reconciliation.`,
  }
}
