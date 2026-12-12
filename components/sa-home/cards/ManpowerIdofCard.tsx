import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { getSaManpowerVsIdof } from '@/lib/dashboard/role-home/fetchers/sa/manpower-idof'
import { detachmentIdsForClientFilter } from '@/lib/dashboard/role-home/fetchers/sa/scope'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

/**
 * Manpower vs IDOF card: shows understaffed detachment count using the
 * existing coverage reader (invariant #3 — IDOF is the headcount source).
 *
 * Detachment scope:
 *   all         → ctx.detachmentIds (full SA scope)
 *   specific    → store-derived detachmentIds in that client bucket UNION scoped detachments whose own client
 *                 buckets to it (ctx.sa.detachmentClients) — Planet Sports stores may carry a NULL
 *                 detachment_id, so the stores alone would scope a PS head / PS SA to nothing.
 *
 * Works for 'Other' (no per-client loaders involved).
 */
export default async function ManpowerIdofCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const clientFilter = ctx.sa?.clientFilter ?? 'all'

  let dets: { id: string; name: string }[]

  if (clientFilter === 'all') {
    // Full scope: pass all detachmentIds; name is display-only so '' is fine
    dets = ctx.detachmentIds.map((id) => ({ id, name: '' }))
  } else {
    // Name is display-only; '' is fine here too.
    dets = detachmentIdsForClientFilter({
      clientFilter,
      detachmentIds: ctx.detachmentIds,
      stores: ctx.sa?.stores ?? [],
      detachmentClients: ctx.sa?.detachmentClients ?? {},
    }).map((id) => ({ id, name: '' }))
  }

  const { understaffed, total } = await getSaManpowerVsIdof(supabase, dets)
  const severity = understaffed > 0 ? 'danger' : 'ok'

  return (
    <CardShell
      cardKey="sa-manpower-idof"
      title="Manpower vs IDOF"
      subtitle="understaffed sites now"
      heroNum={understaffed}
      severity={severity}
    >
      {understaffed === 0 ? (
        <p className="text-sm text-gray-400 py-1">All {total} site{total === 1 ? '' : 's'} at full strength.</p>
      ) : (
        <p className="text-sm text-gray-700 py-1">
          {understaffed} of {total} site{total === 1 ? '' : 's'} below IDOF.
        </p>
      )}
    </CardShell>
  )
}
