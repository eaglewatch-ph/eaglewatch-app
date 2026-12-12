// app/dashboard/admin/human-resources/employees/[id]/appraisals/AppraisalsTab.tsx
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import RecordTabShell from '../_shared/RecordTabShell'
import AttachmentLink from '../_shared/AttachmentLink'
import { listAppraisals } from './queries'
import { averageCriteriaScore } from '@/lib/employee-profile/appraisals'
import AppraisalForm from './AppraisalForm'
import AppraisalRowActions from './AppraisalRowActions'

const REC_LABEL: Record<string, string> = {
  retain: 'Retain', promote: 'Promote', retrain: 'Retrain', separate: 'Separate',
}
function fmt(d: string | null): string {
  if (!d) return '—'
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })
}

export default async function AppraisalsTab({
  employeeId, showForm,
}: { employeeId: string; showForm: boolean }) {
  const [rows, access] = await Promise.all([listAppraisals(employeeId), getAdminAccess()])
  const canEdit = canEditSection(access, 'human-resources')

  return (
    <RecordTabShell
      title="Appraisals"
      slug="appraisals"
      count={rows.length}
      canEdit={canEdit}
      form={showForm && canEdit ? <AppraisalForm employeeId={employeeId} /> : undefined}
    >
      {rows.length === 0 ? (
        <p className="text-sm text-gray-500">No appraisals on file.</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((r) => {
            const avg = averageCriteriaScore(r.criteria_scores)
            return (
              <li key={r.id} className="rounded border border-gray-200 bg-white p-3 text-sm">
                <div className="flex justify-between items-baseline gap-2">
                  <strong className="text-gray-900">{fmt(r.period_start)} – {fmt(r.period_end)}</strong>
                  <span className="text-xs text-gray-500">
                    {r.overall_rating != null ? `Overall ${r.overall_rating}` : avg != null ? `Avg ${avg}` : ''}
                    {r.appraiser_name ? ` · ${r.appraiser_name}` : ''}
                  </span>
                </div>
                {r.recommendation && <p className="text-xs text-gray-600 mt-1">Recommendation: {REC_LABEL[r.recommendation] ?? r.recommendation}</p>}
                {r.strengths && <p className="text-gray-700 mt-1"><span className="text-gray-500">Strengths:</span> {r.strengths}</p>}
                {r.areas_for_improvement && <p className="text-gray-700 mt-0.5"><span className="text-gray-500">Improve:</span> {r.areas_for_improvement}</p>}
                <div className="mt-1 flex items-center gap-3">
                  {r.acknowledged_at && <span className="text-[11px] text-green-700">Acknowledged {fmt(r.acknowledged_at)}</span>}
                  {r.attachment_path && <AttachmentLink area="appraisals" employeeId={employeeId} path={r.attachment_path} ariaLabel="Open appraisal attachment">View attachment</AttachmentLink>}
                  {canEdit && <AppraisalRowActions employeeId={employeeId} id={r.id} acknowledged={!!r.acknowledged_at} />}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </RecordTabShell>
  )
}
