import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { getSaUirQueueCount } from '@/lib/dashboard/role-home/fetchers/sa/uir-queue'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'
import { SaUirNewPill } from './SaUirNewPill'

export default async function UirQueueCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const { pending, forRevision } = await getSaUirQueueCount(supabase, {
    storeIds: ctx.sa?.storeIds ?? [],
    detachmentIds: ctx.detachmentIds,
  })
  const actionable = pending + forRevision

  // Build a subtitle that reflects what's included.
  // 'for_revision' rows also need SA action (Approve or Reject them).
  const subtitle =
    pending > 0 && forRevision > 0
      ? `${pending} pending · ${forRevision} for revision`
      : pending > 0
        ? 'pending review'
        : forRevision > 0
          ? 'for revision — needs action'
          : 'no items need action'

  return (
    <CardShell
      cardKey="sa-uir-queue"
      title="UIR review queue"
      subtitle={subtitle}
      heroNum={actionable}
      severity={actionable > 0 ? 'warn' : 'ok'}
      viewAllHref="/dashboard/reports/securityassistant/uir"
    >
      <SaUirNewPill storeIds={ctx.sa?.storeIds ?? []} detachmentIds={ctx.detachmentIds} />
      {actionable === 0 ? (
        <p className="text-sm text-gray-400 py-1">All caught up.</p>
      ) : (
        <p className="text-sm text-gray-700 py-1">{actionable} awaiting your review.</p>
      )}
    </CardShell>
  )
}
