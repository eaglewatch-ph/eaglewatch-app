import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { getGuardsOnTerminatedDetachments } from '@/lib/dashboard/guards-on-terminated-detachments'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const PREVIEW_LIMIT = 6

/**
 * SA-home card: guards in the SA's own scope who are still assigned to a
 * terminated detachment. Their sound-offs vanish from the manhour grid as
 * "unmatched" until they're moved to an active detachment. SAs can't reassign
 * directly (that's an admin write), so this is an awareness surface — the SA
 * sees it without waiting for the guard to report it, and escalates to admin.
 */
export default async function GuardsOnTerminatedDetachmentsCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()

  let rows
  try {
    rows = await getGuardsOnTerminatedDetachments(supabase, { detachmentIds: ctx.detachmentIds })
  } catch {
    return (
      <CardShell cardKey="sa-guards-terminated" title="Terminated-detachment guards" subtitle="need reassignment">
        <p className="text-sm text-gray-400 py-1">Couldn&apos;t load this right now.</p>
      </CardShell>
    )
  }

  const count = rows.length
  const preview = rows.slice(0, PREVIEW_LIMIT)

  return (
    <CardShell
      cardKey="sa-guards-terminated"
      title="Terminated-detachment guards"
      subtitle="need reassignment"
      heroNum={count}
      severity={count > 0 ? 'warn' : 'ok'}
    >
      {count === 0 ? (
        <p className="text-sm text-gray-400 py-1">All your guards are on active detachments.</p>
      ) : (
        <div className="space-y-1.5 py-0.5">
          <ul className="space-y-1">
            {preview.map((g) => (
              <li key={g.id} className="text-sm leading-tight">
                <span className="font-medium text-gray-900">{g.full_name ?? '(no name)'}</span>
                {g.detachment_name && (
                  <span className="text-gray-500"> — {g.detachment_name}</span>
                )}
              </li>
            ))}
          </ul>
          {count > preview.length && (
            <p className="text-xs text-gray-400">+{count - preview.length} more</p>
          )}
          <p className="text-xs text-amber-700 pt-1">
            Their detachment is terminated — ask an admin to reassign them so their sound-offs count again.
          </p>
        </div>
      )}
    </CardShell>
  )
}
