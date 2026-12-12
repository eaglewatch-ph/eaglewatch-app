// lib/idof/yearly-query.ts
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { toCountGrid, type IdofEntryLike } from './history-row'
import type { YearlyInput } from './yearly-summary'

const SELECT =
  '*, detachment:detachments!inner(id,name,client_id,clients(id,name))'

export async function loadIdofYears(): Promise<number[]> {
  const admin = createAdminClient()
  const { data } = await (admin as any)
    .from('idof_entries')
    .select('start_date')
    .order('start_date', { ascending: false })
  const years = new Set<number>()
  for (const r of (data ?? []) as { start_date: string }[]) {
    if (r.start_date) years.add(Number(String(r.start_date).slice(0, 4)))
  }
  return [...years].sort((a, b) => b - a)
}

export async function loadYearEntries(year: number): Promise<YearlyInput[]> {
  const admin = createAdminClient()
  const { data, error } = await (admin as any)
    .from('idof_entries')
    .select(SELECT)
    .gte('start_date', `${year}-01-01`)
    .lte('start_date', `${year}-12-31`)
    .order('start_date', { ascending: true })
  if (error) throw new Error(`loadYearEntries: ${error.message}`)
  return ((data ?? []) as IdofEntryLike[]).map((e) => ({
    entryId: e.id,
    detachmentId: e.detachment_id,
    site: e.detachment?.name ?? '—',
    client: e.detachment?.clients?.name ?? null,
    requestType: e.request_type,
    postType: e.post_type,
    startDate: e.start_date,
    grid: toCountGrid(e),
  }))
}
