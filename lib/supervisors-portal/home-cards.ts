import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadSupervisorAddressList, SUPERVISOR_LIST_UNAVAILABLE } from '@/lib/accessibility/address-check/supervisor-loader'
import { listDarRows, type DarStatus } from '@/lib/dar/list-dar-rows'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { computeDeviationBlocks } from '@/lib/deviations/compute-blocks'
import { deriveDeviationFlag } from '@/lib/deviations/home-summary'
import { REQUEST_TYPE_LABEL, type RequestType } from '@/lib/guard-requests/types'
import { getMyAuditsCount } from '@/lib/dashboard/role-home/fetchers/audits'
import { countGuardsByDocExpiry } from '@/lib/doc201/guard-expiry-counts'
import { getExpiringDocsForDetachments } from '@/lib/dashboard/role-home/fetchers/expiring-docs'
import { getFatigueForDetachments } from '@/lib/dashboard/role-home/fetchers/fatigue'
import { getOutGuardsForDetachments } from '@/lib/dashboard/role-home/fetchers/out-guards'
import type { RosterScopeAccess } from '@/lib/supervisors-portal/scope'
import { getSupervisorSitesBoard } from '@/lib/supervisors-portal/sites-board'
import { portalScopeHref } from '@/components/nav/portal-nav-config'

const BASE = '/dashboard/supervisors-portal'
const DETAIL_LINES = 3

export type TodoKey =
  | 'dar' | 'requests' | 'awol' | 'returns' | 'audits' | 'expired' | 'documents' | 'addresses' | 'sites' | 'hours' | 'streaks'

export type TodoRow = {
  key: TodoKey
  severity: 'danger' | 'warning'
  text: string
  details: string[]
  /** Items beyond the listed detail lines. */
  more: number
  href: string
}

type Finding = { severity: TodoRow['severity']; text: string; details?: string[]; more?: number } | null

/** Whose address list the count is for: the signed-in supervisor, or (an admin previewing) the previewed supervisor's EMPLOYEE id. null = no row. */
export type AddressCardActor = {
  userId: string
  previewEmployeeId: string | null
}

/** The row's link keeps the whole header pick and, for an admin's preview, names the previewed supervisor as ?sup=. */
export function addressesHref(actor: AddressCardActor, headerScope: Record<string, string | undefined> = {}): string {
  return portalScopeHref(`${BASE}/addresses`, headerScope, actor.previewEmployeeId ? { sup: actor.previewEmployeeId } : {})
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

const firstLines = (lines: string[], total = lines.length) => {
  const details = lines.slice(0, DETAIL_LINES)
  return { details, more: details.length > 0 ? total - details.length : 0 }
}

const DAR_STATUS_LABEL: Record<DarStatus, string> = {
  submitted: 'Submitted', draft: 'Draft', not_started: 'Not started',
  overshoot_blocked: 'Overshoot blocked', past_deadline: 'Past deadline',
}

/**
 * The Dashboard's "To do" list for a detachment scope: one row per thing that needs action, urgent ones first. A check
 * that fails gets its own "Could not check" row, so an empty list means every check ran and found nothing.
 * `scopeIds` is already access-checked by the caller.
 */
export async function getTodoRows(
  scopeIds: string[],
  { access = null, addressActor = null, headerScope = {}, only }: {
    /** The signed-in viewer's portal access: what the audit and address rows resolve the header pick against. */
    access?: (RosterScopeAccess & { employeeId: string | null }) | null
    addressActor?: AddressCardActor | null
    headerScope?: Record<string, string | undefined>
    /** Run only these checks: the others read nothing and give no row. */
    only?: TodoKey[]
  } = {},
): Promise<TodoRow[]> {
  // `scopeIds` is a single supervisor's detachment set (≤ ~tens). Admins who haven't picked a supervisor/detachment are
  // short-circuited to the "pick" panel upstream, so this never receives the whole company's list — keeping every .in()
  // well under the PostgREST URL-length limit (CLAUDE.md) without chunking here.
  const supabase = await createClient()
  // Links carry the whole header scope the counts were resolved with. A scope of exactly one detachment also deep-links
  // with ?det so the target page lands pre-scoped (esp. daily-reports, which requires ?det).
  const link = (path: string, extra?: Record<string, string>) =>
    portalScopeHref(`${BASE}/${path}`, headerScope, { ...(scopeIds.length === 1 ? { det: scopeIds[0] } : {}), ...extra })

  const check = async (key: TodoKey, thing: string, href: string, run: () => Promise<Finding>): Promise<TodoRow | null> => {
    if (only && !only.includes(key)) return null
    try {
      const found = await run()
      return found && { key, href, details: [], more: 0, ...found }
    } catch (error) {
      console.error('[portal-todo] check failed', { kind: key, error })
      return { key, href, severity: 'warning', text: `Could not check ${thing}`, details: [], more: 0 }
    }
  }

  // The Addresses page's rule: narrow only on an explicit pick that leaves out one of the supervisor's sites.
  const whole = (addressActor?.previewEmployeeId
    ? access?.supervisors.find((s) => s.id === addressActor.previewEmployeeId)?.detachmentIds
    : access?.detachmentIds) ?? []
  const addressIds = (headerScope.det || headerScope.dets || headerScope.client) && whole.some((id) => !scopeIds.includes(id))
    ? scopeIds
    : null

  /** A HEAD count of this scope's rows in the given statuses; a failed one is thrown, never read as 0. */
  const countByStatus = async (table: 'employees', statuses: string[]): Promise<number> => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { count, error } = await (supabase as any)
      .from(table)
      .select('id', { count: 'exact', head: true })
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      .in('detachment_id', scopeIds)
      .in('status', statuses)
    if (error || typeof count !== 'number') throw error ?? new Error('count returned nothing')
    return count
  }

  const rows = await Promise.all([
    check('dar', "today's DAR", link('daily-reports'), async () => {
      const today = getRequestTodayPHT()
      const unfiled = (await listDarRows({
        date: today, today, detachmentIds: scopeIds, enrollmentFilter: 'enrolled-only', throwOnReadError: true,
      })).filter((r) => r.dar_status !== 'submitted')
      if (unfiled.length === 0) return null
      return {
        severity: unfiled.some((r) => r.dmc_overdue) ? 'danger' : 'warning',
        text: `Today's DAR is not filed at ${plural(unfiled.length, 'site', 'sites')}`,
        ...firstLines(unfiled.map((r) =>
          `${r.detachment_name}: ${DAR_STATUS_LABEL[r.dar_status]}${r.supervisor_warning ? ' · needs covering supervisor' : ''}`)),
      }
    }),

    check('requests', 'guard requests', link('movements-requests'), async () => {
      // One read for the number and the lines, so the two cannot disagree. Names and types only.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, count, error } = await (supabase as any)
        .from('guard_requests')
        .select('request_type, start_date, status, employees!subject_guard_id(full_name)', { count: 'exact' })
        // wide-scope-ok: supervisor-portal scope, max 26 detachments
        .in('detachment_id', scopeIds)
        .in('status', ['pending', 'flagged'])
        .order('start_date', { ascending: true })
        .order('id')
        .limit(DETAIL_LINES)
      if (error || typeof count !== 'number') throw error ?? new Error('count returned nothing')
      if (count === 0) return null
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const open = (data ?? []) as any[]
      return {
        severity: 'warning',
        text: `${plural(count, 'guard request is', 'guard requests are')} pending or flagged`,
        ...firstLines(open.map((r) => [
          (r.employees?.full_name as string | undefined) ?? 'Guard',
          REQUEST_TYPE_LABEL[r.request_type as RequestType] ?? r.request_type,
          r.start_date ? formatShortDatePHT(r.start_date) : null,
          r.status === 'flagged' ? 'Flagged' : null,
        ].filter(Boolean).join(' · ')), count),
      }
    }),

    // Counts the whole AWOL status family, so the wording names no single status.
    check('awol', 'open AWOL cases', link('roster'), async () => {
      const count = await countByStatus('employees', ['awol_unverified', 'awol_confirmed', 'awol_notice_sent'])
      return count === 0 ? null : { severity: 'danger', text: plural(count, 'open AWOL case', 'open AWOL cases') }
    }),

    check('returns', 'overdue returns', link('roster'), async () => {
      const { overdueCount } = await getOutGuardsForDetachments(scopeIds)
      return overdueCount === 0 ? null : {
        severity: 'danger',
        text: plural(overdueCount, 'overdue return', 'overdue returns'),
      }
    }),

    // No automatic ?det here: with no pick, covered sites are counted too, and a one-site ?det would hide them on the page.
    check('audits', 'audits to justify', portalScopeHref(`${BASE}/manhour-audits`, headerScope), async () => {
      const { awaiting, overdue } = await getMyAuditsCount(scopeIds, access && { access, params: headerScope })
      if (awaiting === 0) return null
      return {
        severity: overdue > 0 ? 'danger' : 'warning',
        text: `${plural(awaiting, 'audit needs', 'audits need')} your justification`,
        details: overdue > 0 ? [`${overdue} overdue`] : [],
      }
    }),

    // The 201 Files tab's red badge rule (equal for the same detachments): without this row, expired papers and "Nothing needs you" could show together.
    check('expired', 'expired documents', link('expiring-files', { tab: 'expired' }), async () => {
      const { expired } = await countGuardsByDocExpiry(supabase, scopeIds, getRequestTodayPHT())
      return expired === 0 ? null : {
        severity: 'danger',
        text: `${plural(expired, 'guard has', 'guards have')} an expired 201 document`,
      }
    }),

    check('documents', 'expiring documents', link('expiring-files'), async () => {
      const docs = await getExpiringDocsForDetachments(scopeIds, 30)
      if (docs.length === 0) return null
      return {
        severity: docs.some((d) => d.daysLeft <= 7) ? 'danger' : 'warning',
        text: `${plural(docs.length, 'document expires', 'documents expire')} within 30 days`,
        ...firstLines(docs.map((d) =>
          `${d.guardName} · ${d.docLabel} · ${d.daysLeft === 0 ? 'today' : plural(d.daysLeft, 'day', 'days')}`)),
      }
    }),

    // The list function's own count (its scope and eligibility rules, one definition). Not live or not allowed: no row.
    check('addresses', 'addresses to confirm', addressActor ? addressesHref(addressActor, headerScope) : link('addresses'), async () => {
      if (!addressActor) return null
      const r = await loadSupervisorAddressList(createAdminClient(), addressActor.userId, 'count', addressActor.previewEmployeeId, {
        detachmentIds: addressIds,
      })
      if ('error' in r && r.error === SUPERVISOR_LIST_UNAVAILABLE) throw new Error('address list unavailable')
      if (!('ok' in r) || r.waitingCount === 0) return null
      return { severity: 'warning', text: plural(r.waitingCount, 'guard address to confirm', 'guard addresses to confirm') }
    }),

    // A pooled sub-site never counts: its pool is judged once, at the main.
    check('sites', 'site staffing', link('roster'), async () => {
      const { understaffedCount } = await getSupervisorSitesBoard(scopeIds)
      return understaffedCount === 0 ? null : {
        severity: 'warning',
        text: `${plural(understaffedCount, 'site is', 'sites are')} short of guards`,
      }
    }),

    // Early in a period no shift has finished: nothing is authorized yet, so no site counts and there is no row.
    check('hours', 'site hours', link('manhour-deviation'), async () => {
      const { undermannedCount } = deriveDeviationFlag((await computeDeviationBlocks(supabase, scopeIds)).blocks)
      return undermannedCount === 0 ? null : {
        severity: 'warning',
        text: `${plural(undermannedCount, 'site is', 'sites are')} under authorized hours this period`,
      }
    }),

    check('streaks', 'duty streaks', link('roster'), async () => {
      const { count, afterBreakCount, minStreak } = await getFatigueForDetachments(scopeIds, 7)
      if (count === 0) return null
      return {
        severity: 'warning',
        text: `${plural(count, 'guard is', 'guards are')} on ${minStreak}+ day streaks`,
        details: count > afterBreakCount ? [`${afterBreakCount} with a day without duty before the streak`] : [],
      }
    }),
  ])

  // Stable sort: urgent first, otherwise the order above.
  return rows.filter((r): r is TodoRow => r !== null)
    .sort((a, b) => Number(a.severity !== 'danger') - Number(b.severity !== 'danger'))
}
