// app/dashboard/admin/human-resources/employees/[id]/appraisals/AppraisalsTab.tsx
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import RecordTabShell from '../_shared/RecordTabShell'
import { listAppraisals } from './queries'
import AppraisalForm from './AppraisalForm'
import AppraisalsTable from './AppraisalsTable'

export default async function AppraisalsTab({
  employeeId, showForm,
}: { employeeId: string; showForm: boolean }) {
  const [rows, access] = await Promise.all([listAppraisals(employeeId), getAdminAccess()])
  // A failed read shows only the alert: no "No appraisals on file.", no "(0)" count and no Add form for a list that did not load.
  if (rows === null) return <LoadFailedAlert what="the appraisals" />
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
        <p className="text-sm text-muted-foreground">No appraisals on file.</p>
      ) : (
        <AppraisalsTable rows={rows} employeeId={employeeId} canEdit={canEdit} />
      )}
    </RecordTabShell>
  )
}
