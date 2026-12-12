// lib/doc201/measured-flow-server.ts
//
// Reads the measured clinic flow the capacity planner projects against (§3e item 12), now in the planner's one unit: a
// GUARD clinic episode over APE + Chest PA (plan R7-3 / R9-9). Two reads:
//   - doc201_clinic_flow(p_from, p_to): clearances and inflow per PHT day, reconstructed in SQL by walking each guard's
//     current APE / Chest PA expiry backwards through the renewal events (renewed + hand renewals). A clearance needs the
//     guard to go from >= 1 overdue to neither, so APE on Monday with Chest PA still expired is not one. newly_expired is
//     written only by imports and is NOT used; inflow comes from expiry dates crossing days.
//   - the first date the ledger holds a renewal event for the two documents, so a young ledger is never divided over
//     days it did not cover (measureClinicFlow takes the later of that and the 90-day window).
// Event dates are administrative: a batch import lands on its import day, which the panel help says.
import 'server-only'
import { addDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import { measureClinicFlow, type ClinicFlowDay } from './clinic-planner'
import type { MeasuredFlow } from './measured-flow'

/* eslint-disable @typescript-eslint/no-explicit-any */

/** How far back to measure. 90 days is ~6 biweekly imports — long enough for
 *  a rate, short enough that a rate from spring doesn't describe today. */
export const MEASURED_FLOW_WINDOW_DAYS = 90

export async function loadMeasuredClinicFlow(
  supabase: any,
  today: string,
): Promise<MeasuredFlow | null> {
  try {
    const windowStart = addDaysPHT(today, -MEASURED_FLOW_WINDOW_DAYS)
    const { data: types, error: typeErr } = await supabase
      .from('document_types')
      .select('id')
      .in('key', ['medical_cert', 'chest_xray'])
    if (typeErr) throw new Error(typeErr.message)
    const typeIds = ((types ?? []) as any[]).map((t) => t.id as string)
    if (typeIds.length === 0) return null

    const [{ data: first, error: firstErr }, { data: rows, error: flowErr }] = await Promise.all([
      supabase
        .from('employee_document_events')
        .select('created_at')
        .in('document_type_id', typeIds)
        .in('kind', ['renewed', 'manual_edit'])
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .limit(1),
      supabase.rpc('doc201_clinic_flow', { p_from: windowStart, p_to: today }),
    ])
    if (firstErr) throw new Error(firstErr.message)
    if (flowErr) throw new Error(flowErr.message)

    const ledgerStart: string | null = first?.[0]?.created_at ? phtDateOf(first[0].created_at as string) : null
    const windowFrom = ledgerStart ? (ledgerStart > windowStart ? ledgerStart : windowStart) : null
    const days: ClinicFlowDay[] = ((rows ?? []) as any[]).map((r) => ({
      day: String(r.day),
      clearances: Number(r.clearances),
      inflow: Number(r.inflow),
    }))
    return measureClinicFlow(days, windowFrom, today)
  } catch (err) {
    console.error('[doc201] loadMeasuredClinicFlow', err)
    return null
  }
}
