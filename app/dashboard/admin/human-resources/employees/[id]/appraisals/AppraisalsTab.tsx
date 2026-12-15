// app/dashboard/admin/human-resources/employees/[id]/appraisals/AppraisalsTab.tsx
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import RecordTabShell from '../_shared/RecordTabShell'
import { listAppraisals } from './queries'
import AppraisalForm from './AppraisalForm'
import AppraisalsTable, { type AppraisalRow } from './AppraisalsTable'
import { averageCriteriaScore } from '@/lib/employee-profile/appraisals'

export default async function AppraisalsTab({
  employeeId, showForm,
}: { employeeId: string; showForm: boolean }) {
  const [rows, access] = await Promise.all([listAppraisals(employeeId), getAdminAccess()])
  // A failed read shows only the alert: no "No appraisals on file.", no "(0)" count and no Add form for a list that did not load.
  if (rows === null) return <LoadFailedAlert what="the appraisals" />
  const canEdit = canEditSection(access, 'human-resources')
  // Project on the server: the client table gets only the fields it renders, with the rating already worked out (no criteria scores).
  const tableRows: AppraisalRow[] = rows.map((r) => {
    const avg = r.overall_rating == null ? averageCriteriaScore(r.criteria_scores) : null
    return {
      id: r.id,
      period_start: r.period_start,
      period_end: r.period_end,
      rating: r.overall_rating != null ? `Overall ${r.overall_rating}` : avg != null ? `Avg ${avg}` : '—',
      appraiser_name: r.appraiser_name,
      recommendation: r.recommendation,
      strengths: r.strengths,
      areas_for_improvement: r.areas_for_improvement,
      attachment_path: r.attachment_path,
      acknowledged_at: r.acknowledged_at,
    }
  })

  return (
    <RecordTabShell
      title="Appraisals"
      slug="appraisals"
      count={rows.length}
      canEdit={canEdit}
      form={showForm && canEdit ? <AppraisalForm employeeId={employeeId} /> : undefined}
    >
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No appraisals on file.</p>
      ) : (
        <AppraisalsTable rows={tableRows} employeeId={employeeId} canEdit={canEdit} />
      )}
    </RecordTabShell>
  )
}
