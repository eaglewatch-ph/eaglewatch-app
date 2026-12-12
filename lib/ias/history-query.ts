// lib/ias/history-query.ts — read the change history for one IAS.
import { createAdminClient } from '@/lib/supabase/admin'

export type IasHistoryEntry = {
  id: string
  op: 'insert' | 'update' | 'delete'
  changed_at: string
  changed_fields: string[] | null
  new_row: Record<string, unknown> | null
}

export async function fetchIasHistory(iasId: string): Promise<IasHistoryEntry[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (createAdminClient() as any)
    .from('ias_records_audit')
    .select('id, op, changed_at, changed_fields, new_row')
    .eq('ias_record_id', iasId)
    .order('changed_at', { ascending: false })
  return (data ?? []) as IasHistoryEntry[]
}
