// MovementStatusHistory.tsx
//
// Dedicated "Status History" strip on the movement detail page: a readable
// timeline of review_status transitions from guard_movement_transition_audit
// (who, from→to, reason, role, when). The sole owner of status-change display
// (the row-diff MovementTimeline suppresses review_status).

import { createClient } from '@/lib/supabase/server'
import { STATUS_LABELS, type StatusTone } from '@/components/admin/queue-page/tokens'
import { formatTransitionLine } from './status-history-format'
import { resolveUserNames } from '@/lib/movements/resolve-user-names'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

type TransitionRow = {
  id: string
  from_status: string | null
  to_status: string
  actor_id: string | null
  actor_role: string
  reason: string | null
  occurred_at: string
}

function statusLabel(s: string): string {
  return STATUS_LABELS[s as StatusTone] ?? s
}

export default async function MovementStatusHistory({ movementId }: { movementId: string }) {
  const supabase = await createClient()

  const { data: rowsRaw } = await (supabase as any)
    .from('guard_movement_transition_audit')
    .select('id, from_status, to_status, actor_id, actor_role, reason, occurred_at')
    .eq('movement_id', movementId)
    .order('occurred_at', { ascending: true })

  const rows = (rowsRaw ?? []) as TransitionRow[]
  if (rows.length === 0) return null

  const userName = await resolveUserNames(supabase as any, rows.map((r) => r.actor_id).filter(Boolean) as string[])

  return (
    <div className="bg-white border border-gray-200 rounded-lg px-5 py-4">
      <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-3">Status History</div>
      <ol className="space-y-3">
        {rows.map((r) => {
          const actorName = r.actor_id ? (userName.get(r.actor_id) ?? null) : null
          const line = formatTransitionLine({
            fromStatus: r.from_status,
            toStatus: r.to_status,
            toLabel: statusLabel(r.to_status),
            actorName,
            actorRole: r.actor_role,
            reason: r.reason,
          })
          return (
            <li key={r.id} className="flex items-start gap-3 text-sm">
              <span className="mt-1 inline-block w-2 h-2 rounded-full bg-gray-300 shrink-0" aria-hidden />
              <div className="flex-1">
                <div className="text-gray-900">
                  {line.text}
                  {line.roleLabel && (
                    <span className="ml-2 inline-flex items-center rounded-full bg-gray-100 px-1.5 py-0.5 text-[11px] font-medium text-gray-600 align-middle">
                      {line.roleLabel}
                    </span>
                  )}
                </div>
                <div className="text-xs text-gray-500"><PhtDateTime value={r.occurred_at} preset="medium" /></div>
              </div>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
