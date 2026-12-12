import { Suspense } from 'react'
import { createClient } from '@/lib/supabase/server'
import PendingShiftChangeRow from './PendingShiftChangeRow'
import { dutyWindowError } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

type PendingRow = {
  id: string
  shift: 'ds' | 'ns'
  requested_start: string | null
  requested_end: string | null
  old_start: string | null
  old_end: string | null
  proof_url: string
  requested_by: string
  requested_at: string
}

function trim(t: string | null): string {
  if (!t) return '—'
  return t.length >= 5 ? t.slice(0, 5) : t
}

type Props = {
  detachmentId: string
  /** Affordance only — approveShiftChange/rejectShiftChange carry the real
   *  `requireSectionEdit('master-lists')` gate. False for an admin whose
   *  classification is read-only on master-lists. */
  canEdit?: boolean
}

/** Suspense boundary lives here rather than at the call site so the two reads
 *  below can't hold up the detachment page's shell — this panel is passed into
 *  the client `DetachmentForm` as a slot, and an un-suspended async slot blocks
 *  the whole RSC response (the profile's other cards already stream this way).
 *  fallback is `null`, not a skeleton: the panel renders nothing at all in the
 *  common case (no pending requests), so a skeleton would flash a card that
 *  then vanishes. */
export default function PendingShiftChangesPanel(props: Props) {
  return (
    <Suspense fallback={null}>
      <PendingShiftChangesBody {...props} />
    </Suspense>
  )
}

async function PendingShiftChangesBody({ detachmentId, canEdit = true }: Props) {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: rows } = await (supabase as any)
    .from('detachment_shift_change_requests')
    .select('id, shift, requested_start, requested_end, old_start, old_end, proof_url, requested_by, requested_at')
    .eq('detachment_id', detachmentId)
    .eq('status', 'pending')
    .order('requested_at', { ascending: false })

  const pending = (rows ?? []) as PendingRow[]
  if (pending.length === 0) return null

  // Resolve requester names + signed URLs for the proof photos.
  const requesterIds = Array.from(new Set(pending.map((p) => p.requested_by)))
  const { data: profs } = await supabase
    .from('profiles')
    .select('id, full_name')
    .in('id', requesterIds as never)
  const nameById = new Map(
    ((profs ?? []) as { id: string; full_name: string | null }[])
      .map((p) => [p.id, p.full_name ?? 'Unknown user']),
  )
  const resolveProof = (path: string) =>
    path.startsWith('http') ? path : supabase.storage.from('photos').getPublicUrl(path).data.publicUrl

  return (
    <div className="bg-amber-50 border border-amber-300 rounded-xl overflow-hidden">
      <div className="px-4 py-2.5 bg-amber-100 border-b border-amber-200">
        <h3 className="text-sm font-semibold text-amber-900">
          Pending shift-time approvals ({pending.length})
        </h3>
        <p className="text-xs text-amber-800 mt-0.5">
          Submitted by an SA — review the proof photo and approve or reject. Approving applies the change immediately and records the audit entry below.
        </p>
      </div>
      <ul className="divide-y divide-amber-200">
        {pending.map((row) => (
          <PendingShiftChangeRow
            key={row.id}
            id={row.id}
            shiftLabel={row.shift === 'ds' ? 'Day shift' : 'Night shift'}
            requesterName={nameById.get(row.requested_by) ?? 'Unknown user'}
            requestedAt={row.requested_at}
            oldRange={`${trim(row.old_start)} – ${trim(row.old_end)}`}
            newRange={`${trim(row.requested_start)} – ${trim(row.requested_end)}`}
            proofUrl={resolveProof(row.proof_url)}
            windowError={dutyWindowError(row.requested_start, row.requested_end)}
            canEdit={canEdit}
          />
        ))}
      </ul>
    </div>
  )
}
