import Link from 'next/link'
import { cn } from '@/lib/utils'
import { buttonVariants } from '@/components/ui/button'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createAdminClient } from '@/lib/supabase/admin'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { getPendingRbtdsForGuards } from '@/lib/movements/links'
import { addressCompleteness } from '@/lib/awol/address-complete'
import { PIPELINE_BYPASS_STATUSES } from '@/lib/awol/backfill-pure'
import { getLatestPresentDates } from '@/lib/awol/backfill-queries'
import BackfillClient, { type BackfillRow } from './BackfillClient'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { TAP_MD } from '@/lib/ui/tap-target'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'AWOL notices — AWOL guards with no case' }
export const dynamic = 'force-dynamic'

const DATES_CHECK = 'last duty dates from attendance'
const SIDE_CHECK_ORDER = ['latest AWOL movement dates', DATES_CHECK, 'back-to-duty requests']

function BackfillHeading() {
  return (
    <PageHeading
      className="mb-4"
      title="AWOL guards with no case"
      caption="Guards whose status is already AWOL but who have no case, so no letters are being tracked. Pick who should get a case, check the last duty date, then create the cases."
      secondary={
        <Link href="/dashboard/admin/deployment/awol-notices" className={cn(buttonVariants({ variant: 'outline' }), 'inline-flex items-center', TAP_MD)}>
          ← Review
        </Link>
      }
    />
  )
}

// The dry run: pipeline-status guards with no open case, computed LIVE on
// every load (counts drift daily — never cached, never hardcoded). Page stays
// after the one-time run as the drill-through surface for future sweep-adopted
// bypasses; shows a clean empty state when there is nothing to reconcile.
export default async function AwolBackfillPage() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = createAdminClient()
  const today = getRequestTodayPHT()

  // The whole cohort, paged: one read is capped at 1,000 rows, and guards past it would vanish from the list while the
  // all-clear claimed every guard has a case. Ordered by name, then id (fetchAllRows' tiebreak) so the pages never overlap.
  let emps: any[]
  let empsFailed = false
  try {
    emps = await fetchAllRows<any>(() => sb
      // pii-read: service-role — admin/layout.tsx requireAdmin() + deployment + awol-notices requireAdminSection('deployment')
      .from('employees')
      .select('id, full_name, guard_code, status, detachment_id, address_street, address_barangay, address_city, address_postal_code, detachments!detachment_id(name, status)')
      .in('status', PIPELINE_BYPASS_STATUSES as unknown as string[])
      .order('full_name'))
  } catch (e) {
    console.error('[awol] backfill guards', { error: e })
    empsFailed = true
    emps = []
  }

  // A failed read (any page) is a failure, never "Nothing to reconcile": say so (with Retry) in place of the list.
  const loadFailed = () => {
    return (
      <div className={cn(WIDE_PAGE, 'py-4 md:py-6')}>
        <BackfillHeading />
        <LoadFailedAlert what="the guards with no case" />
      </div>
    )
  }
  // fetchAllRows throws on an error or an error-less status 0 reply (a request that never reached the server).
  if (empsFailed) return loadFailed()

  const ids: string[] = emps.map((e: any) => e.id)

  // Open cases (marks "already has a case" rows) + prior CLOSED cases (2nd-episode chip). This read decides who
  // already has a case, so without it the list would offer guards the server then skips: it fails the page.
  let caseRows: any[]
  try {
    caseRows = await selectInChunksStrict<any>(ids, (chunk) =>
      sb.from('awol_cases').select('employee_id, closed_at').in('employee_id', chunk))
  } catch (e) {
    console.error('[awol] backfill cases', { error: e })
    return loadFailed()
  }
  const hasOpenCase = new Set(caseRows.filter((c: any) => !c.closed_at).map((c: any) => c.employee_id))
  const priorClosedByGuard = new Map<string, number>()
  for (const c of caseRows) {
    if (c.closed_at) priorClosedByGuard.set(c.employee_id, (priorClosedByGuard.get(c.employee_id) ?? 0) + 1)
  }

  // The three side checks only fill in context: if one fails the list still shows, with one warning naming it.
  const sideChecksFailed: string[] = []
  const sideCheck = <T,>(what: string, run: Promise<T>, fallback: T): Promise<T> =>
    run.catch((e) => {
      console.error('[awol] backfill side check failed', { check: what, error: e })
      sideChecksFailed.push(what)
      return fallback
    })

  // Latest AWOL-type movement date (confirm date, NOT last duty — context only)
  const loadMovementDates = async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mvRows = await selectInChunksStrict<any>(ids, (chunk) =>
      sb.from('guard_movement_reports')
        .select('guard_id, movement_type, effective_date')
        .in('movement_type', PIPELINE_BYPASS_STATUSES as unknown as string[])
        .in('guard_id', chunk)
        .order('effective_date', { ascending: false }))
    const latest = new Map<string, string>()
    for (const m of mvRows) {
      if (m.guard_id && m.effective_date && !latest.has(m.guard_id)) latest.set(m.guard_id, m.effective_date)
    }
    return latest
  }

  // Unbounded-lookback DTR prefill — only needed for rows without an open case. Strict: the dates that did read are kept
  // and only the guards whose read failed are marked (with one warning), never blank as if there were no attendance on record.
  const needDates = ids.filter((id: string) => !hasOpenCase.has(id))
  const [latestAwolMvByGuard, dtrRead, rbtdMap] = await Promise.all([
    sideCheck('latest AWOL movement dates', loadMovementDates(), new Map<string, string>()),
    sideCheck(DATES_CHECK, getLatestPresentDates(sb, needDates, { strict: true }), { dates: new Map<string, string>(), failedIds: needDates }),
    sideCheck('back-to-duty requests', getPendingRbtdsForGuards(sb, ids), new Map<string, { id: string; reviewStatus: string }>()),
  ])

  const dtrLastPresent = dtrRead.dates
  const dtrFailed = new Set(dtrRead.failedIds)
  if (dtrFailed.size > 0 && !sideChecksFailed.includes(DATES_CHECK)) {
    console.error('[awol] backfill side check failed', { check: DATES_CHECK })
    sideChecksFailed.push(DATES_CHECK)
  }

  const rows: BackfillRow[] = emps.map((e: any) => ({
    employeeId: e.id,
    name: e.full_name ?? '—',
    guardCode: e.guard_code ?? '',
    status: e.status,
    detachment: e.detachments?.name ?? null,
    detachmentStatus: e.detachments?.status ?? null,
    latestAwolMovementDate: latestAwolMvByGuard.get(e.id) ?? null,
    dtrLastPresent: dtrLastPresent.get(e.id) ?? null,
    dtrReadFailed: dtrFailed.has(e.id),
    addressBlank: !addressCompleteness({
      address_street: e.address_street,
      address_barangay: e.address_barangay,
      address_city: e.address_city,
      address_postal_code: e.address_postal_code,
    }).mailable,
    pendingRbtd: rbtdMap.get(e.id) ?? null,
    priorClosedCases: priorClosedByGuard.get(e.id) ?? 0,
    alreadyHasCase: hasOpenCase.has(e.id),
  }))

  return (
    <div className={cn(WIDE_PAGE, 'py-4 md:py-6')}>
      <BackfillHeading />
      <BackfillClient
        rows={rows}
        today={today}
        canEdit={canEditSection(await getAdminAccess(), 'deployment')}
        sideChecksFailed={sideChecksFailed.sort((a, b) => SIDE_CHECK_ORDER.indexOf(a) - SIDE_CHECK_ORDER.indexOf(b))}
      />
    </div>
  )
}
