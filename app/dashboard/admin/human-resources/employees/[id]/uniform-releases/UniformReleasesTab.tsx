import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import RecordTabShell from '../_shared/RecordTabShell'
import AttachmentLink from '../_shared/AttachmentLink'
import { listUniformReleases } from './queries'
import { uniformSummary } from '@/lib/employee-profile/uniform-releases'
import UniformReleaseForm from './UniformReleaseForm'
import ReturnUniformReleaseButton from './ReturnUniformReleaseButton'
import DeleteUniformReleaseButton from './DeleteUniformReleaseButton'

function fmt(d: string | null): string {
  if (!d) return '—'
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })
}
function peso(n: number): string {
  return `₱${n.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export default async function UniformReleasesTab({
  employeeId, showForm,
}: { employeeId: string; showForm: boolean }) {
  const [rows, access] = await Promise.all([listUniformReleases(employeeId), getAdminAccess()])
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
        <p className="text-sm text-gray-500">No uniform items issued.</p>
      ) : (
        <>
          <p className="text-xs text-gray-500">
            {summary.issuedCount} item(s) issued · {summary.outstandingCount} outstanding · {peso(summary.totalValue)} total value
          </p>
          <ul className="space-y-2 mt-2">
            {rows.map((r) => (
              <li key={r.id} className="rounded border border-gray-200 bg-white p-3 text-sm">
                <div className="flex justify-between items-baseline gap-2">
                  <span className="font-medium text-gray-800">
                    {r.item_name}
                    {r.item_category ? <span className="text-gray-400 font-normal"> · {r.item_category}</span> : null}
                    {r.size ? <span className="text-gray-400 font-normal"> · size {r.size}</span> : null}
                  </span>
                  <span className="text-xs text-gray-500">×{r.quantity}{r.unit_value != null ? ` · ${peso(r.unit_value)}` : ''}</span>
                </div>
                <div className="text-xs text-gray-600 mt-1">
                  Issued {fmt(r.issued_at)}{r.condition_on_issue ? ` (${r.condition_on_issue})` : ''}
                  {r.returned_at
                    ? <span className="text-green-700"> · Returned {fmt(r.returned_at)}{r.return_condition ? ` (${r.return_condition})` : ''}</span>
                    : <span className="text-amber-700"> · Outstanding</span>}
                </div>
                {r.remarks && <p className="text-gray-700 mt-1">{r.remarks}</p>}
                <p className="text-[11px] text-gray-500 mt-1">Recorded by {r.created_by_name}</p>
                <div className="mt-1 flex items-center gap-3">
                  {r.attachment_path && <AttachmentLink area="uniform-releases" employeeId={employeeId} path={r.attachment_path} ariaLabel="Open uniform-release attachment">View attachment</AttachmentLink>}
                  {canEdit && !r.returned_at && <ReturnUniformReleaseButton employeeId={employeeId} id={r.id} />}
                  {canEdit && <DeleteUniformReleaseButton employeeId={employeeId} id={r.id} />}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </RecordTabShell>
  )
}
