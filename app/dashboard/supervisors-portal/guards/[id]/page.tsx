import Link from 'next/link'
import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { loadOneEmployeePii } from '@/lib/employees/pii-lookup'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { PhoneNumber } from '@/components/PhoneNumber'
import {
  formatShortDate,
  formatTenureWithDate,
  resolveDetachmentSince,
  formatOffenseLine,
  selectTopOffenses,
  countWarnings,
  type DetMovement,
  type OffenseRow,
} from '@/lib/supervisors-portal/service-record'
import { formatTenure } from '@/lib/tenure'
import { ageOnDate } from '@/lib/screening/age'
import { employeeNameForTitle } from '@/lib/page-titles'
import { loadEmploymentHistory } from '@/lib/experience/employment-history-load'
import { EmploymentHistoryReadError } from '@/lib/experience/employment-history-read-error'
import { EmploymentHistoryList } from '@/components/experience/EmploymentHistoryList'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import LicenceOffDutyBanner from '@/components/doc201/LicenceOffDutyBanner'
import { shouldBeOffDuty } from '@/lib/doc201/licence-duty'
import { loadLicenceRenewalInReview } from '@/lib/doc201/licence-review'

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const name = await employeeNameForTitle(id)
  return { title: name ?? 'Guard Profile' }
}


export const dynamic = 'force-dynamic'

function labelize(s: string | null | undefined) {
  if (!s) return '—'
  return s.replace(/_/g, ' ')
}

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <div className="text-xs uppercase tracking-wide text-gray-500">{label}</div>
      <div className="mt-0.5 text-sm text-gray-900">{value ?? '—'}</div>
    </div>
  )
}

export default async function GuardLimitedProfile({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  const access = await requireSupervisorOrAdminPage()
  const supabase = await createClient()

  const { data: employee } = await (supabase as any)
    .from('employees')
    .select('id, full_name, guard_code, employee_type, status, position, photo_url, employment_type, detachment_id, start_date, created_at, license_expiry_date')
    .eq('id', id)
    .maybeSingle()

  if (!employee) notFound()

  const detId = employee.detachment_id
  const { data: det } = detId
    ? await (supabase as any).from('detachments').select('name').eq('id', detId).maybeSingle()
    : { data: null }

  // Supervisor RLS: guard must belong to one of the supervisor's detachments. A guard with NO detachment is out of every
  // supervisor's scope (#2448): without this, any SA (who also carries 'supervisor') read a floating guard's number and birth date.
  if (!access.isAdmin && (!detId || !access.detachmentIds.includes(detId))) {
    return (
      <div className="max-w-2xl mx-auto px-6 py-10 text-center">
        <h1 className="text-base font-semibold text-gray-800">Access denied</h1>
        <p className="text-sm text-gray-500 mt-1">This guard is not in any of your assigned detachments.</p>
        <Link href="/dashboard/supervisors-portal/roster" className={`inline-block mt-4 text-sm text-blue-700 hover:underline ${TAP_ALWAYS}`}>
          ← Back to roster
        </Link>
      </div>
    )
  }

  // Read AFTER the scope check above, never before: this is the one call on the
  // page that bypasses RLS, so it must not run for a guard the supervisor has
  // just been refused. The employees column grant closes all seven of these to
  // every signed-in user; street, barangay and province are deliberately NOT
  // among them (owner decision 2026-09-08 — the profile shows city only).
  const pii = await loadOneEmployeePii(
    id,
    ['gender', 'civil_status', 'religion', 'birth_date', 'height_feet',
      'height_inches', 'contact_number', 'city', 'educational_attainment'],
    'requireSupervisorOrAdminPage() + the detachment-scope check above',
  )

  // Service Record — same helpers + query shapes + comparator as the roster
  // (app/dashboard/supervisors-portal/roster/page.tsx) so the numbers here
  // always match what the roster shows. Single guard, no chunking needed.
  const [{ data: offenseRows }, { data: mvRows }, employmentHistory] = await Promise.all([
    (supabase as any).from('employee_offenses')
      .select('kind, deviation, date_reported').eq('employee_id', id),
    (supabase as any).from('guard_movement_reports')
      .select('detachment_id, prior_detachment_id, effective_date, review_status')
      .eq('guard_id', id),
    // A history read error shows the load alert in that section only, never an empty history.
    loadEmploymentHistory(supabase, id).catch((e: unknown) => {
      if (e instanceof EmploymentHistoryReadError) return null
      throw e
    }),
  ])

  const today = getRequestTodayPHT()
  // Off-duty banner (spec 5.7): the waiting-for-HR note needs the renewal state, read only when the banner can show. Scope was checked above.
  const licenceExpiry = (employee.license_expiry_date as string | null) ?? null
  const licenceInReview = shouldBeOffDuty({ status: employee.status ?? '', licenceExpiryDate: licenceExpiry, today })
    ? await loadLicenceRenewalInReview(supabase as any, id)
    : false

  const offenseRowList = (offenseRows ?? []) as OffenseRow[]
  const offenses = selectTopOffenses(offenseRowList)
  const warningCount = countWarnings(offenseRowList)

  const dets: DetMovement[] = ((mvRows ?? []) as any[]).map((m) => ({
    detachmentId: m.detachment_id ?? null,
    priorDetachmentId: m.prior_detachment_id ?? null,
    effectiveDate: m.effective_date ?? null,
    reviewStatus: m.review_status ?? '',
  }))
  const detSince = resolveDetachmentSince(dets, employee.detachment_id, employee.start_date)
  const ewTenure = formatTenureWithDate(employee.start_date, today)
  const detTenure = formatTenure(detSince.since, today)
  const detTenureLabel = detTenure ? `${detSince.estimated ? '~' : ''}${detTenure}` : null
  const detSinceLabel = formatShortDate(detSince.since)

  const height =
    pii?.height_feet != null || pii?.height_inches != null
      ? `${pii?.height_feet ?? 0}' ${pii?.height_inches ?? 0}"`
      : null
  // On the PHT day — the host-zone (UTC) date turned the age over 8h late.
  const age = ageOnDate(pii?.birth_date, getRequestTodayPHT())
  // City only. A supervisor gets the coverage fact — roughly where the guard
  // travels from — without the doorstep: the street, barangay and province are
  // no longer read at all (owner decision 2026-09-08). `age` above is derived
  // here for the same reason, so birth_date never reaches the browser.
  const residence = pii?.city ?? null

  return (
    <div className="max-w-4xl mx-auto px-6 py-6 space-y-5">
      <BreadcrumbName value={id} label={employee.full_name} />
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1
            className="text-lg font-semibold text-gray-900"
            data-recent-label={employee.full_name ?? ''}
          >{employee.full_name ?? '(unnamed)'}</h1>
          <p className="text-sm text-gray-500">{employee.guard_code ? `Guard #${employee.guard_code}` : '—'} · {det?.name ?? '(unassigned)'}</p>
        </div>
        <div className="flex items-center gap-2">
          {access.isAdmin && (
            <Link
              href={`/dashboard/admin/human-resources/employees/${employee.id}`}
              className={`inline-flex items-center text-sm rounded-md px-3 py-1.5 font-medium text-white bg-blue-600 hover:bg-blue-700 ${TAP_ALWAYS}`}
            >
              View full profile →
            </Link>
          )}
          <Link
            href="/dashboard/supervisors-portal/roster"
            className={`inline-flex items-center text-sm rounded-md px-3 py-1.5 font-medium text-gray-700 border border-gray-300 bg-white hover:bg-gray-50 ${TAP_ALWAYS}`}
          >
            ← Back
          </Link>
        </div>
      </div>

      <LicenceOffDutyBanner status={employee.status} licenceExpiryDate={licenceExpiry} today={today} renewalInReview={licenceInReview} />

      <div className="bg-white border border-gray-200 rounded-lg p-5">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          <Field label="Status"                value={<span className="capitalize">{labelize(employee.status)}</span>} />
          <Field label="Position"              value={employee.position ?? '—'} />
          <Field label="Gender"                value={pii?.gender ?? '—'} />
          <Field label="Civil status"          value={pii?.civil_status ?? '—'} />
          <Field label="Religion"              value={pii?.religion ?? '—'} />
          <Field label="Age"                   value={age ?? '—'} />
          <Field label="Height"                value={height ?? '—'} />
          <Field label="Educational attainment" value={pii?.educational_attainment ?? '—'} />
          <Field label="Employment type"       value={employee.employment_type ?? '—'} />
          <Field label="Contact number"        value={<PhoneNumber value={pii?.contact_number ?? null} />} />
          <Field label="City"                  value={residence ?? '—'} />
        </div>

        {!access.isAdmin && (
          <p className="mt-5 text-xs text-gray-500 italic border-t border-gray-100 pt-3">
            Limited profile view. Financial details, dependents, emergency contacts, and training records are admin-only.
          </p>
        )}
      </div>

      {employmentHistory === null && <LoadFailedAlert what="the earlier employment history" />}
      {employmentHistory?.hasPrior && (
        <section className="bg-white border border-gray-200 rounded-lg p-5">
          <EmploymentHistoryList history={employmentHistory} today={today} />
        </section>
      )}

      <div className="bg-white border border-gray-200 rounded-lg p-5">
        <h2 className="text-sm font-semibold text-gray-700 uppercase tracking-wide mb-4">Service Record</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          <Field label="EW Tenure" value={ewTenure ?? '—'} />
          <Field
            label="Detachment Tenure"
            value={
              detTenureLabel ? (
                <span title={detSince.estimated ? 'Estimated from hire date (no exact arrival record)' : undefined}>
                  {detTenureLabel}
                  {detSinceLabel && (
                    <span className="block text-[10px] text-gray-400">since {detSinceLabel}</span>
                  )}
                </span>
              ) : '—'
            }
          />
          <Field label="Warnings" value={warningCount} />
          <Field
            label={`Offenses${offenses.length > 0 ? ` (${offenses.length})` : ''}`}
            value={
              offenses.length > 0 ? (
                <span className="block space-y-0.5">
                  {offenses.map((o, i) => (
                    <span key={i} className="block text-xs">{formatOffenseLine(i + 1, o)}</span>
                  ))}
                </span>
              ) : (
                <span className="text-gray-400">None on record</span>
              )
            }
          />
        </div>
      </div>
    </div>
  )
}
