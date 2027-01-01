// The officers who sign an order, as the settings hold them (server). A line without a name still prints its role.
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { ReadinessInput } from './readiness'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
export async function loadSignatories(supabase: any): Promise<ReadinessInput['signatories']> {
  const rows = await fetchAllRows<{ role_label: string; name: string | null; title: string | null }>(() =>
    supabase.from('promotion_order_signatories').select('id, role_label, name, title, sort_order').eq('active', true).order('sort_order'))
  return rows.map((r) => ({ roleLabel: r.role_label, name: r.name?.trim() ?? '', title: r.title }))
}
