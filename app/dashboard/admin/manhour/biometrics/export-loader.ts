// app/dashboard/admin/deployment/biometrics/export-loader.ts
// Full-filtered export loader for biometric violations.
// Used by Task 21 (CSV button) and Tasks 22/24 (PDF).

import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export type ExportRow = {
  guard: string
  detachment: string
  work_date: string
  shift: string
  violation_type: string
  status: string
  created_at: string
}

export async function loadAllForExport(params: {
  searchParams?: Record<string, string | undefined>
}): Promise<ExportRow[]> {
  const supabase = await createClient()
  const sp = params.searchParams ?? {}

  // Mirror the batch/detachment/status filters the biometrics pages expose.
  // Fresh filtered query per page (builders are single-use); fetchAllRows pages
  // through all matches with no row cap.
  const buildQuery = () => {
    let query = (supabase as any)
      .from('biometric_violations')
      .select(`
        id, work_date, shift, violation_type, status, created_at,
        guard_id, detachment_id,
        employees!guard_id(full_name),
        detachments!detachment_id(name)
      `)
      .order('work_date', { ascending: false })
    if (sp.batch) query = query.eq('import_batch_id', sp.batch)
    if (sp.det)   query = query.eq('detachment_id', sp.det)
    if (sp.status) query = query.eq('status', sp.status)
    return query
  }

  const raw = await fetchAllRows<{
    id: string
    work_date: string
    shift: string
    violation_type: string
    status: string
    created_at: string
    guard_id: string
    detachment_id: string
    employees?: { full_name: string | null } | null
    detachments?: { name: string | null } | null
  }>(buildQuery)

  return raw.map((r) => ({
    guard: r.employees?.full_name ?? r.guard_id,
    detachment: r.detachments?.name ?? r.detachment_id,
    work_date: r.work_date,
    shift: r.shift,
    violation_type: r.violation_type,
    status: r.status,
    created_at: r.created_at
      ? formatPhtDateTime(new Date(r.created_at), 'numeric')
      : '',
  }))
}

export const exportColumns: ColumnDef<ExportRow>[] = [
  { label: 'Guard',          field: 'guard' },
  { label: 'Detachment',     field: 'detachment' },
  { label: 'Work Date',      field: 'work_date' },
  { label: 'Shift',          field: 'shift' },
  { label: 'Violation Type', field: 'violation_type' },
  { label: 'Status',         field: 'status' },
  { label: 'Created At',     field: 'created_at' },
]

export const exportFilename = 'biometric-violations'
