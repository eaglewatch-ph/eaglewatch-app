// app/dashboard/admin/human-resources/employees/[id]/work-experience/WorkExperienceTab.tsx
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { loadEmployeeEpisodes } from '@/lib/episodes/load'
import EmploymentHistoryTimeline from '@/components/admin/profile/EmploymentHistoryTimeline'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import RecordTabShell from '../_shared/RecordTabShell'
import { listWorkExperience } from './queries'
import { totalSecurityMonths, formatTenure } from '@/lib/employee-profile/work-experience'
import WorkExperienceForm from './WorkExperienceForm'
import WorkExperienceTable from './WorkExperienceTable'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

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
  // A failed read shows only the alert: no "No prior work experience on file.", no "(0)" count and no Add form for a list that did not load.
  if (rows === null) return <LoadFailedAlert what="the work experience records" />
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
          <h3 className="text-sm font-medium text-foreground mb-1">Employment episodes (internal)</h3>
          {episodes === null ? (
            <LoadFailedAlert what="the employment history" />
          ) : (
            <EmploymentHistoryTimeline episodes={episodes} currentEmployeeId={currentEmployeeId} />
          )}
        </section>
      }
    >
      {months > 0 && (
        <p className="text-xs text-muted-foreground">Total security-industry tenure: <strong>{formatTenure(months)}</strong></p>
      )}
      <p className="text-xs text-muted-foreground">
        Documentary records only. Prior-employment stints that should count toward the guard&rsquo;s
        experience are encoded in{' '}
        {/* tap-ok: inline prose link mid-sentence ("...are encoded in Previous Employment on the edit form") — 44px would break the paragraph */}
        <a href={`/dashboard/admin/human-resources/employees/${employeeId}/edit#prior-employment`} className="text-link hover:underline">
          Previous Employment
        </a>{' '}
        on the edit form.
      </p>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No prior work experience on file.</p>
      ) : (
        <WorkExperienceTable rows={rows} employeeId={employeeId} canEdit={canEdit} />
      )}
    </RecordTabShell>
  )
}
