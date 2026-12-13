import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { createClient } from '@/lib/supabase/server'
import { fetchKeysetRows, sortByColumnNullsLastThenId } from '@/lib/dashboard/fetch-keyset-rows'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { needsFollowUp, latestSentNotice, bounceHint, type QueueNotice } from '@/lib/awol/returned-queue'
import AddressesClient, { type AddressReportRow } from './AddressesClient'
import AddressImportPanel from './AddressImportPanel'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'

export const metadata = { title: 'AWOL Notices — Addresses' }

// Ceiling on open cases read. The helper has no "no cap" mode; open AWOL cases are far below this, and hitting it fails the page loudly.
const READ_CEILING = 200_000

function AddressesHeading() {
  return (
    <PageHeading
      className="mb-4"
      title="AWOL notices — Addresses"
      caption="Mailing addresses of guards with open AWOL cases. Letters need at least a partial address; a partial one must be confirmed in the Weekly batch."
    />
  )
}

export default async function AwolAddressesPage() {
  // commitAddressImport / the per-row address edit gate on requireAdminSectionEdit('deployment');
  // the preview only needs view, so viewers keep it. awol-notices/layout.tsx guarantees an admin.
  const canEdit = canEditSection(await getAdminAccess(), 'deployment')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = await createClient() as any

  // Report scope = open-AWOL population only (spec decision #1): every open
  // case, unconfirmed (Review) + confirmed (Active).
  // The API answers at most 1,000 rows per request, so a single .limit(5000) read silently stopped at the earliest 1,000 open cases and the tier counts,
  // "% complete" and Bounced chip were computed over a cut list. last_duty_date is NOT a safe cursor: the AWOL sweep rewrites it on open cases, so a case
  // could repeat or vanish between pages. fetchKeysetRows pages by the immutable id alone (sort: null); every open case is read that way, then sorted in
  // memory into the report's order (last duty date ascending, no date last, then id).
  // A failed read is a failure, never "0 guards with open cases": say so (with Retry) in place of the report. The helper throws on an error and on an
  // error-less status 0 reply (it never reached the server; same contract as lib/supabase/chunked-in.ts), and reports `truncated` when the read hit its
  // ceiling: a report over a cut list would mislead, so that fails too. The address read is strict (it throws on a failed
  // chunk): a blank address shown for every guard would mislead, so it gets the same alert instead of the generic error page.
  const failedPage = () => {
    return (
      <div className={cn(WIDE_PAGE, 'py-4 md:py-6')}>
        <AddressesHeading />
        <div className="mt-4"><LoadFailedAlert what="the guards with open cases" /></div>
      </div>
    )
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let cases: Record<string, any>[]
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const read = await fetchKeysetRows<Record<string, any>>(
      () =>
        sb
          .from('awol_cases')
          // The mailing address used to ride along in this embed. The employees
          // column grant closes it to every signed-in user, so it is read with the
          // service-role client below and this query stays on the session client,
          // where awol_cases' own RLS still applies.
          .select('id, employee_id, confirmed_at, current_notice_sequence, last_duty_date, employees(full_name, guard_code), detachments!detachment_id(name), awol_notices(id, sequence, date_sent, delivery_status, returned_at, returned_reason, returned_resolution)')
          .is('closed_at', null),
      { sort: null, maxRows: READ_CEILING },
    )
    if (read.truncated) throw new Error('Open cases reached the read ceiling')
    cases = sortByColumnNullsLastThenId(read.rows, 'last_duty_date')
  } catch (e) {
    console.error('[awol/addresses] cases', { error: e })
    return failedPage()
  }

  let piiByGuard: Map<string, Partial<Record<'address_street' | 'address_barangay' | 'address_city' | 'address_postal_code', string | null>>>
  try {
    piiByGuard = await loadEmployeePii(
      cases.map((c) => c.employee_id as string | null),
      ['address_street', 'address_barangay', 'address_city', 'address_postal_code'],
      "admin/layout.tsx requireAdmin() + awol-notices/layout.tsx requireAdminSection('deployment')",
    )
  } catch (e) {
    console.error('[awol/addresses] addresses', { error: e })
    return failedPage()
  }

  // One row per guard — dedupe defensively by employee_id (keep first).
  const seen = new Set<string>()
  const rows: AddressReportRow[] = []
  for (const c of cases) {
    if (!c.employee_id || seen.has(c.employee_id)) continue
    seen.add(c.employee_id)

    // Bounced tier (PR8b): reuse the shared pure predicates from
    // lib/awol/returned-queue.ts so this can never drift from the Active tab
    // / anomaly rules / profile chip. Every case here is open (`closed_at IS
    // NULL` in the query above), so caseClosedAt is always null.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rawNotices: any[] = c.awol_notices ?? []
    const qNotices: QueueNotice[] = rawNotices.map((x) => ({
      id: x.id,
      sequence: x.sequence,
      dateSent: x.date_sent,
      deliveryStatus: x.delivery_status,
      returnedResolution: x.returned_resolution ?? null,
      returnedAt: x.returned_at ?? null,
    }))
    const fu = needsFollowUp(qNotices, null)
    const latest = latestSentNotice(qNotices)
    const latestRaw = latest ? rawNotices.find((x) => x.id === latest.id) : null
    // `bounceHint` already encodes the bounced condition (unresolved-returned OR
    // acknowledged, open case) and only returns non-null when a noticeId exists —
    // so `bounced` is exactly `bounceInfo !== null`. One source of truth: no drift
    // between the row chip and the dialog handoff.
    const bounceInfo = bounceHint({
      needsFollowUp: !!fu,
      resolution: latest?.returnedResolution ?? null,
      noticeId: latest?.id ?? null,
      returnedAt: latest?.returnedAt ?? null,
      returnedReason: (latestRaw?.returned_reason ?? null) as string | null,
    })
    const bounced = bounceInfo !== null

    rows.push({
      caseId: c.id,
      employeeId: c.employee_id,
      name: c.employees?.full_name ?? '—',
      guardCode: c.employees?.guard_code ?? '',
      detachment: c.detachments?.name ?? '—',
      caseState: c.confirmed_at ? 'active' : 'review',
      sequence: c.current_notice_sequence ?? 0,
      street: piiByGuard.get(c.employee_id)?.address_street ?? null,
      barangay: piiByGuard.get(c.employee_id)?.address_barangay ?? null,
      city: piiByGuard.get(c.employee_id)?.address_city ?? null,
      postal: piiByGuard.get(c.employee_id)?.address_postal_code ?? null,
      bounced,
      bounceInfo,
    })
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-4 md:py-6')}>
      <AddressesHeading />
      <AddressesClient rows={rows} canEdit={canEdit} />
      <AddressImportPanel canEdit={canEdit} />
    </div>
  )
}
