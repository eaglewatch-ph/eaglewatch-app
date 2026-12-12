import { createClient } from '@/lib/supabase/server'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

const FIELD_LABELS: Record<string, string> = {
  license_type: 'License Type',
  screening_start_date: 'Screening Start Date',
  screening_date: 'Screening Date',
  promotion_order_date: 'Promotion Order Date',
  screening_remarks: 'Screening Remarks',
}

const DROPPED_ALLOWANCE_FIELDS = new Set([
  'allowance_from_client', 'allowance_from_agency', 'allowance_current',
  'allowance_night_differential', 'allowance_new_proposal', 'allowance_for_additional',
])

export default async function SupervisorProfileAuditTimeline({ employeeId }: { employeeId: string }) {
  const supabase = await createClient()

  const { data: rows } = await (supabase as any)
    .from('supervisor_profile_audit')
    .select('id, op, changed_at, changed_by, changed_fields')
    .eq('employee_id', employeeId)
    .order('changed_at', { ascending: false })
    .limit(10)

  const entries = (rows ?? []) as Array<{
    id: string
    op: 'insert' | 'update' | 'delete'
    changed_at: string
    changed_by: string | null
    changed_fields: string[] | null
  }>

  // Hide rows whose changed_fields are entirely in the dropped allowance set —
  // those represent edits to columns that no longer have UI.
  const visibleRows = entries.filter(
    (r) => !(r.changed_fields ?? []).every((f: string) => DROPPED_ALLOWANCE_FIELDS.has(f))
  )

  // Batch-fetch the email for every distinct actor so the timeline shows
  // who made each change without an N+1 round-trip per row.
  const actorIds = Array.from(new Set(visibleRows.map((e) => e.changed_by).filter(Boolean) as string[]))
  const actorMap = new Map<string, string>()
  if (actorIds.length > 0) {
    const { data: profileRows } = await (supabase as any)
      .from('profiles')
      .select('id, email')
      .in('id', actorIds)
    for (const p of (profileRows ?? []) as { id: string; email: string | null }[]) {
      if (p.email) actorMap.set(p.id, p.email)
    }
  }

  if (visibleRows.length === 0) {
    return (
      <details className="rounded-lg border border-gray-200 bg-white">
        <summary className="px-4 py-2 cursor-pointer text-sm font-medium text-gray-600 hover:text-gray-900">
          Edit history
        </summary>
        <p className="px-4 py-3 text-xs text-gray-400">No edits recorded yet.</p>
      </details>
    )
  }

  return (
    <details className="rounded-lg border border-gray-200 bg-white">
      <summary className="px-4 py-2 cursor-pointer text-sm font-medium text-gray-600 hover:text-gray-900">
        Edit history <span className="text-gray-400 font-normal">({visibleRows.length})</span>
      </summary>
      <ul className="divide-y divide-gray-100 text-xs">
        {visibleRows.map((e) => {
          const actor = (e.changed_by && actorMap.get(e.changed_by)) || 'system'
          const fields = (e.changed_fields ?? [])
            .map((f) => FIELD_LABELS[f] ?? f)
            .join(', ')
          return (
            <li key={e.id} className="px-4 py-2 grid grid-cols-[160px_140px_1fr] gap-2">
              <span className="text-gray-500"><PhtDateTime value={e.changed_at} preset="medium" /></span>
              <span className="text-gray-700 truncate" title={actor}>{actor}</span>
              <span className="text-gray-600">
                {e.op === 'insert' ? 'Created profile'
                  : e.op === 'delete' ? 'Deleted profile'
                  : fields || '(no field diff recorded)'}
              </span>
            </li>
          )
        })}
      </ul>
    </details>
  )
}
