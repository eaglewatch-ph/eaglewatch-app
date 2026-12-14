// app/dashboard/admin/human-resources/employees/[id]/background-investigation/BackgroundInvestigationTab.tsx
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import RecordTabShell from '../_shared/RecordTabShell'
import { listBackgroundInvestigations } from './queries'
import BackgroundInvestigationForm from './BackgroundInvestigationForm'
import BackgroundInvestigationTable from './BackgroundInvestigationTable'

export default async function BackgroundInvestigationTab({
  employeeId, showForm,
}: { employeeId: string; showForm: boolean }) {
  const [rows, access] = await Promise.all([listBackgroundInvestigations(employeeId), getAdminAccess()])
  // A failed read shows only the alert: no "No background investigation on file.", no "(0)" count and no Add form for a list that did not load.
  if (rows === null) return <LoadFailedAlert what="the background investigations" />
  const canEdit = canEditSection(access, 'human-resources')

  return (
    <RecordTabShell
      title="Background investigation"
      slug="background-investigation"
      count={rows.length}
      canEdit={canEdit}
      form={showForm && canEdit ? <BackgroundInvestigationForm employeeId={employeeId} /> : undefined}
    >
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No background investigation on file.</p>
      ) : (
        <BackgroundInvestigationTable rows={rows} employeeId={employeeId} canEdit={canEdit} />
      )}
    </RecordTabShell>
  )
}
