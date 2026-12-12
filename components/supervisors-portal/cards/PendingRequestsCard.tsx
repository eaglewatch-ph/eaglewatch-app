import { CardShell } from '@/components/dashboard/CardShell'
import { CardItemList } from '@/components/dashboard/CardItemList'
import { getRequestsForSupervisor } from '@/lib/guard-requests/queries'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'
import { REQUEST_TYPE_LABEL, type RequestType } from '@/lib/guard-requests/types'

const fmtDate = (d: string | null): string =>
  d ? new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' }) : ''

export default async function PendingRequestsCard({ ctx }: { ctx: RoleHomeContext }) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const all: any[] = ctx.detachmentIds.length
    ? await getRequestsForSupervisor(ctx.detachmentIds, { sinceDays: 365 })
    : []
  const open = all.filter((r) => r.status === 'pending' || r.status === 'flagged')
  const items = open.slice(0, 3).map((r) => ({
    id: r.id as string,
    name: (r.employees?.full_name as string) ?? 'Guard',
    subText: `${REQUEST_TYPE_LABEL[r.request_type as RequestType] ?? r.request_type} · ${fmtDate(r.start_date)}`,
    rightLabel: r.status === 'flagged' ? 'Flagged' : 'Pending',
    rightSeverity: (r.status === 'flagged' ? 'warn' : 'ok') as 'warn' | 'ok',
  }))
  return (
    <CardShell
      cardKey="sup-pending-requests"
      title="Requests"
      subtitle="awaiting decision"
      heroNum={open.length}
      severity={open.length > 0 ? 'warn' : 'ok'}
      viewAllHref="/dashboard/supervisors-portal/roster"
    >
      <CardItemList items={items} emptyMessage="No pending requests." maxVisible={3} />
    </CardShell>
  )
}
