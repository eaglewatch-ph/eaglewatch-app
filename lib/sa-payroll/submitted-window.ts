// "Is this sound-off inside a payroll period the SA has already submitted (or had decided)?" —
// the app-level refusal on the SA's own edit/Trash (spec PR 1: "This period is
// submitted — ask a reviewer to send it back"). Membership is the MANILA period
// (start_date..end_date of the sound-off's PHT date), not the ledger's padded
// fetch window: the pad would refuse edits to the NEW period's first-day
// sound-offs the moment the old one is submitted. Anything that slips past
// (pad-zone edits, admin edits, direct PostgREST) is caught by the approval
// re-check (lib/sa-payroll/approval-check.ts). A failed read refuses (unknown).

import { phtDateOf } from './duty-ledger'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export type SubmittedWindow = { saId: string; periodCode: string | null; startDate: string; endDate: string }

export const SUBMITTED_WINDOW_UNKNOWN = "Couldn't check whether this payroll period is already submitted — try again."

/** The settled window of `row.sa_id` that holds the PHT calendar day `row.day` (YYYY-MM-DD), if any. */
export function findSubmittedWindowOnDay(
  row: { sa_id: string; day: string },
  windows: SubmittedWindow[],
): SubmittedWindow | null {
  return windows.find((w) => w.saId === row.sa_id && w.startDate <= row.day && row.day <= w.endDate) ?? null
}

export function findSubmittedWindow(
  row: { sa_id: string; submitted_at: string },
  windows: SubmittedWindow[],
): SubmittedWindow | null {
  return findSubmittedWindowOnDay({ sa_id: row.sa_id, day: phtDateOf(row.submitted_at) }, windows)
}

export async function loadSubmittedWindows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  saIds: string[],
): Promise<{ ok: true; windows: SubmittedWindow[] } | { ok: false }> {
  const ids = [...new Set(saIds.filter(Boolean))]
  if (ids.length === 0) return { ok: true, windows: [] }
  try {
    const rows = await selectAllInChunks<{ sa_id: string; payroll_periods: { start_date: string; end_date: string; period_code: string | null } | null }>(
      ids,
      (chunk) => admin.from('sa_payroll_dmcs')
        .select('id, sa_id, payroll_periods(start_date, end_date, period_code)')
        .in('sa_id', chunk)
        // The SQL twin sa_manila_period_settled (migration 20261020100001): submitted OR decided counts as settled.
        .or('submitted_at.not.is.null,review_status.neq.pending'),
    )
    return {
      ok: true,
      windows: rows
        .filter((r) => r.payroll_periods)
        .map((r) => ({ saId: r.sa_id, periodCode: r.payroll_periods!.period_code, startDate: r.payroll_periods!.start_date, endDate: r.payroll_periods!.end_date })),
    }
  } catch {
    return { ok: false }
  }
}
