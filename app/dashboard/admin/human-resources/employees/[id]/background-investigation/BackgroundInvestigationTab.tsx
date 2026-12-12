// app/dashboard/admin/human-resources/employees/[id]/background-investigation/BackgroundInvestigationTab.tsx
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import RecordTabShell from '../_shared/RecordTabShell'
import AttachmentLink from '../_shared/AttachmentLink'
import { listBackgroundInvestigations } from './queries'
import { clearanceCompleteness } from '@/lib/employee-profile/background-investigation'
import BackgroundInvestigationForm from './BackgroundInvestigationForm'
import DeleteBackgroundInvestigationButton from './DeleteBackgroundInvestigationButton'

const STATUS_CLS: Record<string, string> = {
  pending: 'bg-gray-100 text-gray-700',
  in_progress: 'bg-amber-100 text-amber-800',
  cleared: 'bg-green-100 text-green-800',
  flagged: 'bg-red-100 text-red-800',
}
function fmt(d: string | null): string {
  if (!d) return '—'
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })
}

export default async function BackgroundInvestigationTab({
  employeeId, showForm,
}: { employeeId: string; showForm: boolean }) {
  const [rows, access] = await Promise.all([listBackgroundInvestigations(employeeId), getAdminAccess()])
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
        <p className="text-sm text-gray-500">No background investigation on file.</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((r) => {
            const c = clearanceCompleteness(r)
            return (
              <li key={r.id} className="rounded border border-gray-200 bg-white p-3 text-sm">
                <div className="flex justify-between items-baseline gap-2">
                  <span className={`text-xs px-2 py-0.5 rounded-full ${STATUS_CLS[r.overall_status] ?? 'bg-gray-100 text-gray-700'}`}>
                    {r.overall_status.replace('_', ' ')}
                  </span>
                  <span className="text-xs text-gray-500">Clearances {c.done}/{c.total}{c.missing.length ? ` · missing: ${c.missing.join(', ')}` : ''}</span>
                </div>
                <div className="text-xs text-gray-600 mt-1 grid grid-cols-2 gap-x-4">
                  <span>NBI: {fmt(r.nbi_clearance_date)}{r.nbi_clearance_number ? ` (${r.nbi_clearance_number})` : ''}</span>
                  <span>Police: {fmt(r.police_clearance_date)}</span>
                  <span>Barangay: {fmt(r.barangay_clearance_date)}</span>
                  <span>Drug test: {fmt(r.drug_test_date)}{r.drug_test_result ? ` — ${r.drug_test_result}` : ''}</span>
                </div>
                {r.character_references.length > 0 && (
                  <p className="text-xs text-gray-600 mt-1">References: {r.character_references.map((ref) => ref.name).join(', ')}</p>
                )}
                {r.findings_summary && <p className="text-gray-700 mt-1">{r.findings_summary}</p>}
                {r.conducted_by && <p className="text-[11px] text-gray-500 mt-1">Conducted by {r.conducted_by}{r.completed_at ? ` · completed ${fmt(r.completed_at)}` : ''}</p>}
                <div className="mt-1 flex items-center gap-3">
                  {r.attachment_path && <AttachmentLink area="background-investigation" employeeId={employeeId} path={r.attachment_path} ariaLabel="Open background-investigation attachment">View attachment</AttachmentLink>}
                  {canEdit && <DeleteBackgroundInvestigationButton employeeId={employeeId} id={r.id} />}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </RecordTabShell>
  )
}
