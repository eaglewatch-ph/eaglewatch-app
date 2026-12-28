import { createClient } from '@/lib/supabase/server'
import { STATUS_LABELS, type StatusTone } from '@/components/admin/queue-page/tokens'
import { timelineVisibleFields } from './timeline-fields'
import { resolveUserNames } from '@/lib/movements/resolve-user-names'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

// Columns whose value we inline in the timeline (e.g. "effective_date
// 2026-05-12 → 2026-05-13"). Anything else changing is summarized by
// column name only — keeps the timeline scannable.
// review_status only renders when the Status History strip is empty
// (pre-2026-05-20 movements) — see timeline-fields.ts.
const INLINE_DIFF_KEYS = new Set([
  'movement_type',
  'effective_date',
  'expected_return',
  'applied_to_status',
  'detachment_id',
  'reviewer_id',
  'review_status',
  'notes',
  'reviewer_notes',
  'ao_control_no',
])

const FIELD_LABEL: Record<string, string> = {
  movement_type:     'Movement type',
  effective_date:    'Effective date',
  expected_return:   'Expected return',
  applied_to_status: 'Applied to status',
  detachment_id:     'Detachment',
  reviewer_id:       'Reviewer',
  review_status:     'Status',
  reviewer_notes:    'Reviewer notes',
  notes:             'Notes',
  ao_control_no:     'Control number',
}

function fmtValue(key: string, raw: unknown, detName: Map<string, string>, userName: Map<string, string>): string {
  if (raw == null) return '—'
  if (key === 'detachment_id' && typeof raw === 'string') return detName.get(raw) ?? raw.slice(-8)
  if (key === 'reviewer_id'   && typeof raw === 'string') return userName.get(raw) ?? raw.slice(-8)
  if (key === 'review_status' && typeof raw === 'string') return STATUS_LABELS[raw as StatusTone] ?? raw
  if (typeof raw === 'boolean') return raw ? 'yes' : 'no'
  if (typeof raw === 'string') {
    // Trim long text (notes / reviewer_notes) to stay scannable.
    if (raw.length > 60) return raw.slice(0, 60) + '…'
    return raw
  }
  return JSON.stringify(raw)
}

type AuditRow = {
  id: string
  op: 'insert' | 'update' | 'delete'
  changed_by: string | null
  changed_at: string
  old_row: Record<string, unknown> | null
  new_row: Record<string, unknown> | null
  changed_fields: string[] | null
}

export default async function MovementTimeline({
  movementId,
  hasTransitions = true,
}: {
  movementId: string
  /** Whether the Status History strip has rows for this movement. When it
   *  does, review_status diffs are suppressed here (the strip owns them);
   *  when it doesn't — movements predating the 2026-05-20 transition-audit
   *  table — the timeline keeps showing review_status so the history isn't
   *  lost. Defaults to true (suppress), the pre-existing behavior. */
  hasTransitions?: boolean
}) {
  const supabase = await createClient()

  const { data: rowsRaw } = await (supabase as any)
    .from('guard_movement_audit')
    .select('id, op, changed_by, changed_at, old_row, new_row, changed_fields')
    .eq('movement_id', movementId)
    .order('changed_at', { ascending: true })

  const rows = (rowsRaw ?? []) as AuditRow[]
  if (rows.length === 0) return null

  // Resolve actor names + detachment names referenced by the timeline.
  const actorIds = Array.from(new Set(rows.map((r) => r.changed_by).filter(Boolean) as string[]))
  const reviewerIdsInDiffs = Array.from(new Set(
    rows.flatMap((r) => {
      if (r.op !== 'update' || !r.changed_fields?.includes('reviewer_id')) return []
      return [r.old_row?.reviewer_id, r.new_row?.reviewer_id].filter(Boolean) as string[]
    })
  ))
  const detIdsInDiffs = Array.from(new Set(
    rows.flatMap((r) => {
      if (r.op !== 'update' || !r.changed_fields?.includes('detachment_id')) return []
      return [r.old_row?.detachment_id, r.new_row?.detachment_id].filter(Boolean) as string[]
    })
  ))

  // Look up names: employees.user_id → full_name, then profiles fallback.
  const userIds = Array.from(new Set([...actorIds, ...reviewerIdsInDiffs]))
  const userName = await resolveUserNames(supabase as any, userIds)

  const detName = new Map<string, string>()
  if (detIdsInDiffs.length) {
    const { data: dets } = await (supabase as any)
      .from('detachments').select('id, name').in('id', detIdsInDiffs)
    for (const d of (dets ?? []) as Array<{ id: string; name: string }>) detName.set(d.id, d.name)
  }

  return (
    <div className="bg-white border border-gray-200 rounded-lg px-5 py-4">
      <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-3">Timeline</div>
      <ol className="space-y-3">
        {rows.map((r) => {
          const actor = r.changed_by ? (userName.get(r.changed_by) ?? '(unknown)') : 'System'

          if (r.op === 'insert') {
            return (
              <li key={r.id} className="flex items-start gap-3 text-sm">
                <span className="mt-0.5 inline-flex w-5 h-5 items-center justify-center rounded-full bg-emerald-100 text-emerald-700 text-xs font-bold" aria-hidden>+</span>
                <div className="flex-1">
                  <div className="text-gray-900"><span className="font-medium">Created</span> by {actor}</div>
                  <div className="text-xs text-gray-500"><PhtDateTime value={r.changed_at} preset="medium" /></div>
                </div>
              </li>
            )
          }

          if (r.op === 'delete') {
            return (
              <li key={r.id} className="flex items-start gap-3 text-sm">
                <span className="mt-0.5 inline-flex w-5 h-5 items-center justify-center rounded-full bg-rose-100 text-rose-700 text-xs font-bold" aria-hidden>−</span>
                <div className="flex-1">
                  <div className="text-gray-900"><span className="font-medium">Deleted</span> by {actor}</div>
                  <div className="text-xs text-gray-500"><PhtDateTime value={r.changed_at} preset="medium" /></div>
                </div>
              </li>
            )
          }

          // update — render per-field diffs, inlining values for interesting fields.
          const fields = timelineVisibleFields(r.changed_fields, { includeReviewStatus: !hasTransitions })
          if (fields.length === 0) return null
          return (
            <li key={r.id} className="flex items-start gap-3 text-sm">
              <span className="mt-0.5 inline-flex w-5 h-5 items-center justify-center rounded-full bg-sky-100 text-sky-700 text-xs font-bold" aria-hidden>✎</span>
              <div className="flex-1">
                <div className="text-gray-900"><span className="font-medium">Edited</span> by {actor}</div>
                <ul className="mt-1 space-y-0.5 text-xs text-gray-600">
                  {fields.map((k) => {
                    const label = FIELD_LABEL[k] ?? k
                    if (INLINE_DIFF_KEYS.has(k)) {
                      const oldVal = fmtValue(k, r.old_row?.[k], detName, userName)
                      const newVal = fmtValue(k, r.new_row?.[k], detName, userName)
                      return (
                        <li key={k}>
                          <span className="font-medium text-gray-800">{label}:</span>{' '}
                          <span className="text-gray-500 line-through">{oldVal}</span>
                          {' → '}
                          <span className="text-gray-900">{newVal}</span>
                        </li>
                      )
                    }
                    return <li key={k}><span className="text-gray-800">{label}</span> updated</li>
                  })}
                </ul>
                <div className="text-xs text-gray-500 mt-1"><PhtDateTime value={r.changed_at} preset="medium" /></div>
              </div>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
