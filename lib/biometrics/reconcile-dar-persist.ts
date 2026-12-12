// lib/biometrics/reconcile-dar-persist.ts
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import type { MergePlan } from './reconcile-dar'

/** Apply an I1 merge plan. Returns counts. Uses the service-role client because
 *  it runs from the import pipeline (no user session) and must bypass RLS. */
export async function applyReconcileMerge(
  batchId: string,
  rows: { inserts: MergePlan['inserts'] } & Pick<MergePlan, 'updates' | 'obsoletes'>,
): Promise<{ inserted: number; updated: number; obsoleted: number }> {
  const supabase = createAdminClient()

  if (rows.inserts.length) {
    const payload = rows.inserts.map((r) => ({
      import_batch_id: batchId,
      detachment_id: r.detachment_id, guard_id: r.guard_id,
      work_date: r.work_date, shift: r.shift,
      violation_type: r.violation_type, violation_data: r.violation_data,
      source_event_id: r.source_event_id, status: 'pending',
    }))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any).from('biometric_violations').insert(payload)
    if (error) throw new Error(`reconcile insert: ${error.message}`)
  }
  for (const u of rows.updates) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any).from('biometric_violations')
      .update({ violation_data: u.violation_data, source_event_id: u.source_event_id })
      .eq('id', u.id)
    if (error) throw new Error(`reconcile update: ${error.message}`)
  }
  if (rows.obsoletes.length) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any).from('biometric_violations')
      .update({ status: 'auto_resolved' })
      .in('id', rows.obsoletes)
    if (error) throw new Error(`reconcile obsolete: ${error.message}`)
  }
  return { inserted: rows.inserts.length, updated: rows.updates.length, obsoleted: rows.obsoletes.length }
}
