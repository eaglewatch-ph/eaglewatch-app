// app/dashboard/reports/admin/sa-payroll/provisional-totals.ts
//
// Provisional totals for UNSUBMITTED (draft) queue rows, shared by the page and
// the CSV export so the download can never describe a different draft than the
// table. The stored bucket columns are only written by submitPayrollForApproval,
// so a draft's 0.00 means "not computed", not "zero hours": one batched ledger
// pass over the union window computes what each draft is actually worth.
//
// Advisory by design: a failed ledger pass logs and returns an empty map (the
// caller shows "not computed") — it never throws and never blanks the queue.
// The caller owns authorization: this reads every SA's sound-offs, so call it
// only AFTER the admin gate.

import type { SupabaseClient } from '@supabase/supabase-js'
import { minsToHoursDecimal } from '@/lib/sa-payroll/format'
import { loadSaPayrollLedgersForPairs, saLedgerPairKey, type SaLedgerPair } from '@/lib/sa-payroll/ledger-batch'
import type { ProvisionalTotals } from './queue-config'

export type ProvisionalRowInput = {
  sa_id: string
  submitted_at: string | null
  period_start: string | null
  period_end: string | null
}

const isDraftWithPeriod = (r: ProvisionalRowInput) => r.submitted_at === null && !!r.period_start

function pairKeyOf(r: ProvisionalRowInput): string {
  return saLedgerPairKey({ saId: r.sa_id, periodStart: r.period_start!, periodEnd: r.period_end ?? r.period_start! })
}

export async function loadProvisionalTotals(
  db: SupabaseClient,
  rows: ProvisionalRowInput[],
  opts: { maxPairs?: number; nowMs: number },
): Promise<{ byPairKey: Map<string, ProvisionalTotals>; truncated: number }> {
  const byPairKey = new Map<string, ProvisionalTotals>()
  const pairs: SaLedgerPair[] = rows
    .filter((r) => r.submitted_at === null && r.period_start && r.period_end)
    .map((r) => ({ saId: r.sa_id, periodStart: r.period_start!, periodEnd: r.period_end! }))
  if (pairs.length === 0) return { byPairKey, truncated: 0 }

  let truncated = 0
  try {
    const res = await loadSaPayrollLedgersForPairs(db, { pairs, maxPairs: opts.maxPairs, nowMs: opts.nowMs })
    truncated = res.truncated
    // A failed source read was swallowed to zero rows for these SAs, so their ledger
    // would read as a clean 0 open duties / understated hours. Leave them out: the
    // row then shows "not computed" instead of a wrong provisional figure.
    const incompleteSas = new Set(res.incompleteSaIds)
    const incomplete = new Set(pairs.filter((p) => incompleteSas.has(p.saId)).map(saLedgerPairKey))
    for (const [key, summary] of res.ledgers) {
      if (incomplete.has(key)) continue
      const b = summary.totals.bucketMins
      byPairKey.set(key, {
        mcdo: minsToHoursDecimal(b.mcdo),
        operation: minsToHoursDecimal(b.operation),
        admin: minsToHoursDecimal(b.admin),
        total: minsToHoursDecimal(b.mcdo + b.operation + b.admin),
        openDuties: summary.totals.openDutyCount,
        onDutyNowAt: summary.onDutyNow?.at ?? null,
      })
    }
  } catch (e) {
    // Advisory feature — a failed ledger pass falls back to "not computed" per row.
    console.warn('[sa-payroll] provisional totals failed:', e)
  }
  return { byPairKey, truncated }
}

/** The row's provisional totals: null for a submitted row, or a draft the pass did not cover. */
export function provisionalFor(
  byPairKey: Map<string, ProvisionalTotals>,
  row: ProvisionalRowInput,
): ProvisionalTotals | null {
  return isDraftWithPeriod(row) ? byPairKey.get(pairKeyOf(row)) ?? null : null
}
