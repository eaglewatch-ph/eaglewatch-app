// app/dashboard/admin/human-resources/employees/[id]/background-investigation/BackgroundInvestigationTab.tsx
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import RecordTabShell from '../_shared/RecordTabShell'
import { listBackgroundInvestigations } from './queries'
import BackgroundInvestigationForm from './BackgroundInvestigationForm'
import BackgroundInvestigationTable, { type BackgroundInvestigationRow } from './BackgroundInvestigationTable'

export default async function BackgroundInvestigationTab({
  employeeId, showForm,
}: { employeeId: string; showForm: boolean }) {
  const [rows, access] = await Promise.all([listBackgroundInvestigations(employeeId), getAdminAccess()])
  // A failed read shows only the alert: no "No background investigation on file.", no "(0)" count and no Add form for a list that did not load.
  if (rows === null) return <LoadFailedAlert what="the background investigations" />
  const canEdit = canEditSection(access, 'human-resources')
  // Project on the server: the client table gets only the fields it renders, not reference contacts, findings notes or clearance numbers.
  const tableRows: BackgroundInvestigationRow[] = rows.map((r) => ({
    id: r.id,
    nbi_clearance_date: r.nbi_clearance_date,
    nbi_clearance_number: r.nbi_clearance_number,
    police_clearance_date: r.police_clearance_date,
    barangay_clearance_date: r.barangay_clearance_date,
    drug_test_date: r.drug_test_date,
    drug_test_result: r.drug_test_result,
    neighborhood_check_done: r.neighborhood_check_done,
    reference_names: r.character_references.map((ref) => ref.name),
    conducted_by: r.conducted_by,
    overall_status: r.overall_status,
    findings_summary: r.findings_summary,
    completed_at: r.completed_at,
    attachment_path: r.attachment_path,
  }))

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
        <BackgroundInvestigationTable rows={tableRows} employeeId={employeeId} canEdit={canEdit} />
      )}
    </RecordTabShell>
  )
}
