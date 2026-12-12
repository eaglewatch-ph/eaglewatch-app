import { cn } from '@/lib/utils'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import { getAwolTabHintForGuard, type AwolTabHint } from '@/lib/awol/links'
import { getPendingRbtdsForGuards } from '@/lib/movements/links'
import { loadPriorAwolCounts } from '@/lib/awol/repeat-awol'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { daysSince } from '@/lib/awol/detect-pure'
import { computeWhoIsDue, getMondayOfWeek } from '@/lib/awol/batch-due'
import { loadDueItems } from '@/lib/awol/batch-queries'
import { getAwolSettings } from '@/lib/awol/settings'
import { getIasLinksForCases } from '@/lib/awol/discipline-link'
import {
  needsFollowUp, latestSentNotice, returnedAgingDays, agingTone, awaitingOutcome,
  bounceCount, remailDesync, type QueueNotice,
} from '@/lib/awol/returned-queue'
import ActiveNoticesClient, { type ActiveRow, type FilterKey } from './ActiveNoticesClient'
import { AwolNewItemsBanner } from '../AwolNewItemsBanner'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'

const FILTER_KEYS = new Set<FilterKey>(['all', 'due', 'returned', 'repeat', 'no_outcome'])

/** Whole days between a last-duty date and today, both PHT noon-anchored so the
 *  count is stable regardless of the server's runtime zone. Null when no date. */
function agingDaysSince(lastDuty: string | null | undefined): number | null {
  return lastDuty ? Math.max(0, daysSince(String(lastDuty).slice(0, 10), getRequestTodayPHT())) : null
}

const THRESHOLDS_CHECK = 'alert thresholds (returned-letter and no-result flags use the default day counts until this loads)'
const SIDE_CHECK_ORDER = ['earlier AWOL cases', 'who is due this week', 'back-to-duty requests', THRESHOLDS_CHECK, 'discipline cases']

/** The aging / no-result thresholds the rows use when the settings read fails (the same defaults as an unset key). */
const DEFAULT_THRESHOLDS = { returnedAmberDays: 7, returnedRedDays: 14, mailedStaleDays: 30 }

function ActiveHeading() {
  return (
    <PageHeading
      className="mb-4"
      title="AWOL notices — Active"
      caption="Confirmed cases and their 1st–4th notice progress. Generate and mail letters from the Weekly Batch tab."
    />
  )
}

export const metadata = { title: 'AWOL Notices — Active' }

export default async function ActiveNoticesPage({
  searchParams,
}: {
  searchParams: Promise<{ employeeId?: string; filter?: string }>
}) {
  const { employeeId, filter } = await searchParams
  // Row actions gate on requireAdminSectionEdit('deployment'); the controls follow it.
  // awol-notices/layout.tsx guarantees an admin, so the bare form is the right narrowing.
  const canEdit = canEditSection(await getAdminAccess(), 'deployment')
  const initialFilter: FilterKey = FILTER_KEYS.has(filter as FilterKey) ? (filter as FilterKey) : 'all'
  const sb: any = await createClient()
  const { data: cases, error: casesError, status: casesStatus } = await sb
    .from('awol_cases')
    .select(
      // The phone number and mailing address used to ride along in this embed.
      // The employees column grant closes them to every signed-in user, so they
      // are read with the service-role client below and this query stays on the
      // session client, where awol_cases' own RLS still applies.
      'id, employee_id, detachment_id, last_duty_date, last_day_off, shift, reason, current_notice_sequence, period_code, hold_state, employees(full_name, guard_code), detachments!detachment_id(name), awol_notices(id, sequence, date_sent, registry_receipt_no, pdf_path, delivery_status, proof_path, awol_batch_id, returned_at, returned_reason, returned_resolution, resolution_note, resolved_at, awol_notice_remails(id, batch_id, remailed_at, registry_receipt_no, pdf_path))',
    )
    .is('closed_at', null)
    .not('confirmed_at', 'is', null)
    .order('last_duty_date', { ascending: true })

  // A failed case read is a failure, never "No active AWOL cases": say so (with Retry) in place of the list.
  // An error-less status 0 reply is a request that never reached the server, not "no cases" (same contract as selectInChunksStrict).
  if (casesError || casesStatus === 0) {
    console.error('[awol] active cases', { error: casesError })
    return (
      <div className={cn(WIDE_PAGE, 'p-4 md:p-6')}>
        <AwolNewItemsBanner mode="active" />
        <ActiveHeading />
        <div className="mt-4"><LoadFailedAlert what="the active AWOL cases" /></div>
      </div>
    )
  }

  // Repeat-AWOL: count each active guard's PRIOR real (closed returned/permanent)
  // cases so the row can flag a 2nd+ episode. "Due this week" reuses the exact
  // batch selection logic so the notice tracker's current step (and the "Notice
  // due" filter chip) matches what the Weekly Batch tab would generate. Pending
  // RBTD lookup only needs the guard-id list, which is already available; the
  // returned-letters settings (aging thresholds) don't depend on any of these
  // either — all of them are independent of each other, so run them
  // concurrently, the service-role PII read included.
  const activeIds = Array.from(new Set((cases ?? []).map((c: any) => c.employee_id).filter(Boolean))) as string[]
  const caseIds = (cases ?? []).map((c: any) => c.id as string)
  const weekOf = getMondayOfWeek(getRequestTodayPHT())
  // The four side checks only flag rows: if one fails the list still shows, with one warning naming it (so a repeat-AWOL
  // guard is never silently shown as a first-timer).
  const sideChecksFailed: string[] = []
  const sideCheck = <T,>(what: string, run: Promise<T>, fallback: T): Promise<T> =>
    run.catch((e) => {
      console.error('[awol] active side check failed', { check: what, error: e })
      sideChecksFailed.push(what)
      return fallback
    })
  const [priorByGuard, dueItems, rbtdMap, settings, iasLinks, piiByGuard] = await Promise.all([
    sideCheck('earlier AWOL cases', loadPriorAwolCounts(sb, activeIds), new Map<string, number>()),
    sideCheck('who is due this week', loadDueItems(weekOf), []),
    sideCheck('back-to-duty requests', getPendingRbtdsForGuards(sb, activeIds), new Map<string, { id: string; reviewStatus: string }>()),
    sideCheck(THRESHOLDS_CHECK, getAwolSettings(), DEFAULT_THRESHOLDS),
    sideCheck('discipline cases', getIasLinksForCases(sb, caseIds), new Map<string, { id: string; blotterCaseNo: string }>()),
    // The phone + mailing address, service-role. It only needs `activeIds`,
    // which is already resolved above, so it belongs IN this group — awaiting
    // it separately added a serial round-trip to a block whose whole point is
    // that these reads are independent.
    loadEmployeePii(
      activeIds,
      ['contact_number', 'address_street', 'address_barangay', 'address_city', 'address_postal_code'],
      "admin/layout.tsx requireAdmin() + awol-notices/layout.tsx requireAdminSection('deployment')",
    ),
  ])
  const today = getRequestTodayPHT()

  const dueByCase = new Map<string, { nextSequence: number; missingFields: string[] }>()
  for (const d of computeWhoIsDue(dueItems, weekOf)) {
    dueByCase.set(d.caseId, { nextSequence: d.nextSequence, missingFields: d.missingFields })
  }

  const rows: ActiveRow[] = (cases ?? []).map((c: any) => {
    const bySeq: Record<number, { date_sent: string | null; rr: string | null }> = {}
    const rawNotices: any[] = c.awol_notices ?? []
    for (const n of rawNotices) bySeq[n.sequence] = { date_sent: n.date_sent, rr: n.registry_receipt_no }

    const noticeItems = rawNotices
      .slice()
      .sort((a: any, b: any) => a.sequence - b.sequence)
      .map((n: any) => {
        const remails: any[] = n.awol_notice_remails ?? []
        const activeRemail = remails.find((r) => !r.remailed_at) ?? null
        // "Latest" sidecar row for this notice: the in-flight one if there is
        // one, else the last completed cycle — there's no timestamp on the
        // embed to sort by, and this is only a display seam for a later task.
        const latestRemail = activeRemail ?? remails[remails.length - 1] ?? null
        return {
          id: n.id as string,
          sequence: n.sequence as number,
          pdfPath: (n.pdf_path ?? null) as string | null,
          deliveryStatus: (n.delivery_status ?? null) as string | null,
          proofPath: (n.proof_path ?? null) as string | null,
          batchId: (n.awol_batch_id ?? null) as string | null,
          returnedResolution: (n.returned_resolution ?? null) as string | null,
          activeRemailId: (activeRemail?.id ?? null) as string | null,
          remailPdfPath: (latestRemail?.pdf_path ?? null) as string | null,
        }
      })

    // PR8b returned-letters follow-up surface: per-case computation off the
    // pure helpers in lib/awol/returned-queue.ts — the same predicates used by
    // the anomaly rules / Addresses bounced tier / profile chip, so this tab
    // can never drift from those surfaces.
    const qNotices: QueueNotice[] = rawNotices.map((x: any) => ({
      id: x.id, sequence: x.sequence, dateSent: x.date_sent, deliveryStatus: x.delivery_status,
      returnedResolution: x.returned_resolution ?? null, returnedAt: x.returned_at ?? null,
    }))
    const fu = needsFollowUp(qNotices, null) // Active rows are open by query
    const latest = latestSentNotice(qNotices)
    const latestRaw = latest ? rawNotices.find((x: any) => x.id === latest.id) : null
    const latestRemails: any[] = latestRaw?.awol_notice_remails ?? []
    // Count only the LATEST sent notice's own completed re-mail cycles — the
    // "bounced N×" badge is about the current returned letter, not an earlier
    // superseded notice's bounce history.
    const remailedCycles = latestRemails.filter((r) => r.remailed_at).length
    const agingDaysReturned = fu ? returnedAgingDays(fu.returnedAt, today) : null
    const returnedInfo = {
      needsFollowUp: !!fu,
      noticeId: latest?.id ?? null,
      sequence: latest?.sequence ?? null,
      returnedAt: (latestRaw?.returned_at ?? null) as string | null,
      returnedReason: (latestRaw?.returned_reason ?? null) as string | null,
      agingDays: agingDaysReturned,
      tone: fu
        ? agingTone(agingDaysReturned, { amberDays: settings.returnedAmberDays, redDays: settings.returnedRedDays })
        : ('grey' as const),
      resolution: (latest?.returnedResolution ?? null),
      resolutionNote: (latestRaw?.resolution_note ?? null) as string | null,
      remailedAt: (latestRemails.find((r) => r.remailed_at)?.remailed_at ?? null) as string | null,
      activeRemailId: (latestRemails.find((r) => !r.remailed_at)?.id ?? null) as string | null,
      bounces: bounceCount(remailedCycles, latest?.deliveryStatus === 'returned'),
      awaitingOutcome: !!awaitingOutcome(qNotices, today, settings.mailedStaleDays),
      // Desync surface (PR8b): the latest sent notice re-mailed but the notice
      // flip failed at approve — see lib/awol/returned-queue.ts:remailDesync.
      desynced: latest
        ? remailDesync(
            { deliveryStatus: latest.deliveryStatus, returnedResolution: latest.returnedResolution },
            latestRemails.map((r) => ({ remailedAt: r.remailed_at })),
          )
        : false,
    }

    const due = dueByCase.get(c.id) ?? null
    return {
      id: c.id,
      employeeId: c.employee_id as string,
      detachmentId: (c.detachment_id ?? null) as string | null,
      name: c.employees?.full_name ?? '—',
      guardCode: c.employees?.guard_code ?? '',
      contactNumber: piiByGuard.get(c.employee_id)?.contact_number ?? null,
      address: {
        street: piiByGuard.get(c.employee_id)?.address_street ?? '',
        barangay: piiByGuard.get(c.employee_id)?.address_barangay ?? '',
        city: piiByGuard.get(c.employee_id)?.address_city ?? '',
        postalCode: piiByGuard.get(c.employee_id)?.address_postal_code ?? '',
      },
      detachment: c.detachments?.name ?? '—',
      lastDuty: c.last_duty_date,
      lastDayOff: c.last_day_off,
      shift: c.shift,
      reason: c.reason,
      periodCode: c.period_code,
      holdState: c.hold_state,
      sequence: c.current_notice_sequence ?? 0,
      agingDays: agingDaysSince(c.last_duty_date),
      priorCount: priorByGuard.get(c.employee_id) ?? 0,
      dueNextSequence: due?.nextSequence ?? null,
      dueMissingFields: due?.missingFields ?? [],
      notices: [1, 2, 3, 4].map((s) => bySeq[s] ?? null),
      noticeItems,
      returnedInfo,
      linkedIas: iasLinks.get(c.id) ?? null,
    }
  })

  const rowsWithRbtd = rows.map((r) => ({ ...r, pendingRbtd: rbtdMap.get(r.employeeId) ?? null }))

  // Stale deep-link rescue: a movement linked here, but the guard's case is no
  // longer active (still unconfirmed → Review, or closed → Resolved). Point at
  // the tab where it actually lives instead of a dead-end empty state.
  let tabHint: AwolTabHint | null = null
  if (employeeId && !rowsWithRbtd.some((r) => r.employeeId === employeeId)) {
    const hint = await getAwolTabHintForGuard(sb, employeeId)
    if (hint && hint.tab !== 'active') tabHint = hint
  }

  return (
    <div className={cn(WIDE_PAGE, 'p-4 md:p-6')}>
      <AwolNewItemsBanner mode="active" />
      <ActiveHeading />
      <ActiveNoticesClient
        rows={rowsWithRbtd}
        exportPath="/dashboard/admin/deployment/awol-notices/active/export"
        focusEmployeeId={employeeId ?? null}
        tabHint={tabHint}
        initialFilter={initialFilter}
        canEdit={canEdit}
        sideChecksFailed={sideChecksFailed.sort((a, b) => SIDE_CHECK_ORDER.indexOf(a) - SIDE_CHECK_ORDER.indexOf(b))}
      />
    </div>
  )
}
