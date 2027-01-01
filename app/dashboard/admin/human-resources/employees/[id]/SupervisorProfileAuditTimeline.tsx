import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { readFailed } from './read-status'

/** Newest records read (before the hide rule below); one more is read so a longer history can say so, without a count. */
const SHOWN = 10

const DETAILS = 'rounded-lg border bg-card'
const SUMMARY = 'cursor-pointer px-4 py-2 text-sm font-medium text-muted-foreground hover:text-foreground'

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

  const auditRes = await (supabase as any)
    .from('supervisor_profile_audit')
    .select('id, op, changed_at, changed_by, changed_fields')
    .eq('employee_id', employeeId)
    .order('changed_at', { ascending: false })
    .limit(SHOWN + 1)

  // A failed read is not "no edits": say so.
  if (readFailed(auditRes)) {
    console.error('[supervisor-profile-audit] history read failed', auditRes.error)
    return (
      <details className={DETAILS} open>
        <summary className={SUMMARY}>Edit history</summary>
        <div className="px-4 pb-3"><LoadFailedAlert what="the edit history" /></div>
      </details>
    )
  }

  const allRows = (auditRes.data ?? []) as Array<{
    id: string
    op: 'insert' | 'update' | 'delete'
    changed_at: string
    changed_by: string | null
    changed_fields: string[] | null
  }>
  const more = allRows.length > SHOWN
  const entries = allRows.slice(0, SHOWN)

  // Hide update rows whose changed_fields are entirely in the dropped allowance
  // set — those represent edits to columns that no longer have UI. Insert and
  // delete rows carry no changed_fields, so they always show.
  const visibleRows = entries.filter(
    (r) => r.op !== 'update' || !(r.changed_fields ?? []).every((f: string) => DROPPED_ALLOWANCE_FIELDS.has(f))
  )

  // Batch-fetch the email for every distinct actor so the timeline shows
  // who made each change without an N+1 round-trip per row.
  const actorIds = Array.from(new Set(visibleRows.map((e) => e.changed_by).filter(Boolean) as string[]))
  const actorMap = new Map<string, string>()
  let actorsFailed = false
  if (actorIds.length > 0) {
    // Read by the server: only the employee profile page renders this, behind requireAdmin().
    const profilesRes = await (createAdminClient() as any)
      .from('profiles')
      .select('id, email')
      .in('id', actorIds)
    actorsFailed = readFailed(profilesRes)
    if (actorsFailed) console.error('[supervisor-profile-audit] actor emails read failed', profilesRes.error)
    const profileRows = (actorsFailed ? [] : profilesRes.data ?? []) as { id: string; email: string | null }[]
    for (const p of profileRows) {
      if (p.email) actorMap.set(p.id, p.email)
    }
  }

  if (visibleRows.length === 0) {
    return (
      <details className={DETAILS}>
        <summary className={SUMMARY}>
          Edit history
        </summary>
        <p className="px-4 py-3 text-xs text-muted-foreground">No edits recorded yet.</p>
      </details>
    )
  }

  return (
    <details className={DETAILS}>
      <summary className={SUMMARY}>
        Edit history <span className="font-normal text-muted-foreground">({visibleRows.length})</span>
      </summary>
      <ul className="divide-y text-xs">
        {visibleRows.map((e) => {
          // "system" only for a null changed_by (no person made the edit); an actor whose email is unreadable is "Unknown user".
          const actor = e.changed_by ? actorMap.get(e.changed_by) ?? 'Unknown user' : 'system'
          const fields = (e.changed_fields ?? [])
            .map((f) => FIELD_LABELS[f] ?? f)
            .join(', ')
          return (
            <li key={e.id} className="grid grid-cols-1 gap-1 px-4 py-2 sm:grid-cols-[160px_140px_1fr] sm:gap-2">
              <span className="text-muted-foreground"><PhtDateTime value={e.changed_at} preset="medium" /></span>
              <span className="min-w-0 break-words text-foreground">{actor}</span>
              <span className="min-w-0 break-words text-muted-foreground">
                {e.op === 'insert' ? 'Created profile'
                  : e.op === 'delete' ? 'Deleted profile'
                  : fields || '(no field diff recorded)'}
              </span>
            </li>
          )
        })}
      </ul>
      {more && <p className="border-t px-4 py-2 text-xs text-muted-foreground">Older edits may not be listed: only the most recent records are read.</p>}
    </details>
  )
}
