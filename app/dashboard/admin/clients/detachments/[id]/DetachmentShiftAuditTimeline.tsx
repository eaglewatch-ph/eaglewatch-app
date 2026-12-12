import { Suspense } from 'react'
import Link from 'next/link'
import { TAP_MD } from '@/lib/ui/tap-target'
import { createClient } from '@/lib/supabase/server'
import { Skeleton } from '@/components/ui/skeleton'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { FORMER_REVIEWER_NAME } from '@/lib/shift-audit/shift-change-feed'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

// Render the audit history for a detachment's duty-shift time changes.
// Reads from `detachment_shift_audit` (populated by the trg_snapshot_detachment_shift
// trigger). Mirrors the MovementTimeline pattern: chronological list with
// actor name + inline diffs per changed field.

type AuditRow = {
  id: string
  changed_at: string
  changed_by: string | null
  changed_fields: string[]
  old_row: Record<string, string | null> | null
  new_row: Record<string, string | null> | null
}

const FIELD_LABELS: Record<string, string> = {
  duty_ds_start: 'Day shift start',
  duty_ds_end: 'Day shift end',
  duty_ns_start: 'Night shift start',
  duty_ns_end: 'Night shift end',
}

function fmtTimeOrDash(v: string | null | undefined): string {
  if (!v) return '—'
  // Trim seconds for display (HH:MM:SS → HH:MM).
  return v.length >= 5 ? v.slice(0, 5) : v
}

/** Card chrome renders immediately; only the history list suspends. Same shape
 *  as DetachmentExitTimingPanel — the boundary lives with the component because
 *  this is passed into the client `DetachmentForm` as a slot, and an
 *  un-suspended async slot blocks the whole page's RSC response. */
export default function DetachmentShiftAuditTimeline({ detachmentId }: { detachmentId: string }) {
  return (
    <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      <div className="px-4 py-2.5 bg-gray-50 border-b border-gray-200">
        <div className="flex items-baseline justify-between gap-3">
          <h3 className="text-sm font-semibold text-gray-700">Shift-time change history</h3>
          <Link href="/dashboard/admin/clients/idof/shift-changes" className={`${TAP_MD} inline-flex items-center text-xs text-blue-700 hover:underline whitespace-nowrap`}>
            See all shift-time changes
          </Link>
        </div>
        <p className="text-xs text-gray-500 mt-0.5">
          Every change to the day-shift / night-shift start or end times for this detachment.
        </p>
      </div>
      <Suspense
        fallback={
          <div className="space-y-2 px-4 py-3">
            <Skeleton className="h-4 w-48 rounded" />
            <Skeleton className="h-4 w-64 rounded" />
          </div>
        }
      >
        <ShiftAuditList detachmentId={detachmentId} />
      </Suspense>
    </div>
  )
}

export async function ShiftAuditList({ detachmentId }: { detachmentId: string }) {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: rows, error: auditError } = await (supabase as any)
    .from('detachment_shift_audit')
    .select('id, changed_at, changed_by, changed_fields, old_row, new_row')
    .eq('detachment_id', detachmentId)
    .order('changed_at', { ascending: false })
    .limit(50)

  // A failed read is not "no changes recorded": never print that on an audit trail.
  if (auditError) {
    console.error('[shift-audit-timeline] audit read failed', { detachmentId, error: auditError })
    return (
      <p role="status" className="px-4 py-6 text-sm text-amber-800">
        Shift-time history could not be loaded. Reload to try again.
      </p>
    )
  }

  const audit = (rows ?? []) as AuditRow[]

  // Review state for these (at most 50) changes. Non-admins read zero review rows through RLS, so nothing renders for them.
  const auditIds = audit.map((r) => r.id)
  // A failed read must not look like "nothing was reviewed": drop the review labels and say so.
  let reviewRows: { audit_id: string; reviewed_by: string | null; reviewed_at: string }[] = []
  let reviewsFailed = false
  if (auditIds.length > 0) {
    const { data, error } = await (supabase as any)
      .from('detachment_shift_audit_reviews')
      .select('audit_id, reviewed_by, reviewed_at')
      .in('audit_id', auditIds)
    if (error) {
      console.error('[shift-audit-timeline] review read failed', { detachmentId, error })
      reviewsFailed = true
    } else {
      reviewRows = data ?? []
    }
  }
  const reviewByAudit = new Map(reviewRows.map((r) => [r.audit_id, r]))

  // Resolve actor + reviewer display names in one batch.
  const actorIds = Array.from(
    new Set([...audit.map((r) => r.changed_by), ...[...reviewByAudit.values()].map((r) => r.reviewed_by)].filter(Boolean)),
  ) as string[]
  let nameById = new Map<string, string>()
  let namesFailed = false
  if (actorIds.length > 0) {
    // actorIds can reach 100 (50 changers + 50 reviewers): chunked, never one oversized .in().
    // selectAllInChunks throws on a failed chunk; names are decorative, so degrade to "Unknown user" instead of
    // letting the throw take down the whole detachment page.
    try {
      const profs = await selectAllInChunks<{ id: string; full_name: string | null }>(actorIds, (chunk) =>
        supabase.from('profiles').select('id, full_name').in('id', chunk as never),
      )
      nameById = new Map(profs.map((p) => [p.id, p.full_name ?? 'Unknown user']))
    } catch (e) {
      console.error('[shift-audit-timeline] names read failed', { detachmentId, error: e })
      namesFailed = true
    }
  }

  if (audit.length === 0) {
    return <p className="px-4 py-6 text-sm text-gray-400">No shift-time changes recorded yet.</p>
  }

  return (
    <>
    {reviewsFailed && (
      <p role="status" className="px-4 py-2 text-xs text-amber-800 bg-amber-50 border-b border-amber-200">
        Review status could not be loaded, so reviewed changes are not labelled here. Reload to try again.
      </p>
    )}
    {namesFailed && (
      <p role="status" className="px-4 py-2 text-xs text-amber-800 bg-amber-50 border-b border-amber-200">
        Names could not be loaded, so some people show as &quot;Unknown user&quot;. Reload to try again.
      </p>
    )}
      <ul className="divide-y divide-gray-100">
        {audit.map((row) => {
          const actor = row.changed_by ? (nameById.get(row.changed_by) ?? 'Unknown user') : 'System'
          const review = reviewByAudit.get(row.id)
          return (
            <li key={row.id} className="px-4 py-3">
              <div className="flex items-baseline justify-between gap-3">
                <p className="text-sm font-medium text-gray-800">{actor}</p>
                <p className="text-xs text-gray-500 whitespace-nowrap"><PhtDateTime value={row.changed_at} preset="medium" /></p>
              </div>
              <ul className="mt-1.5 space-y-0.5">
                {(row.changed_fields ?? []).map((f) => (
                  <li key={f} className="text-xs text-gray-700">
                    <span className="text-gray-500">{FIELD_LABELS[f] ?? f}:</span>{' '}
                    <span className="font-mono">{fmtTimeOrDash(row.old_row?.[f])}</span>
                    <span className="mx-1 text-gray-400">→</span>
                    <span className="font-mono text-gray-900">{fmtTimeOrDash(row.new_row?.[f])}</span>
                  </li>
                ))}
              </ul>
              {review && (
                <p className="mt-1.5 text-xs text-gray-500">
                  {/* reviewed_by is null when the reviewer's account was deleted. */}
                  Reviewed by {review.reviewed_by ? (nameById.get(review.reviewed_by) ?? 'Unknown user') : FORMER_REVIEWER_NAME} ·{' '}
                  <PhtDateTime value={review.reviewed_at} preset="medium" />
                </p>
              )}
            </li>
          )
        })}
      </ul>
    </>
  )
}
