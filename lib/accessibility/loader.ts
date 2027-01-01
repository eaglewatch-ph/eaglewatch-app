// Server loaders for the Accessibility admin page. Domain reads use the
// caller's server client (page is admin-gated); the last-nudged and
// email-failure reads use the service-role client because their source
// tables are RLS-restricted (own-row / admin-only).
import 'server-only'
import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { selectAllInChunks, selectInChunks, selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import {
  isOverdue, daysOverdue, latestByRecipient, NUDGE_KIND, ACCESSIBILITY_CYCLE_DAYS,
} from './overdue'
import { cyclePoint, type CyclePoint } from './compliance'
import { SUBMISSIONS_PAGE_SIZE } from './config'
import { fetchEmployeesByUserIds, fetchMultiAccountLinks } from './resolve'
import { groupProfilesByOwner, groupMaxStamp, pickRepresentative, type GroupLink } from './group'
import { loadChaseRoster } from './chase-roster'
import { searchEmployees } from '@/lib/employee-search'
import type { SortState } from '@/lib/queue-page/sort'
import { isAdminRole } from '@/lib/roles'
import { resolveLoginOwners, type ChaseAccount, type ChaseEmployee, type ChaseReason } from './chase'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { CheckFilter } from './submission-filters'
import { addressCheckReadAllowed } from './address-check/read-gate'
import { loadCheckLabels } from './address-check/hr-loader'
import { OVERDUE_AFTER_MS, checkStatusLabel, checkStatusTone, type CheckTone } from './address-check/status'

// One row per GUARD, not per login account — a guard with several linked
// Google accounts (employees.user_id + linked_user_ids) collapses into one
// row keyed on the representative (primary) account.
export type OverdueRow = {
  id: string                 // representative profile id — shell row id
  email: string              // representative account email
  accountIds: string[]       // the guard's OWN account ids, representative first (nudge fan-out target); index-aligned with accountEmails
  accountEmails: string[]    // email of each accountIds entry
  guardName: string | null
  guardCode: string | null
  detachmentId: string | null
  detachmentName: string | null
  lastSubmittedAt: string | null // newest stamp across the guard's accounts
  daysOverdue: number | null // null = never submitted
  lastNudgedAt: string | null // newest nudge across the guard's accounts
  emailFailed: boolean       // latest accessibility_overdue_nudge email send failed (any account)
  /** The last-reminded / email-failed reads failed: those two fields are unknown, not "never" / "no failure". */
  reminderCheckFailed?: boolean
  /** `no_account` / `unlinked` only appear after splitOverdueForChase: loadOverdueRows itself returns never | overdue. */
  status: 'never' | 'overdue' | 'no_account' | 'unlinked'
  /** Newest profiles.last_seen_at across the guard's accounts (the app's own heartbeat). */
  lastSeenAt: string | null
  /** Newest auth sign-in across the guard's accounts; filled by attachLastSignIns for Never submitted rows only (null elsewhere, or when it could not be read). */
  lastSignInAt: string | null
  /** The sign-in read failed for at least one of this guard's accounts (#2601 R2-B2): a time from another login may predate the form, so "not since" cannot be stated as fact. */
  lastSignInUnknown: boolean
  /** The linked roster guard (null when the account is not linked to an employee). */
  employeeId: string | null
  /** Why a `no_account` row has no working login (set by splitOverdueForChase only). */
  noAccountReason?: ChaseReason
}

export type SubmissionRow = {
  id: string
  /** The report's guard, for the profile link. */
  employeeId: string
  submittedAt: string
  employeeName: string | null
  guardCode: string | null
  submitterEmail: string | null   // set only when filed on behalf
  status: 'changed' | 'no_changes'
  changedFields: string[]
  /** The supervisor address check of this update (label + chip tone), null when it has none (filed before the check started). */
  check?: { label: string; tone: CheckTone } | null
}

type ActiveProfile = {
  id: string; email: string; full_name: string | null; roles: string[] | null
  last_accessibility_at: string | null
  last_seen_at: string | null
}

// One request-scoped fetch of the active profiles + multi-account links,
// shared by loadOverdueRows / loadAccessibilityMetrics / loadComplianceTrend
// — each used to re-fetch both on every call (audit Tier-2 item 10b).
// Column set is the superset the three consumers need. Admins are excluded
// here once: they're exempt from the middleware accessibility gate, so every
// consumer drops them (list rows AND rate numerator/denominator alike).
export const getActiveNonAdminProfiles = cache(async (): Promise<{
  activeNonAdmins: ActiveProfile[]
  links: Awaited<ReturnType<typeof fetchMultiAccountLinks>>
  /** EVERY active account (admins included, flagged) from the same read: the chase view classifies roster guards against it. */
  activeAccounts: Map<string, ChaseAccount>
}> => {
  const supabase = await createClient()
  // Paged (past PostgREST's 1,000-row cap) and throwing on a failed read: the chase classifier treats an id missing from this set as an
  // inactive login, so a short or empty result would file linked guards under No account.
  const [activeProfiles, links] = await Promise.all([
    // Read by the server: every caller has passed its page or route gate.
    fetchAllRows<ActiveProfile>(() =>
      createAdminClient()
        .from('profiles')
        .select('id, email, full_name, roles, last_accessibility_at, last_seen_at')
        .eq('status', 'active'),
    ),
    // Strict: a failed links read must error the page, not show singleton rows that disagree with the chase table (#2547).
    fetchMultiAccountLinks(supabase, { strict: true }),
  ])
  const activeNonAdmins = activeProfiles.filter((p) => !isAdminRole(p.roles))
  const activeAccounts = new Map<string, ChaseAccount>(activeProfiles.map((p) => [p.id, {
    id: p.id, isAdmin: isAdminRole(p.roles), lastAccessibilityAt: p.last_accessibility_at,
  }]))
  return { activeNonAdmins, links, activeAccounts }
})

const LAST_SIGN_IN_CONCURRENCY = 10

/** auth.users.last_sign_in_at per account id (service role: auth.users is not readable by the caller). `failed` holds the ids whose read failed or
 *  could not be made (no service role): they are unknown, which the row shows as such rather than as "never signed in". At most
 *  LAST_SIGN_IN_CONCURRENCY reads in flight. */
async function fetchLastSignIns(ids: string[]): Promise<{ at: Map<string, string>; failed: Set<string> }> {
  const at = new Map<string, string>()
  const failed = new Set<string>()
  if (ids.length === 0) return { at, failed }
  if (!hasAdminClient()) return { at, failed: new Set(ids) }
  const admin = createAdminClient()
  let next = 0
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++]
      try {
        const { data, error } = await admin.auth.admin.getUserById(id)
        if (error) throw error
        const when = data?.user?.last_sign_in_at
        if (when) at.set(id, when)
      } catch (error) {
        failed.add(id)
        console.warn('[accessibility/loader] last sign-in read failed', { error })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(LAST_SIGN_IN_CONCURRENCY, ids.length) }, worker))
  return { at, failed }
}

/** Fill lastSignInAt / lastSignInUnknown on the Never submitted rows given (other rows pass through). The page calls it on the rendered page's rows
 *  only, the CSV export on its full set: one auth-admin read per login would otherwise repeat on every sort / page / filter change. */
export async function attachLastSignIns(rows: OverdueRow[]): Promise<OverdueRow[]> {
  const never = new Set(rows.filter((r) => r.status === 'never' || (r.status === 'unlinked' && !r.lastSubmittedAt)))
  if (never.size === 0) return rows
  const { at, failed } = await fetchLastSignIns(Array.from(new Set([...never].flatMap((r) => r.accountIds))))
  return rows.map((r) => {
    if (!never.has(r)) return r
    const lastSignInAt = newestIso(r.accountIds.map((id) => at.get(id)))
    return { ...r, lastSignInAt, lastSignInUnknown: r.accountIds.some((id) => failed.has(id)) }
  })
}

/** What neverSubmittedHint reads for one guard. */
export type SignInState = { lastSignInAt: string | null; lastSeenAt: string | null; lastSignInUnknown: boolean }

/** Sign-in state per employee id for the chase pack's Never submitted guards (a full pass: the pack lists every one). */
export async function loadGuardSignIns(guards: Array<{ employeeId: string; accountIds: string[] }>): Promise<Map<string, SignInState>> {
  const out = new Map<string, SignInState>()
  if (guards.length === 0) return out
  const [{ activeNonAdmins }, { at, failed }] = await Promise.all([
    getActiveNonAdminProfiles(),
    fetchLastSignIns(Array.from(new Set(guards.flatMap((g) => g.accountIds)))),
  ])
  const seen = new Map(activeNonAdmins.map((p) => [p.id, p.last_seen_at]))
  for (const g of guards) {
    const lastSignInAt = newestIso(g.accountIds.map((id) => at.get(id)))
    out.set(g.employeeId, {
      lastSignInAt, lastSeenAt: newestIso(g.accountIds.map((id) => seen.get(id))),
      lastSignInUnknown: g.accountIds.some((id) => failed.has(id)),
    })
  }
  return out
}

/** Newest of the given ISO instants (null when none). */
function newestIso(values: Array<string | null | undefined>): string | null {
  let max: string | null = null
  for (const v of values) if (v && (!max || v > max)) max = v
  return max
}

/** The guard groups every Overdue number is judged on (list, tile, rate): each login under the roster guard that owns it. */
async function loadOwnerGroups(): Promise<{
  groups: ActiveProfile[][]; owners: Map<string, string>; roster: ChaseEmployee[]; links: Map<string, GroupLink>
}> {
  const [{ activeNonAdmins, links }, roster] = await Promise.all([getActiveNonAdminProfiles(), loadChaseRoster()])
  const owners = resolveLoginOwners(roster, links)
  return { groups: Array.from(groupProfilesByOwner(activeNonAdmins, owners, links).values()), owners, roster, links }
}

export async function loadOverdueRows(): Promise<OverdueRow[]> {
  const supabase = await createClient()
  const now = getRequestNow()

  const { groups, owners, roster, links } = await loadOwnerGroups()

  // Guard-centric: group each login under the roster guard that OWNS it (the chase table's own rule, resolveLoginOwners), THEN judge
  // overdue-ness on the group's NEWEST stamp — a guard who files from one account is compliant on all of them (the DB trigger keeps the stamps
  // synced; the group max is defense in depth). Grouping first by the raw links map would let a resigned employee's recently confirmed login
  // hide the active guard who owns the shared one (#2553). A login with no roster owner keeps the links grouping (an "unlinked" row).
  const rosterById = new Map(roster.map((e) => [e.id, e]))
  const overdueGroups = groups
    .map((members) => ({ members, lastAt: groupMaxStamp(members) }))
    .filter((g) => isOverdue(g.lastAt, now))
  if (overdueGroups.length === 0) return []

  const ids = overdueGroups.flatMap((g) => g.members.map((m) => m.id))
  const empByUser = await fetchEmployeesByUserIds(supabase, ids)

  // Last-nudged + email-failure marker (service-role — notifications /
  // email_send_log RLS is own-row or admin-only). Bounded to 60d: the
  // columns only matter for the 24h throttle + a recency hint.
  let lastNudged = new Map<string, string>()
  let emailFailed = new Map<string, boolean>()
  // A failed read must not look like "never reminded, no email failure": the rows carry reminderCheckFailed and the page says so.
  // No service-role client means the reads cannot be made at all: unknown, same as the sign-in read.
  let reminderCheckFailed = !hasAdminClient()
  if (hasAdminClient()) {
    const admin = createAdminClient() as any // eslint-disable-line @typescript-eslint/no-explicit-any
    const sinceIso = new Date(now - 60 * 24 * 60 * 60 * 1000).toISOString()
    try {
      const [notifRows, emailRows] = await Promise.all([
        selectAllInChunks(ids, (chunk) =>
          admin.from('notifications')
            .select('recipient_id, created_at')
            .eq('kind', NUDGE_KIND)
            .gte('created_at', sinceIso)
            .in('recipient_id', chunk),
        ),
        selectAllInChunks(ids, (chunk) =>
          admin.from('email_send_log')
            .select('resource_id, status, created_at')
            .eq('kind', NUDGE_KIND)
            .gte('created_at', sinceIso)
            .in('resource_id', chunk),
        ),
      ])
      lastNudged = latestByRecipient(notifRows as Array<{ recipient_id: string; created_at: string }>)
      emailFailed = latestStatusByResource(
        emailRows as Array<{ resource_id: string; status: string; created_at: string }>,
      )
    } catch (error) {
      reminderCheckFailed = true
      console.warn('[accessibility/loader] last-reminder read failed', { error })
    }
  }

  return overdueGroups
    .map((g): OverdueRow => {
      const ownerId = owners.get(g.members[0].id)
      const ownerEmp = ownerId ? rosterById.get(ownerId) : undefined
      const primary = ownerEmp ? ownerEmp.userId : links.get(g.members[0].id)?.primaryUserId
      const rep = pickRepresentative(g.members, primary)
      const ordered = [rep, ...g.members.filter((m) => m.id !== rep.id)]
      const emp = empByUser.get(rep.id)
      const nudgedIsos = g.members
        .map((m) => lastNudged.get(m.id))
        .filter((v): v is string => !!v)
      return {
        id: rep.id,
        email: rep.email,
        accountIds: ordered.map((m) => m.id),
        accountEmails: ordered.map((m) => m.email),
        // A roster owner names the row (the resigned employee that also lists the login must not).
        guardName: ownerEmp ? ownerEmp.fullName : emp?.full_name ?? rep.full_name ?? null,
        guardCode: ownerEmp ? ownerEmp.guardCode : emp?.guard_code ?? null,
        detachmentId: ownerEmp ? ownerEmp.detachmentId : emp?.detachment_id ?? null,
        detachmentName: ownerEmp ? ownerEmp.detachmentName : emp?.detachment_name ?? null,
        lastSubmittedAt: g.lastAt,
        daysOverdue: daysOverdue(g.lastAt, now),
        lastNudgedAt: nudgedIsos.length > 0 ? nudgedIsos.sort().at(-1)! : null,
        emailFailed: g.members.some((m) => emailFailed.get(m.id) === true),
        reminderCheckFailed,
        status: g.lastAt ? 'overdue' : 'never',
        employeeId: ownerId ?? emp?.id ?? null,
        lastSeenAt: newestIso(g.members.map((m) => m.last_seen_at)),
        lastSignInAt: null,
        lastSignInUnknown: false,
      }
    })
    // Never-submitted first, then oldest submission first (old page's order).
    .sort((a, b) => {
      const ax = a.lastSubmittedAt ?? ''
      const bx = b.lastSubmittedAt ?? ''
      if (!ax && bx) return -1
      if (ax && !bx) return 1
      return ax.localeCompare(bx)
    })
}

/** Reduce email_send_log rows to the latest status per resource_id (guard user id). */
function latestStatusByResource(
  rows: Array<{ resource_id: string; status: string; created_at: string }>,
): Map<string, boolean> {
  const latestAt = new Map<string, string>()
  const latestStatus = new Map<string, string>()
  for (const r of rows) {
    const prev = latestAt.get(r.resource_id)
    if (!prev || r.created_at > prev) {
      latestAt.set(r.resource_id, r.created_at)
      latestStatus.set(r.resource_id, r.status)
    }
  }
  const failed = new Map<string, boolean>()
  for (const [id, status] of latestStatus) failed.set(id, status === 'failed')
  return failed
}

export type SubmissionsSection = {
  rows: SubmissionRow[]
  total: number
  page: number
  perPage: number
  searchCapped: boolean   // search matched more guards than SEARCH_MATCH_CAP; ids were capped
  /** A count, page or name read failed: the section shows "couldn't load", never an empty list (rows is [] then). */
  failed?: boolean
}

/** Thrown by loadSubmissionsForExport when a read fails: the route answers with an error instead of a CSV that stops short. */
export class SubmissionsReadError extends Error {
  constructor() { super('The submissions could not be read.'); this.name = 'SubmissionsReadError' }
}

// Cap on matching-guard ids fed to `.in('employee_id', ids)`. Kept ≤ 50 to
// stay well under the 100-UUID URL-truncation rule (CLAUDE.md hard rule).
const SEARCH_MATCH_CAP = 50

/** Column-sort → base-table ORDER BY for the submissions tab.
 *
 *  Only `submittedAt` is here, and that is deliberate: `employeeName` and
 *  `guardCode` are NOT columns on accessibility_reports — they arrive from an
 *  employees fan-out that runs AFTER the page has been sliced, so ordering by
 *  them server-side is impossible without restructuring the query, and doing
 *  it in memory would only reorder the visible 25 rows while claiming to sort
 *  the whole set. Their `sortable` markers were removed from
 *  accessibility-columns.tsx to match; keep the two in lockstep. */
const SUBMISSIONS_SORT_COLUMN: Record<string, string> = {
  submittedAt: 'submitted_at',
}

/** The `?check=` filter, resolved: the embed + predicate for accessibility_reports, run with the admin client (the check tables are service-role
 *  only). It refuses unless the caller is an active admin who can view Deployment (the page and the CSV route have their own gates; this is the one
 *  that sits in front of the admin-client read itself). `'none'` = nothing can match (Unconfirmed > 7 days before the go-live). No filter = null. */
async function resolveCheckFilter(check: CheckFilter | null | undefined): Promise<{
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any; embed: string; apply: (q: any) => any
} | 'none' | null> {
  if (!check) return null
  if (!(await addressCheckReadAllowed())) throw new Error('Forbidden: the supervisor check filter needs an active admin with Deployment access.')
  const client = createAdminClient()
  let cutoff: string | null = null
  let liveAged = false
  if (check === 'overdue' || check === 'waiting') {
    const { data, error } = await client.from('accessibility_address_check_settings').select('live_since').limit(1).maybeSingle()
    if (error) { console.error('[accessibility/loader] check settings read failed', { code: error.code }); throw new Error('Could not read the address check settings.') }
    const live = data?.live_since ? Date.parse(data.live_since as string) : NaN
    const now = getRequestNow()
    // _aac_overdue: greatest(submitted_at, live_since) + 7 days <= now. Both legs: the go-live must itself be 7 days old, and the submission too.
    liveAged = !Number.isNaN(live) && live + OVERDUE_AFTER_MS <= now
    if (check === 'overdue' && !liveAged) return 'none'
    cutoff = new Date(now - OVERDUE_AFTER_MS).toISOString()
  }
  return {
    client,
    embed: ', accessibility_address_checks!inner(status, submitted_at)',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    apply: (q: any) => {
      let query = q.eq('accessibility_address_checks.status', check === 'overdue' ? 'waiting' : check)
      // one value per label: "Waiting" is the waiting rows that are NOT overdue, "Unconfirmed > 7 days" the ones that are (before the go-live is 7 days old nobody is overdue)
      if (cutoff && check === 'overdue') query = query.lte('accessibility_address_checks.submitted_at', cutoff)
      if (cutoff && check === 'waiting' && liveAged) query = query.gt('accessibility_address_checks.submitted_at', cutoff)
      return query
    },
  }
}

/** Puts each update's supervisor-check words on the rows (one label call for the page). Skipped without the read gate (the rows read "—"); a failed
 *  read says "Unavailable" rather than "—", so a read failure never looks like "no check". */
async function attachCheckLabels(rows: SubmissionRow[]): Promise<SubmissionRow[]> {
  if (rows.length === 0 || !(await addressCheckReadAllowed())) return rows
  const loaded = await loadCheckLabels(createAdminClient(), rows.map((r) => r.id))
  if (!loaded) return rows.map((r) => ({ ...r, check: { label: 'Unavailable', tone: 'neutral' as CheckTone } }))
  const now = getRequestNow()
  return rows.map((r) => {
    const l = loaded.labels.get(r.id) ?? null
    return { ...r, check: l ? { label: checkStatusLabel(l, loaded.liveSince, now), tone: checkStatusTone(l, loaded.liveSince, now) } : null }
  })
}

/** The employees and submitter profiles behind one set of reports; null when either read failed. */
async function readSubmissionNames(
  supabase: Awaited<ReturnType<typeof createClient>>, employeeIds: string[], userIds: string[],
): Promise<{
  emps: Array<{ id: string; full_name: string | null; guard_code: string | null; user_id: string | null; linked_user_ids: string[] | null }>
  submitters: Array<{ id: string; email: string }>
} | null> {
  try {
    const [emps, submitters] = await Promise.all([
      selectInChunksStrict(employeeIds, (chunk) =>
        supabase.from('employees').select('id, full_name, guard_code, user_id, linked_user_ids').in('id', chunk)),
      selectInChunksStrict(userIds, (chunk) =>
        createAdminClient().from('profiles').select('id, email').in('id', chunk)),
    ])
    return {
      emps: emps as NonNullable<Awaited<ReturnType<typeof readSubmissionNames>>>['emps'],
      submitters: submitters as Array<{ id: string; email: string }>,
    }
  } catch (error) {
    console.warn('[accessibility/loader] submission names read failed', { error })
    return null
  }
}

export async function loadSubmissionsSection(opts: {
  status: 'changed' | 'no_changes'; page: number; q: string
  fromDate: string | null; toDate: string | null
  /** Restrict to guards CURRENTLY in these detachments (resolveSubmissionScope; at most SUBMISSION_FILTER_MAX_DETACHMENTS ids). */
  detachmentIds?: string[] | null
  /** Active column sort; unsupported/absent keys fall back to newest-first. */
  sort?: SortState
  /** `?check=`: only updates whose supervisor check has this status; applied before the count and the page range. */
  check?: CheckFilter | null
}): Promise<SubmissionsSection> {
  const supabase = await createClient()
  const checkF = await resolveCheckFilter(opts.check)
  // Nothing can match (Unconfirmed > 7 days before the go-live): an empty section, not an unfiltered one.
  if (checkF === 'none') return { rows: [], total: 0, page: 1, perPage: SUBMISSIONS_PAGE_SIZE, searchCapped: false }
  // The reports themselves are read with the admin client only when a check filter needs the service-only check table; everything else keeps RLS.
  const reportsDb = checkF ? checkF.client : supabase
  const perPage = SUBMISSIONS_PAGE_SIZE
  const page = Math.max(1, opts.page)
  const hadChanges = opts.status === 'changed'

  // Search: resolve guard name/code → employee ids first via the shared
  // searchEmployees helper (tokenizes on whitespace so "Last, First" matches,
  // folds accents, escapes wildcards, and hits the trigram indexes). History
  // search → activeOnly:false so submissions from now-inactive guards surface.
  // Zero matches means zero rows — skip the reports query entirely.
  let empFilterIds: string[] | null = null
  let searchCapped = false
  if (opts.q.trim().length > 0) {
    const matches = await searchEmployees(opts.q, { activeOnly: false, limit: SEARCH_MATCH_CAP })
    searchCapped = matches.length >= SEARCH_MATCH_CAP
    empFilterIds = matches.map((m) => m.id)
    if (empFilterIds.length === 0) return { rows: [], total: 0, page: 1, perPage, searchCapped }
  }

  // A detachment filter inner-joins the guard's CURRENT detachment (not where they were when they filed).
  const embed = (opts.detachmentIds ? ', employees!inner(detachment_id)' : '') + (checkF ? checkF.embed : '')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const applyFilters = (q: any) => {
    let query = q.eq('had_changes', hadChanges)
    if (checkF) query = checkF.apply(query)
    // wide-scope-ok: resolveSubmissionScope caps the ids at SUBMISSION_FILTER_MAX_DETACHMENTS (90), under the 100-id URL rule
    if (opts.detachmentIds) query = query.in('employees.detachment_id', opts.detachmentIds)
    if (opts.fromDate) query = query.gte('submitted_at', phtDayBoundsUtc(opts.fromDate).gteUtc)
    if (opts.toDate) query = query.lte('submitted_at', phtDayBoundsUtc(opts.toDate).lteUtc)
    if (empFilterIds) query = query.in('employee_id', empFilterIds)
    return query
  }

  // Count first so we can clamp the requested page into range. A stale/manual
  // over-range page (e.g. ?changed_page=999 after the set shrank) would
  // otherwise show an empty section whose only pager link steps to yet another
  // empty page — clamp to the last real page instead (matches rev-1 behavior).
  const { count, error: countErr, status: countStatus } = await applyFilters(
    reportsDb.from('accessibility_reports').select(`id${embed}`, { count: 'exact', head: true }),
  )
  // status 0 with no error is a network failure, not an empty section (same contract as fetchAllRows).
  if (countErr || countStatus === 0) {
    console.warn('[accessibility/loader] loadSubmissionsSection count failed', { error: countErr })
    return { rows: [], total: 0, page: 1, perPage, searchCapped, failed: true }
  }
  const total = count ?? 0
  const maxPage = Math.max(1, Math.ceil(total / perPage))
  const clampedPage = Math.min(page, maxPage)

  // Sorted ORDER BY, defaulting to newest-first. `submitted_at` is unique
  // enough in practice, but ties still need a total order or LIMIT/OFFSET
  // paging can repeat or drop rows (CLAUDE.md hard rule) — `id` is the
  // tiebreak.
  const sortCol = opts.sort ? SUBMISSIONS_SORT_COLUMN[opts.sort.key] : undefined
  const ascending = sortCol ? opts.sort!.dir === 'asc' : false
  const { data: pageData, error: pageErr, status: pageStatus } = await applyFilters(
    reportsDb.from('accessibility_reports')
      .select(`id, employee_id, submitted_by, submitted_at, had_changes, changed_fields${embed}`),
  )
    .order(sortCol ?? 'submitted_at', { ascending })
    .order('id', { ascending: true })
    .range((clampedPage - 1) * perPage, clampedPage * perPage - 1)
  if (pageErr || pageStatus === 0) {
    console.warn('[accessibility/loader] loadSubmissionsSection page read failed', { error: pageErr })
    return { rows: [], total: 0, page: clampedPage, perPage, searchCapped, failed: true }
  }

  const reports = (pageData ?? []) as Array<{
    id: string; employee_id: string; submitted_by: string | null; submitted_at: string
    had_changes: boolean; changed_fields: string[] | null
  }>

  const employeeIds = Array.from(new Set(reports.map((r) => r.employee_id)))
  // submitted_by is NULL once the login was deleted (F6: ON DELETE SET NULL); such a report shows no submitter
  const userIds = Array.from(new Set(reports.flatMap((r) => (r.submitted_by ? [r.submitted_by] : []))))
  // Strict: a failed name read would print blank names, so it fails the section instead (see SubmissionsSection.failed).
  const names = await readSubmissionNames(supabase, employeeIds, userIds)
  if (!names) return { rows: [], total: 0, page: clampedPage, perPage, searchCapped, failed: true }
  const { emps, submitters } = names
  const empById = new Map((emps as Array<{
    id: string; full_name: string | null; guard_code: string | null
    user_id: string | null; linked_user_ids: string[] | null
  }>).map((e) => [e.id, e]))
  const emailById = new Map((submitters as Array<{ id: string; email: string }>).map((p) => [p.id, p.email]))

  const rows: SubmissionRow[] = reports.map((r) => {
    const emp = empById.get(r.employee_id)
    // "on behalf" = the submitter account is not linked to the subject employee.
    const own = !!emp && !!r.submitted_by && (emp.user_id === r.submitted_by || (emp.linked_user_ids ?? []).includes(r.submitted_by))
    return {
      id: r.id,
      employeeId: r.employee_id,
      submittedAt: r.submitted_at,
      employeeName: emp?.full_name ?? null,
      guardCode: emp?.guard_code ?? null,
      submitterEmail: own || !r.submitted_by ? null : emailById.get(r.submitted_by) ?? null,
      status: r.had_changes ? 'changed' : 'no_changes',
      changedFields: r.changed_fields ?? [],
      check: null,
    }
  })

  return { rows: await attachCheckLabels(rows), total, page: clampedPage, perPage, searchCapped }
}

const MAX_EXPORT_ROWS = 10000

/** Unpaginated read for the submissions CSV export — same filter/search/
 *  row-mapping as loadSubmissionsSection but capped at MAX_EXPORT_ROWS
 *  instead of paged, ordered submitted_at desc. `type: 'all'` skips the
 *  had_changes filter entirely (both statuses in one export). */
export async function loadSubmissionsForExport(opts: {
  q: string; fromDate: string | null; toDate: string | null
  type: 'changed' | 'no_changes' | 'all'
  /** Same detachment restriction as loadSubmissionsSection, so the CSV matches the screen. */
  detachmentIds?: string[] | null
  /** Same `?check=` filter as the screen, so the CSV matches it. */
  check?: CheckFilter | null
}): Promise<SubmissionRow[]> {
  const supabase = await createClient()
  const checkF = await resolveCheckFilter(opts.check)
  if (checkF === 'none') return []
  const reportsDb = checkF ? checkF.client : supabase

  // Same search resolution as loadSubmissionsSection: shared searchEmployees
  // ("Last, First"-aware, wildcard-escaped, indexed) + activeOnly:false so the
  // export includes now-inactive guards' history. Capped ids keep `.in()`
  // URL-safe (100-UUID rule). Zero matches → empty export.
  let empFilterIds: string[] | null = null
  if (opts.q.trim().length > 0) {
    const matches = await searchEmployees(opts.q, { activeOnly: false, limit: SEARCH_MATCH_CAP })
    empFilterIds = matches.map((m) => m.id)
    if (empFilterIds.length === 0) return []
  }

  // Page through in PostgREST-max-rows-sized chunks up to MAX_EXPORT_ROWS. A
  // single .range(0, 9999) is silently capped at PostgREST's max-rows (1000),
  // so a >1000-row export would truncate with no warning — loop instead.
  const PAGE = 1000
  type Report = {
    id: string; employee_id: string; submitted_by: string | null; submitted_at: string
    had_changes: boolean; changed_fields: string[] | null
  }
  const reports: Report[] = []
  for (let offset = 0; offset < MAX_EXPORT_ROWS; offset += PAGE) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let query: any = reportsDb
      .from('accessibility_reports')
      .select(`id, employee_id, submitted_by, submitted_at, had_changes, changed_fields${opts.detachmentIds ? ', employees!inner(detachment_id)' : ''}${checkF ? checkF.embed : ''}`)
    if (checkF) query = checkF.apply(query)
    // wide-scope-ok: resolveSubmissionScope caps the ids at SUBMISSION_FILTER_MAX_DETACHMENTS (90), under the 100-id URL rule
    if (opts.detachmentIds) query = query.in('employees.detachment_id', opts.detachmentIds)
    if (opts.type !== 'all') query = query.eq('had_changes', opts.type === 'changed')
    if (opts.fromDate) query = query.gte('submitted_at', phtDayBoundsUtc(opts.fromDate).gteUtc)
    if (opts.toDate) query = query.lte('submitted_at', phtDayBoundsUtc(opts.toDate).lteUtc)
    if (empFilterIds) query = query.in('employee_id', empFilterIds)
    const end = Math.min(offset + PAGE, MAX_EXPORT_ROWS) - 1
    const { data, error, status } = await query
      .order('submitted_at', { ascending: false })
      .range(offset, end)
    // A failed page must not end the loop quietly: the CSV would stop short and look complete.
    if (error || status === 0) { console.warn('[accessibility/loader] loadSubmissionsForExport read failed', { error }); throw new SubmissionsReadError() }
    const batch = (data ?? []) as Report[]
    reports.push(...batch)
    if (batch.length < PAGE) break // last page
  }

  const employeeIds = Array.from(new Set(reports.map((r) => r.employee_id)))
  // submitted_by is NULL once the login was deleted (F6: ON DELETE SET NULL); such a report shows no submitter
  const userIds = Array.from(new Set(reports.flatMap((r) => (r.submitted_by ? [r.submitted_by] : []))))
  const names = await readSubmissionNames(supabase, employeeIds, userIds)
  if (!names) throw new SubmissionsReadError()
  const { emps, submitters } = names
  const empById = new Map((emps as Array<{
    id: string; full_name: string | null; guard_code: string | null
    user_id: string | null; linked_user_ids: string[] | null
  }>).map((e) => [e.id, e]))
  const emailById = new Map((submitters as Array<{ id: string; email: string }>).map((p) => [p.id, p.email]))

  const mapped = reports.map((r): SubmissionRow => {
    const emp = empById.get(r.employee_id)
    const own = !!emp && !!r.submitted_by && (emp.user_id === r.submitted_by || (emp.linked_user_ids ?? []).includes(r.submitted_by))
    return {
      id: r.id,
      employeeId: r.employee_id,
      submittedAt: r.submitted_at,
      employeeName: emp?.full_name ?? null,
      guardCode: emp?.guard_code ?? null,
      submitterEmail: own || !r.submitted_by ? null : emailById.get(r.submitted_by) ?? null,
      status: r.had_changes ? 'changed' : 'no_changes',
      changedFields: r.changed_fields ?? [],
      check: null,
    }
  })
  return attachCheckLabels(mapped)
}

export type AccessibilityMetrics = {
  /** The four report counts are null when their read failed (never 0: the tile says "Couldn't load"). */
  submittedToday: number | null
  submittedCycle: number | null
  cycleNoChanges: number | null
  cycleWithChanges: number | null
  activeCount: number
  overdueCount: number
}

export async function loadAccessibilityMetrics(): Promise<AccessibilityMetrics> {
  const supabase = await createClient()
  const now = Date.now()
  const cycleStartIso = new Date(now - ACCESSIBILITY_CYCLE_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const dayStartIso = phtDayBoundsUtc(getRequestTodayPHT()).gteUtc

  // A failed read (an `error`, or no count back) is null, never 0: a broken read must not look like "nobody submitted".
  const count = (q: Promise<{ count: number | null; error?: unknown }>) => q.then((r) => {
    if (r.error || r.count == null) {
      console.warn('[accessibility/loader] metric count read failed')
      return null
    }
    return r.count
  })
  const [submittedToday, submittedCycle, cycleNoChanges, cycleWithChanges, { groups }] = await Promise.all([
    count(supabase.from('accessibility_reports').select('id', { count: 'exact', head: true }).gte('submitted_at', dayStartIso) as any), // eslint-disable-line @typescript-eslint/no-explicit-any
    count(supabase.from('accessibility_reports').select('id', { count: 'exact', head: true }).gte('submitted_at', cycleStartIso) as any), // eslint-disable-line @typescript-eslint/no-explicit-any
    count(supabase.from('accessibility_reports').select('id', { count: 'exact', head: true }).gte('submitted_at', cycleStartIso).eq('had_changes', false) as any), // eslint-disable-line @typescript-eslint/no-explicit-any
    count(supabase.from('accessibility_reports').select('id', { count: 'exact', head: true }).gte('submitted_at', cycleStartIso).eq('had_changes', true) as any), // eslint-disable-line @typescript-eslint/no-explicit-any
    loadOwnerGroups(),
  ])
  // Guard-centric: count guards (linked accounts collapse), matching the
  // Overdue tab's row population (denominator and numerator alike).
  const activeCount = groups.length
  const overdueCount = groups.filter((g) => isOverdue(groupMaxStamp(g), now)).length

  return { submittedToday, submittedCycle, cycleNoChanges, cycleWithChanges, activeCount, overdueCount }
}

/** `failed` = a submissions count for the trend failed: `points` is empty then and the page says so instead of dropping the line silently. */
export async function loadComplianceTrend(cycles = 6): Promise<{ points: CyclePoint[]; failed: boolean }> {
  const supabase = await createClient()
  const now = Date.now()
  const cycleMs = ACCESSIBILITY_CYCLE_DAYS * 24 * 60 * 60 * 1000
  // One exact head count per cycle window (like the metric counts): a row read would stop at the 1,000-row API cap and under-plot a busy cycle.
  // A failed count (an `error`, no count back, or the status-0 transport failure) fails the whole trend.
  const ends = Array.from({ length: cycles }, (_, k) => now - (cycles - 1 - k) * cycleMs)
  const [counts, { groups }] = await Promise.all([
    Promise.all(ends.map(async (end) => {
      const r = await (supabase.from('accessibility_reports').select('id', { count: 'exact', head: true })
        .gt('submitted_at', new Date(end - cycleMs).toISOString()).lte('submitted_at', new Date(end).toISOString()) as any) as { count: number | null; error?: unknown; status?: number } // eslint-disable-line @typescript-eslint/no-explicit-any
      return r.error || r.count == null || r.status === 0 ? null : r.count
    })),
    loadOwnerGroups(),
  ])
  if (counts.some((c) => c == null)) {
    console.warn('[accessibility/loader] compliance trend read failed')
    return { points: [], failed: true }
  }
  // Guard-centric headcount, matching loadAccessibilityMetrics' denominator.
  const headcount = groups.length
  return { points: ends.map((end, k) => cyclePoint(end, counts[k] as number, headcount)), failed: false }
}
