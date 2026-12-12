// Pure helpers for the weekly "IDOF lines waiting on Accounting" reminder
// (app/api/cron/idof-accounting-waiting). The row SET itself comes from the hub
// ledger rule applyWaitingOnAccounting (history-filters.ts) so the reminder count,
// the Waiting on Accounting tab badge and its ledger rows can never drift.
import { diffDaysPHT } from '@/lib/datetime/pht'

export type AccountingWaitingRow = {
  entryId: string
  detachmentName: string
  /** PHT calendar date the line was sent to Accounting ("YYYY-MM-DD"). */
  informedAt: string
}

export type AccountingWaitingDecision = { fire: boolean; count: number }

/** Fire whenever anything is waiting, every week: a reminder that goes silent because nobody acted defeats its purpose, so
 *  (unlike the admin paper-trail nudge) there is no "set unchanged" suppression and no cursor. An empty set never fires. */
export function decideAccountingWaiting(rows: AccountingWaitingRow[]): AccountingWaitingDecision {
  const count = rows.length
  return { fire: count > 0, count }
}

/** Oldest-sent first (longest waiting leads); ties by entry id so the top 5 is deterministic. */
export function sortOldestFirst(rows: AccountingWaitingRow[]): AccountingWaitingRow[] {
  return [...rows].sort((a, b) =>
    a.informedAt === b.informedAt ? a.entryId.localeCompare(b.entryId) : a.informedAt < b.informedAt ? -1 : 1)
}

/** `total` can exceed rows.length when the fetch was row-bounded; it is the number shown in the title. */
export function buildAccountingWaitingMessage(
  rows: AccountingWaitingRow[],
  today: string,
  total: number = rows.length,
): { title: string; body: string } {
  const n = Math.max(total, rows.length)
  const shown = sortOldestFirst(rows).slice(0, 5)
  const more = n - shown.length
  const list =
    shown
      .map((r) => {
        const d = Math.max(0, diffDaysPHT(r.informedAt, today))
        return `${r.detachmentName} (${d} ${d === 1 ? 'day' : 'days'})`
      })
      .join('; ') + (more > 0 ? `; +${more} more` : '')
  return {
    title: `${n} IDOF ${n === 1 ? 'line' : 'lines'} waiting on Accounting`,
    body: `${n} IDOF ${n === 1 ? 'line has' : 'lines have'} been with Accounting for 7+ days without being acknowledged: ${list}. Open the Waiting on Accounting tab of the IDOF Command Center to follow up.`,
  }
}
