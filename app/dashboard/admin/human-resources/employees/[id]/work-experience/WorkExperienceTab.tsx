// app/dashboard/admin/human-resources/employees/[id]/work-experience/WorkExperienceTab.tsx
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { loadEmployeeEpisodes } from '@/lib/episodes/load'
import EmploymentHistoryTimeline from '@/components/admin/profile/EmploymentHistoryTimeline'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import RecordTabShell from '../_shared/RecordTabShell'
import AttachmentLink from '../_shared/AttachmentLink'
import { listWorkExperience } from './queries'
import { totalSecurityMonths, formatTenure } from '@/lib/employee-profile/work-experience'
import WorkExperienceForm from './WorkExperienceForm'
import DeleteWorkExperienceButton from './DeleteWorkExperienceButton'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

function fmt(d: string | null): string {
  if (!d) return '—'
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', {
    year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC',
  })
}

export default async function WorkExperienceTab({
  employeeId, currentEmployeeId, showForm,
}: {
  employeeId: string
  currentEmployeeId: string
  showForm: boolean
}) {
  const [rows, episodes, access] = await Promise.all([
    listWorkExperience(employeeId),
    loadEmployeeEpisodes(employeeId),
    getAdminAccess(),
  ])
  const canEdit = canEditSection(access, 'human-resources')
  const nowISO = getRequestTodayPHT()
  const months = totalSecurityMonths(rows, nowISO)

  return (
    <RecordTabShell
      title="Work experience"
      slug="work-experience"
      count={rows.length}
      canEdit={canEdit}
      form={showForm && canEdit ? <WorkExperienceForm employeeId={employeeId} /> : undefined}
      context={
        <section>
          <h3 className="text-sm font-medium text-gray-700 mb-1">Employment episodes (internal)</h3>
          {episodes === null ? (
            <LoadFailedAlert what="the employment history" />
          ) : (
            <EmploymentHistoryTimeline episodes={episodes} currentEmployeeId={currentEmployeeId} />
          )}
        </section>
      }
    >
      {months > 0 && (
        <p className="text-xs text-gray-500">Total security-industry tenure: <strong>{formatTenure(months)}</strong></p>
      )}
      <p className="text-[11px] text-gray-400">
        Documentary records only. Prior-employment stints that should count toward the guard&rsquo;s
        experience are encoded in{' '}
        {/* tap-ok: inline prose link mid-sentence ("...are encoded in Previous Employment on the edit form") — 44px would break the paragraph */}
        <a href={`/dashboard/admin/human-resources/employees/${employeeId}/edit#prior-employment`} className="text-blue-600 hover:underline">
          Previous Employment
        </a>{' '}
        on the edit form.
      </p>
      {rows.length === 0 ? (
        <p className="text-sm text-gray-500">No prior work experience on file.</p>
      ) : (
        <ul className="space-y-2">
          {rows.map((r) => (
            <li key={r.id} className="rounded border border-gray-200 bg-white p-3 text-sm">
              <div className="flex justify-between items-baseline gap-2">
                <strong className="text-gray-900">
                  {r.employer_name}{r.position_title ? ` — ${r.position_title}` : ''}
                </strong>
                <span className="text-xs text-gray-500">{fmt(r.start_date)} → {r.end_date ? fmt(r.end_date) : 'present'}</span>
              </div>
              {r.location && <p className="text-xs text-gray-500">{r.location}</p>}
              {r.is_security_related && <span className="text-[11px] text-green-700">Security-industry</span>}
              {r.responsibilities && <p className="text-gray-700 mt-1">{r.responsibilities}</p>}
              {r.reason_for_leaving && <p className="text-xs text-gray-500 mt-1">Left: {r.reason_for_leaving}</p>}
              <div className="mt-1 flex items-center gap-3">
                {r.attachment_path && <AttachmentLink area="work-experience" employeeId={employeeId} path={r.attachment_path} ariaLabel="Open work-experience attachment">View attachment</AttachmentLink>}
                {canEdit && <DeleteWorkExperienceButton employeeId={employeeId} id={r.id} />}
              </div>
            </li>
          ))}
        </ul>
      )}
    </RecordTabShell>
  )
}
