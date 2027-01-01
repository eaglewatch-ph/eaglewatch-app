import Link from 'next/link'
import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin, getAuthUser } from '@/lib/auth'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { BackLink } from '@/components/nav/BackLink'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Button } from '@/components/ui/button'
import DeleteReportForm from './DeleteReportForm'
import { cn } from '@/lib/utils'
import { DETAIL_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { formatTravelClaim } from '@/lib/accessibility/travel-capture'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { isUuid } from '@/lib/uuid'

export const metadata = { title: 'Accessibility Report' }

/** A travel-time row: the parsed duration, with the stored text as a footnote. */
function travelRow(raw: string | null): { value: string | null; note: string | null } {
  const { display, original } = formatTravelClaim(raw)
  return { value: display || null, note: original }
}


type Report = {
  id: string
  employee_id: string
  submitted_by: string | null
  submitted_at: string
  contact_number: string | null
  civil_status: string | null
  address_line_1: string | null
  address_line_2: string | null
  city: string | null
  mode_of_transportation: string | null
  travel_time_to_detachment: string | null
  travel_time_home: string | null
  children_visit_frequency: string | null
  spouse_visit_frequency: string | null
  had_changes: boolean
  changed_fields: string[] | null
}

function fmt(iso: string): string {
  const d = new Date(iso)
  return `${d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Asia/Manila' })} ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' })}`
}

export default async function AccessibilityReportDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireAdmin()
  const { id } = await params
  // A malformed id would make Postgres reject the read (a Retry that can never work): it is a 404, same as an unknown id.
  if (!isUuid(id)) notFound()
  const supabase = await createClient()
  const user = await getAuthUser()

  const { data: report, error: reportError, status: reportStatus } = await supabase
    .from('accessibility_reports')
    .select('*')
    .eq('id', id)
    .maybeSingle<Report>()
  // A failed read is not "this report does not exist": say so, with Retry. Only a clean "no row" is a 404.
  if (reportError || (reportStatus === 0 && !report)) {
    console.error('[accessibility] report read failed', { error: reportError })
    return (
      <div className={cn(DETAIL_PAGE, 'py-4 sm:py-6 space-y-4')}>
        <BackLink href="/dashboard/admin/deployment/accessibility">Back to Accessibility</BackLink>
        <PageHeading title="Accessibility report" />
        <LoadFailedAlert what="this report" />
      </div>
    )
  }
  if (!report) notFound()

  const [{ data: emp, error: empError }, { data: submitter, error: submitterError }, { data: profile }] = await Promise.all([
    supabase.from('employees').select('id, full_name, guard_code').eq('id', report.employee_id).maybeSingle<{ id: string; full_name: string | null; guard_code: string | null }>(),
    // The address is read by the server, after requireAdmin() above.
    createAdminClient().from('profiles').select('id, email').eq('id', report.submitted_by ?? '00000000-0000-0000-0000-000000000000').maybeSingle<{ id: string; email: string }>(),
    supabase.from('profiles').select('roles, status').eq('id', user?.id ?? '').maybeSingle<{ roles: string[] | null; status: string }>(),
  ])

  // Tier, not the literal role: the backing RLS policy is still literal until the RLS admin-tier batch; profiles_elevated_implies_admin keeps them equal meanwhile.
  const isAdmin = isAdminRole(activeRolesOf(profile))
  const isSubmitter = report.submitted_by === user?.id
  const canEdit = isAdmin || isSubmitter

  const rows: { label: string; value: string | null; note?: string | null }[] = [
    { label: 'Contact Number',                         value: report.contact_number },
    { label: 'Civil Status',                           value: report.civil_status },
    ...(report.children_visit_frequency
      ? [{ label: 'Gaano kadalas nakikita ang mga anak', value: report.children_visit_frequency }]
      : []),
    ...(report.spouse_visit_frequency
      ? [{ label: 'Gaano kadalas nakikita ang asawa',    value: report.spouse_visit_frequency }]
      : []),
    { label: 'Address Line 1',                         value: report.address_line_1 },
    { label: 'Address Line 2',                         value: report.address_line_2 },
    { label: 'City',                                   value: report.city },
    { label: 'Mode of Transportation',                 value: report.mode_of_transportation },
    // Travel times read as a duration ("1h 30m") rather than the keystrokes
    // that produced them; `original` echoes the stored text back only when it
    // says something different, so a legacy "0.6" stays auditable.
    { label: 'Travel Time — Going to Detachment',      ...travelRow(report.travel_time_to_detachment) },
    { label: 'Travel Time — Going back Home',          ...travelRow(report.travel_time_home) },
  ]

  return (
    <div className={cn(DETAIL_PAGE, 'py-4 sm:py-6 space-y-4')}>
      <BreadcrumbName value={id} label={emp?.full_name} />
      <BackLink href="/dashboard/admin/deployment/accessibility">Back to Accessibility</BackLink>

      <PageHeading
        title="Accessibility report"
        caption={
          <>
            Submitted {fmt(report.submitted_at)}
            {submitter ? ` by ${submitter.email}` : submitterError ? ' (couldn\u2019t load who filed it)' : ''}.
          </>
        }
        secondary={canEdit && (
          <>
            <Button asChild variant="outline" className={TAP_MD}>
              <Link href={`/dashboard/admin/deployment/accessibility/${report.id}/edit`} className={TAP_MD}>Edit</Link>
            </Button>
            <DeleteReportForm id={report.id} />
          </>
        )}
      />

      <Panel title="Employee" titleAs="h2">
        <p className="font-semibold">{empError ? 'Couldn\u2019t load name' : emp?.full_name ?? '—'}</p>
        {emp?.guard_code && (
          <p className="mt-0.5 text-sm text-muted-foreground">Guard code {emp.guard_code}</p>
        )}
      </Panel>

      <div className="overflow-hidden rounded-lg border bg-card">
        <table className="w-full text-sm">
          <tbody className="divide-y">
            {rows.map((r) => (
              <tr key={r.label}>
                <th scope="row" className="w-56 px-4 py-3 text-left font-normal text-muted-foreground">{r.label}</th>
                <td className="break-words px-4 py-3">
                  {r.value || '—'}
                  {r.note && (
                    <span className="ml-2 text-xs text-muted-foreground">recorded as &ldquo;{r.note}&rdquo;</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Panel title="Status" titleAs="h2">
        <p>
          <StatusChip tone={report.had_changes ? 'info' : 'neutral'}>
            {report.had_changes ? 'Updated their details' : 'Confirmed nothing changed'}
          </StatusChip>
        </p>
        {report.had_changes && (report.changed_fields?.length ?? 0) > 0 && (
          <p className="mt-2 text-sm text-muted-foreground">
            Changed fields: {(report.changed_fields ?? []).map((k) => k.replace(/_/g, ' ')).join(', ')}
          </p>
        )}
      </Panel>
    </div>
  )
}
