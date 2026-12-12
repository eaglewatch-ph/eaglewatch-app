import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'

export type ImportRunRow = {
  id: string
  createdAt: string
  createdByName: string
  fileName: string | null
  status: string
  counts: Record<string, number>
  errorText: string | null
  revertable: boolean
}

export async function loadIdofImportRuns(limit = 20): Promise<ImportRunRow[]> {
  const admin = createAdminClient()
  const { data } = await (admin as any)
    .from('idof_import_runs')
    .select('id, created_at, created_by, file_name, status, bucket_counts, error_text')
    .order('created_at', { ascending: false })
    .limit(limit)
  const rows = (data ?? []) as any[]

  const userIds = [...new Set(rows.map((r) => r.created_by).filter(Boolean))] as string[]
  const names = new Map<string, string>()
  if (userIds.length > 0) {
    // ≤50 ids per .in() (house rule); runs list is capped at 20 so one chunk suffices.
    const { data: profiles } = await (admin as any)
      .from('profiles').select('id, full_name').in('id', userIds.slice(0, 50))
    for (const p of (profiles ?? []) as any[]) names.set(p.id, p.full_name ?? '—')
  }

  return rows.map((r) => ({
    id: r.id,
    createdAt: r.created_at,
    createdByName: names.get(r.created_by) ?? '—',
    fileName: r.file_name,
    status: r.status,
    counts: (r.bucket_counts ?? {}) as Record<string, number>,
    errorText: r.error_text,
    revertable: r.status === 'committed' || r.status === 'failed',
  }))
}
