import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import RecordTabShell from '../_shared/RecordTabShell'
import { listUniformReleases } from './queries'
import { peso, uniformSummary } from '@/lib/employee-profile/uniform-releases'
import UniformReleaseForm from './UniformReleaseForm'
import UniformReleasesTable from './UniformReleasesTable'

export default async function UniformReleasesTab({
  employeeId, showForm,
}: { employeeId: string; showForm: boolean }) {
  const [rows, access] = await Promise.all([listUniformReleases(employeeId), getAdminAccess()])
  // A failed read shows only the alert: no "No uniform items issued.", no "(0)" count, no summary and no Add form for a list that did not load.
  if (rows === null) return <LoadFailedAlert what="the uniform releases" />
  const canEdit = canEditSection(access, 'human-resources')
  const summary = uniformSummary(rows)

  return (
    <RecordTabShell
      title="Uniform releases"
      slug="uniform-releases"
      count={rows.length}
      canEdit={canEdit}
      form={showForm && canEdit ? <UniformReleaseForm employeeId={employeeId} /> : undefined}
    >
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No uniform items issued.</p>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            {summary.issuedCount} item(s) issued · {summary.outstandingCount} outstanding · {peso(summary.totalValue)} total value
          </p>
          <UniformReleasesTable rows={rows} employeeId={employeeId} canEdit={canEdit} />
        </>
      )}
    </RecordTabShell>
  )
}
