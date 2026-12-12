import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { CardItemList } from '@/components/dashboard/CardItemList'
import { getMyGuardRequests } from '@/lib/dashboard/role-home/fetchers/guard/requests'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'
import { REQUEST_TYPE_LABEL, type RequestType } from '@/lib/guard-requests/types'

export default async function RequestsCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const r = ctx.employeeId
    ? await getMyGuardRequests(supabase, ctx.employeeId)
    : { pending: 0, flagged: 0, active: 0, latest: [] }
  const actionItems = r.pending + r.flagged
  const items = r.latest.map((x) => ({
    id: x.id, name: REQUEST_TYPE_LABEL[x.type as RequestType] ?? x.type,
    subText: x.status === 'flagged'
      ? 'Needs resubmission'
      : x.startDate ? `${x.status} · from ${x.startDate}` : x.status,
  }))
  return (
    <CardShell cardKey="gd-requests" title="My requests" subtitle="need action"
      heroNum={actionItems} severity={actionItems > 0 ? 'warn' : 'ok'}>
      <CardItemList items={items} emptyMessage="No active requests." maxVisible={3} />
    </CardShell>
  )
}
