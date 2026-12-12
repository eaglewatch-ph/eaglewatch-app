import { CardShell } from '@/components/dashboard/CardShell'
import { CardItemList } from '@/components/dashboard/CardItemList'
import { listDarRows } from '@/lib/dar/list-dar-rows'
import { computeComplianceSummary } from '@/lib/dar/compliance-summary'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const DAR_STATUS_LABEL: Record<string, string> = {
  submitted: 'Submitted', draft: 'Draft', not_started: 'Not started',
  overshoot_blocked: 'Overshoot blocked', past_deadline: 'Past deadline',
}

export default async function DarDetailCard({ ctx }: { ctx: RoleHomeContext }) {
  if (ctx.detachmentIds.length === 0) {
    return (
      <CardShell cardKey="sup-dar-detail" title="Today's DAR" subtitle="submitted today" heroNum="0/0">
        <p className="text-sm text-slate-500">No detachments in scope.</p>
      </CardShell>
    )
  }
  const rows = await listDarRows({ date: getRequestTodayPHT(), today: getRequestTodayPHT(), detachmentIds: ctx.detachmentIds, enrollmentFilter: 'enrolled-only' })
  const summary = computeComplianceSummary(rows)
  const unsubmitted = rows.filter((r) => r.dar_status !== 'submitted')
  const items = unsubmitted.map((r) => ({
    id: r.detachment_id,
    name: r.detachment_name,
    subText: r.supervisor_warning
      ? `${DAR_STATUS_LABEL[r.dar_status] ?? r.dar_status} · needs covering supervisor`
      : (DAR_STATUS_LABEL[r.dar_status] ?? r.dar_status),
    rightSeverity: (r.dmc_overdue ? 'danger' : 'warn') as 'danger' | 'warn',
  }))
  return (
    <CardShell
      cardKey="sup-dar-detail"
      title="Today's DAR"
      subtitle="submitted today"
      heroNum={`${summary.submittedCount}/${summary.totalEnrolled}`}
      severity={summary.overdueCount > 0 ? 'danger' : unsubmitted.length > 0 ? 'warn' : 'ok'}
      viewAllHref="/dashboard/supervisors-portal/daily-reports"
    >
      <CardItemList
        items={items}
        emptyMessage={summary.totalEnrolled === 0 ? 'No DAR-enrolled sites in scope.' : 'All enrolled sites submitted today. 🎉'}
        maxVisible={5}
      />
    </CardShell>
  )
}
