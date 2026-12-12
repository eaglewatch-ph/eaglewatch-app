// lib/sa-payroll/corrections/applied-counts.ts  (SERVER-ONLY)
// How many APPLIED sound-off fixes touch each (SA, payroll period) pair: the "fix applied" signal on the SA payroll queue (pill) and its CSV export.
// "Touch" = a Start or End of the fix's duty falls (by PHT date) inside the period, from the COMMITTED instants (period-touch.ts); NOT the SA's original ask and NOT the padded fetch window.
// Batched (a periods read, then chunked corrections reads for any number of pairs), and STRICT: any failed read, lost request or unknown period id REJECTS -
// callers show "unknown", a failed read is never a 0 (hard rule: a failed read must not look like "no fixes"). h12: ids go through selectAllInChunks (50 per request).
// BOUNDED: the corrections read is limited in the query to the union of the periods' PHT windows plus the correction-shape slack (fix-window.ts), so the queue page
// never pulls every applied fix an SA ever had; every row the touch rule could accept is still fetched, so the counts equal the unbounded ones.
// An unreadable stored instant is scoped to ITS SA: that SA's pairs get no map entry (= unknown, which the queue shows as "unavailable"), the other SAs on the page are still answered.
// The returned Map therefore may lack a requested pair; a caller must treat a missing entry as unknown, never as 0.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fixWindowFor, withFixWindow } from './fix-window'
import { fixOfRow, fixTouchesPeriod } from './period-touch'

const TABLE = 'sa_soundoff_corrections'

type CorrRow = { sa_id: string; target_snapshot: unknown; proposed_at: string | null; reviewer_proposed_at: string | null }
type PeriodRow = { id: string; start_date: string; end_date: string }

export const appliedFixKey = (saId: string, periodId: string): string => `${saId}:${periodId}`

export async function loadAppliedFixCounts(
  admin: SupabaseClient, pairs: { saId: string; periodId: string }[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  const distinct = [...new Map(pairs.map((p) => [appliedFixKey(p.saId, p.periodId), p])).values()]
  if (distinct.length === 0) return out
  const periodIds = [...new Set(distinct.map((p) => p.periodId))]
  const saIds = [...new Set(distinct.map((p) => p.saId))]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const periods = await selectAllInChunks<PeriodRow>(periodIds, (c) => (admin as any).from('payroll_periods').select('id, start_date, end_date').in('id', c))
  const windowOf = new Map(periods.map((p) => [p.id, p]))
  for (const p of distinct) if (!windowOf.has(p.periodId)) throw new Error('applied-fix counts: period not found')   // before any corrections read
  const bound = fixWindowFor(periods)!   // non-empty: every requested period was found
  const rows = await selectAllInChunks<CorrRow>(saIds, (c) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    withFixWindow((admin as any).from(TABLE).select('sa_id, target_snapshot, proposed_at, reviewer_proposed_at').eq('status', 'applied').in('sa_id', c), bound))
  const bySa = new Map<string, CorrRow[]>()
  for (const r of rows) {
    const list = bySa.get(r.sa_id)
    if (list) list.push(r)
    else bySa.set(r.sa_id, [r])
  }
  for (const p of distinct) {
    const w = windowOf.get(p.periodId)!
    try {
      out.set(appliedFixKey(p.saId, p.periodId), (bySa.get(p.saId) ?? []).filter((r) => fixTouchesPeriod(fixOfRow(r), w)).length)
    } catch (error) {
      // an unreadable instant is unknown for THIS SA's pair: no entry (never a 0, never skipped), and the other SAs on the page stay answered
      console.error('[sa-payroll/corrections] applied-fix count unreadable for one pair', { error })
    }
  }
  return out
}
