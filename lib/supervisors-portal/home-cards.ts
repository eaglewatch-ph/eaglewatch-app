import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadSupervisorAddressList } from '@/lib/accessibility/address-check/supervisor-loader'
import { listDarRows } from '@/lib/dar/list-dar-rows'
import { computeComplianceSummary } from '@/lib/dar/compliance-summary'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { computeDeviationBlocks } from '@/lib/deviations/compute-blocks'
import { deriveDeviationFlag, hasAuthorization } from '@/lib/deviations/home-summary'
import { portalScopeHref } from '@/components/nav/portal-nav-config'

const BASE = '/dashboard/supervisors-portal'

export type HomeCardSeverity = 'ok' | 'info' | 'warn' | 'danger'
export type HomeCardKey = 'requests' | 'dar' | 'awol' | 'deviation' | 'addresses'

export type HomeCard = {
  key: HomeCardKey
  label: string
  value: string
  sub: string
  severity: HomeCardSeverity
  href: string
}

/**
 * Build the supervisor-portal Home summary cards for a detachment scope (a fifth, "Addresses to confirm", when `addressActor` is given and the check is live).
 * Reuses existing readers (DAR compliance, guard-request count, deviation
 * blocks) — no new write paths, no schema changes. All four queries run in
 * parallel. `scopeIds` is already access-checked by the caller.
 */
/** Whose address list the Home count is for: the signed-in supervisor, or (an admin previewing) the previewed supervisor's EMPLOYEE id. null = no card. */
export type AddressCardActor = {
  userId: string
  previewEmployeeId: string | null
  /** The detachment the Home page was opened with (?det=): the count narrows to the guards currently in it and the card's link keeps it. null = the whole supervisor. */
  selectedDetId?: string | null
}

/** The card's link keeps the Home selection: the picked detachment, and for an admin's preview the previewed supervisor. */
export function addressesHref(actor: AddressCardActor): string {
  const qs: string[] = []
  if (actor.selectedDetId) qs.push(`det=${encodeURIComponent(actor.selectedDetId)}`)
  if (actor.previewEmployeeId) qs.push(`sup=${encodeURIComponent(actor.previewEmployeeId)}`)
  return `${BASE}/addresses${qs.length > 0 ? `?${qs.join('&')}` : ''}`
}

export async function getHomeCards(
  scopeIds: string[],
  addressActor: AddressCardActor | null = null,
  headerScope: Record<string, string | undefined> = {},
): Promise<HomeCard[]> {
  // `scopeIds` is a single supervisor's detachment set (≤ ~tens). Admins who
  // haven't picked a supervisor/detachment are short-circuited to the "pick"
  // panel upstream (resolvePortalScopeIds → mustPick), so this never receives
  // the full ~600-detachment company list — keeping every .in() well under the
  // PostgREST URL-length limit (CLAUDE.md) without chunking here.
  const supabase = await createClient()
  // Card links keep the header keys the counts were resolved with (det / sup / view). ?dets= and ?client= are not
  // forwarded: the counts ignore them, and a page narrowed by them would not show what was counted. A scope of exactly
  // one detachment also deep-links with ?det so the target page lands pre-scoped (esp. daily-reports, which requires ?det).
  const { det, sup, view } = headerScope
  const cardHref = (path: string) =>
    portalScopeHref(`${BASE}/${path}`, { det, sup, view }, scopeIds.length === 1 ? { det: scopeIds[0] } : undefined)

  const [requests, dar, awol, deviation, addressCount] = await Promise.all([
    // 1. Pending + flagged guard requests (HEAD count).
    (async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { count } = await (supabase as any)
        .from('guard_requests')
        .select('id', { count: 'exact', head: true })
        // wide-scope-ok: supervisor-portal scope, max 26 detachments
        .in('detachment_id', scopeIds)
        .in('status', ['pending', 'flagged'])
      return typeof count === 'number' ? count : 0
    })(),

    // 2. Today's DAR coverage across enrolled detachments.
    (async () => {
      const rows = await listDarRows({
        date: getRequestTodayPHT(),
        today: getRequestTodayPHT(),
        detachmentIds: scopeIds,
        enrollmentFilter: 'enrolled-only',
      })
      return computeComplianceSummary(rows)
    })(),

    // 3. Open AWOL guards in scope (HEAD count). No supervisor AWOL surface
    //    exists; this counts guards flipped to the AWOL status family.
    (async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { count } = await (supabase as any)
        .from('employees')
        .select('id', { count: 'exact', head: true })
        // wide-scope-ok: supervisor-portal scope, max 26 detachments
        .in('detachment_id', scopeIds)
        .in('status', ['awol_unverified', 'awol_confirmed', 'awol_notice_sent'])
      return typeof count === 'number' ? count : 0
    })(),

    // 4. Manhour deviation flag for the current period.
    (async () => {
      const { blocks, countedThrough } = await computeDeviationBlocks(supabase, scopeIds)
      // Nothing counted: no day has finished, or all the period has so far is in shifts that have not.
      const nothingCounted = countedThrough === null ||
        (blocks.some((b) => b.dsPending || b.nsPending) && !blocks.some((b) => hasAuthorization(b) || b.dsActualHrs || b.nsActualHrs))
      return { ...deriveDeviationFlag(blocks), nothingCounted }
    })(),

    // 5. Addresses waiting for this supervisor: the list function's own count (its scope and eligibility rules, one definition). null = not live, not
    //    allowed or unreadable: no card rather than a wrong number.
    (async () => {
      if (!addressActor) return null
      const r = await loadSupervisorAddressList(createAdminClient(), addressActor.userId, 'count', addressActor.previewEmployeeId, {
        detachmentIds: addressActor.selectedDetId ? [addressActor.selectedDetId] : null,
      })
      return 'ok' in r ? r.waitingCount : null
    })(),
  ])

  const requestsCard: HomeCard = {
    key: 'requests',
    label: 'Guard Requests',
    value: String(requests),
    sub: requests === 0 ? 'No pending requests' : 'pending & flagged',
    severity: requests > 0 ? 'warn' : 'ok',
    href: cardHref('movements-requests'),
  }

  const darCard: HomeCard = {
    key: 'dar',
    label: "Today's DAR",
    value: dar.totalEnrolled === 0 ? '—' : `${dar.submittedCount}/${dar.totalEnrolled}`,
    sub:
      dar.totalEnrolled === 0
        ? 'No DAR-enabled detachments'
        : dar.overdueCount > 0
          ? `${dar.overdueCount} past deadline`
          : dar.submittedCount < dar.totalEnrolled
            ? `${dar.totalEnrolled - dar.submittedCount} not yet submitted`
            : 'all submitted today',
    severity:
      dar.totalEnrolled === 0
        ? 'info'
        : dar.overdueCount > 0
          ? 'danger'
          : dar.submittedCount < dar.totalEnrolled
            ? 'warn'
            : 'ok',
    href: cardHref('daily-reports'),
  }

  const awolCard: HomeCard = {
    key: 'awol',
    label: 'Open AWOL',
    value: String(awol),
    // Count spans the AWOL status family (unverified/confirmed/notice-sent), so
    // keep the label neutral rather than naming a single status.
    sub: awol === 0 ? 'No open cases' : awol === 1 ? 'open AWOL case' : 'open AWOL cases',
    severity: awol > 0 ? 'danger' : 'ok',
    href: cardHref('roster'),
  }

  const deviationCard: HomeCard = {
    key: 'deviation',
    label: 'Manpower Deviation',
    // Early in a period there is no finished shift yet: no verdict, not "OK".
    value: deviation.nothingCounted ? '—' : deviation.undermannedCount > 0 ? String(deviation.undermannedCount) : 'OK',
    sub: deviation.nothingCounted ? 'no finished shifts yet' : deviation.undermannedCount > 0 ? 'under hours this period' : 'on target this period',
    severity: deviation.hasDeviation ? 'warn' : 'ok',
    href: cardHref('manhour-deviation'),
  }

  const cards = [requestsCard, darCard, awolCard, deviationCard]
  if (addressCount !== null && addressActor) {
    cards.push({
      key: 'addresses',
      label: 'Addresses to confirm',
      value: String(addressCount),
      sub: addressCount === 0 ? 'Nothing waiting' : addressCount === 1 ? 'guard address to check' : 'guard addresses to check',
      severity: addressCount > 0 ? 'warn' : 'ok',
      href: addressesHref(addressActor),
    })
  }
  return cards
}
