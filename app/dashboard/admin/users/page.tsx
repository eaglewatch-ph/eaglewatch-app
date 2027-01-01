import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { getAdminContext } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import UsersSection, { type LinkedEmployee, type Row, type UserRowProfile } from './UsersSection'
import { LinkedRowsProvider } from './LinkedRows'
import UsersTabs from './UsersTabs'
import type { LinkMatch } from './InlineLinkMatch'
import GlobalUserSearch, { type UserSearchRecord } from './GlobalUserSearch'
import MultipleLoginsSection from './MultipleLoginsSection'
import ReturnedLoginsSection, { type ReturnedLogin } from './ReturnedLoginsSection'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { groupMultiLoginEmployees, replacedLoginCheck, type EmployeeLinks } from '@/lib/account-links/multi-login'
import { splitAdminAccounts, isAdminAccount } from '@/lib/account-links/user-buckets'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { findEmployeesByClaimedCodes, type MatchEmployeeRow } from './match-lookup'
import { lookupOfficeNameMatches, lookupPendingNameMatches, unlinkedOfficeNameInputs } from './name-match'
import { isSystemActor } from '@/lib/system-actor'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { tenureText } from './match-compare'
import { UUID_RE } from '@/lib/uuid'

export const metadata = { title: 'Manage Users' }

const PENDING_PROFILE_NEXT_STEP = 'Awaiting profile setup: ask them to finish the sign-up form, or link them now by their verified roster code (Manage → Employee link).'
const UNLINKED_OFFICE_NEXT_STEP = 'Accounts marked Office staff have no guard code: nothing links them, and nothing is granted automatically.'
const PENDING_PROFILE_NEXT_STEP_SUPER = ' Head-office staff with no guard code: grant admin access in Manage.'

type PageProfile = UserRowProfile & { last_seen_at: string | null }

type SearchParams = Promise<Record<string, string | string[] | undefined>>

export default async function AdminUsersPage({ searchParams }: { searchParams: SearchParams }) {
  // ?login=<profile id> comes from the "needs linking" notice: show that exact login. Only a single well-formed uuid counts.
  const sp = await searchParams
  const loginParam = typeof sp.login === 'string' && UUID_RE.test(sp.login) ? sp.login : null
  // The Active accounts tab (most of the accounts) is read in full and sent only when asked for; UsersTabs asks. Otherwise only its count.
  const showActive = sp.tab === 'active'
  const ctx = await getAdminContext()
  const supabase = await createClient()
  // The employee profile's own gate (requireAdminSection('human-resources')): the link toast's "Open employee" is offered only to a viewer it admits.
  const canOpenEmployees = canViewSection(await getAdminAccess(), 'human-resources')
  // One server instant for the whole render, taken before the reads: the relative-time labels hydrate identically, and a newer value
  // tells the client these rows were read afresh (LinkedRows).
  const now = getRequestNow()
  const today = getRequestTodayPHT()

  // The three base reads are independent — run them in parallel instead of
  // the previous 3 serial round-trips. Each goes through fetchAllRows (1000
  // rows/page) because all three are already >500 rows and PostgREST silently
  // caps a single request at 1000 — a bare .limit() would truncate this page
  // the moment accounts pass that mark.
  //
  // Activity read: "last meaningful action" per account from the derived view.
  // Use the service-role admin client so the full history is visible
  // regardless of RLS (this is a server component, already admin-gated).
  // Degrade gracefully to the SSR client if the service-role env isn't
  // present. The view isn't in the generated types yet — cast at the boundary.
  //
  // Employees read: match by either employees.user_id OR any uuid in
  // employees.linked_user_ids (additional Google accounts attached to the same
  // physical guard). Filter server-side to employees that *could* match a
  // profile — the employees table has 10K+ rows but only ~500 are user-linked.
  // The old approach passed every profile UUID via PostgREST `.or(... .in(...))`,
  // which built a 15K-char URL that Supabase silently truncates on production,
  // losing most matches and showing nearly every account as unlinked / pending.
  // `linked_user_ids` defaults to `{}` (empty array), not NULL, so we filter
  // with `neq.{}` rather than `not.is.null` — the latter would match every
  // row in the table.
  // v_user_last_activity is service-role-only (audit_log's RLS policy
  // subqueries auth.users, which authenticated cannot read) — without the
  // admin client, skip the read instead of throwing.
  // The accounts are read by the server: getAdminContext() above admits an active admin only.
  type Activity = { uid: string | null; last_activity: string | null }
  // Logins turned off because a newer one replaced them (#603, open markers): service-role-only, and read for the Active tab only.
  type ReplacedLogin = { employee_id: string; account_id: string }
  const [allProfiles, everyActivity, empData, replacedData] = await Promise.all([
    fetchAllRows<PageProfile>(
      // Only what the page and its client components read: every account is serialised to the browser.
      () => createAdminClient().from('profiles').select('id, email, full_name, roles, status, created_at, guard_code_input, first_name, middle_name, last_name, suffix, contact_number, profile_form_submitted_at, office_staff_claim, admin_classifications, last_seen_at').order('created_at', { ascending: false }),
      1000,
    ),
    showActive && hasAdminClient()
      ? fetchAllRows<Activity>(
          () => (createAdminClient() as any).from('v_user_last_activity').select('uid, last_activity'),
          1000,
          { tiebreak: 'uid' },
        )
      : Promise.resolve([]),
    // employees has two detachment FKs, so the embed names detachment_id (a bare detachments(name) throws PGRST201).
    fetchAllRows<Omit<LinkedEmployee, 'detachment_name'> & { user_id: string | null; first_name: string | null; last_name: string | null; linked_user_ids?: string[] | null; detachments?: { name: string | null } | { name: string | null }[] | null }>(
      // Without the Active tab, the linked employees are read only to put each account in its bucket and to feed the search box.
      () =>
        showActive
          ? supabase.from('employees').select('id, user_id, linked_user_ids, guard_code, full_name, first_name, last_name, employee_type, status, detachment_id, detachments:detachment_id(name)').or('user_id.not.is.null,linked_user_ids.neq.{}')
          : supabase.from('employees').select('id, user_id, linked_user_ids, guard_code, first_name, last_name').or('user_id.not.is.null,linked_user_ids.neq.{}'),
      1000,
    ),
    // null = could not be read (no service role, or the read failed): not a reason to lose the page, but never "nothing was replaced".
    !showActive
      ? Promise.resolve([])
      : hasAdminClient()
        ? fetchAllRows<ReplacedLogin>(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            () => (createAdminClient() as any).from('employee_replaced_logins').select('employee_id, account_id').is('closed_at', null),
            1000,
          ).catch((e) => {
            console.error('[admin-users] replaced logins read failed', { error: e })
            return null
          })
        : Promise.resolve(null),
  ])

  // The match's name fields, type and tenure (no tenure for someone who has left): the reason chip and the side panel.
  const matchExtras = (m: MatchEmployeeRow) => ({
    first_name: m.first_name, middle_name: m.middle_name, last_name: m.last_name, suffix: m.suffix, employee_type: m.employee_type,
    ...(isPermanentOutStatus(m.status) ? {} : { tenure: tenureText(m.start_date, today) }),
  })

  // Pending-profile rows have no typed name, only the Google one: look for the one employee it names (and for the typed name of each Unlinked office-staff row). Started here, beside the pii read below, so it
  // does not wait behind it. The Pending bucket's own test, from the profile row alone: pending, not an admin, never submitted, no employee holds the login.
  const loginIds = new Set<string>()
  for (const e of empData) {
    if (e.user_id) loginIds.add(e.user_id)
    for (const x of e.linked_user_ids ?? []) if (x) loginIds.add(x)
  }
  const nameWork = (async () => {
    const pendingNames = allProfiles
      .filter((p) => !isSystemActor(p.id) && p.status === 'pending' && !isAdminAccount(p.roles) && !p.profile_form_submitted_at && !loginIds.has(p.id) && p.full_name?.trim())
      .map((p) => ({ id: p.id, name: p.full_name }))
    // Unlinked office-staff sign-ups (no guard code) get a lookup on the name they typed, over a wider pool (guards who already have a login or
    // have left too), run beside the Pending one: a hint only.
    const officeNames = unlinkedOfficeNameInputs(allProfiles, loginIds)
    const [pendingLookup, officeLookup] = await Promise.all([
      lookupPendingNameMatches(supabase, pendingNames),
      lookupOfficeNameMatches(supabase, officeNames),
    ])
    const matches = pendingLookup.matches
    // Each section gets its own lookup's flag: a failed read in one must not turn the other's "no match" into "unavailable".
    const pendingUnavailable = pendingLookup.unavailable
    const officeUnavailable = officeLookup.unavailable
    const byProfile: Record<string, LinkMatch> = {}
    const toLinkMatch = (m: MatchEmployeeRow, contact: string | null, loginCount = 0, namesakeCount?: number): LinkMatch => {
      const det = Array.isArray(m.detachments) ? m.detachments[0] : m.detachments
      return { ...matchExtras(m), id: m.id, full_name: m.full_name ?? '(unnamed)', status: m.status, detachment_name: det?.name ?? null, guard_code: m.guard_code, contact_number: contact, linked_login_count: loginCount, ...(namesakeCount ? { namesake_count: namesakeCount } : {}) }
    }
    // Office-staff hints show id, name, guard code, status and login count only: no contact read, so a failed one cannot hide them.
    for (const [profileId, m] of officeLookup.matches) byProfile[profileId] = toLinkMatch(m, null, m.linked_login_count, m.namesake_count)
    const pendingMatches = [...matches]
    if (pendingMatches.length === 0) return { byProfile, pendingUnavailable, officeUnavailable, contactReadFailed: false }
    try {
      // contact_number is closed to `authenticated` (same admin-gated read as the linked employees below); the Pending panel compares it.
      const pii = await loadEmployeePii(pendingMatches.map(([, m]) => m.id), ['contact_number'], "requireAdmin() in dashboard/admin/layout.tsx")
      for (const [profileId, m] of pendingMatches) byProfile[profileId] = toLinkMatch(m, pii.get(m.id)?.contact_number ?? null)
      return { byProfile, pendingUnavailable, officeUnavailable, contactReadFailed: false }
    } catch (e) {
      console.error('[admin-users] name match contact read failed', { error: e })
      // Only the Pending rows lose their contact-compared match: the Unlinked office-staff hints keep the lookup's own flag.
      return { byProfile, pendingUnavailable, officeUnavailable, contactReadFailed: true }
    }
  })()

  // contact_number is closed to `authenticated` by the employees column
  // grant — this page is already admin-gated (requireAdmin() in the RBAC
  // NavGroup layout). This bucket is small (~500 user-linked employees, not
  // the full ~10K-row table), so it's enriched in full rather than after a
  // further filter. Only the Active tab shows these numbers.
  // Without that tab, only the waiting accounts show "Last active": ask the view for those by id (it groups by account, so the filter
  // reaches each source table).
  const waitingIds = showActive || !hasAdminClient()
    ? []
    : allProfiles.filter((p) => !isSystemActor(p.id) && !isAdminAccount(p.roles) && !loginIds.has(p.id)).map((p) => p.id)
  const [piiByEmployee, waitingActivity] = await Promise.all([
    loadEmployeePii(
      showActive ? empData.map((e) => e.id) : [],
      ['contact_number'],
      "requireAdmin() in dashboard/admin/layout.tsx",
    ),
    selectInChunksStrict<Activity>(waitingIds, (chunk) => (createAdminClient() as any).from('v_user_last_activity').select('uid, last_activity').in('uid', chunk)),
  ])

  // Hide the seeded "System" automation actor from every bucket +
  // the global search index — it's not a manageable account (can't log in,
  // can't be deleted; the account-mutation gate refuses it server-side too).
  const profiles = allProfiles.filter((p) => !isSystemActor(p.id))

  const profileIds = new Set(profiles.map((p) => p.id))

  const activityMap = new Map<string, string>()
  for (const a of [...everyActivity, ...waitingActivity]) {
    if (a.uid && a.last_activity) activityMap.set(a.uid, a.last_activity)
  }

  // Flatten the detachment embed once; every consumer below (linked rows + multi-login rows) reads detachment_name.
  const employees = empData.map(({ detachments, ...e }) => {
    const det = Array.isArray(detachments) ? detachments[0] : detachments
    return { ...e, detachment_name: det?.name ?? null }
  })

  type LinkedRecord = LinkedEmployee & { first_name: string | null; last_name: string | null; contact_number: string | null }
  const linkedByUser = new Map<string, LinkedRecord>()
  for (const e of employees) {
    const withPii: LinkedRecord = { id: e.id, guard_code: e.guard_code, full_name: e.full_name, employee_type: e.employee_type, status: e.status, detachment_name: e.detachment_name, first_name: e.first_name, last_name: e.last_name, contact_number: piiByEmployee.get(e.id)?.contact_number ?? null }
    if (e.user_id && profileIds.has(e.user_id)) linkedByUser.set(e.user_id, withPii)
    for (const extra of (e.linked_user_ids ?? [])) {
      if (extra && profileIds.has(extra)) linkedByUser.set(extra, withPii)
    }
  }

  // Every employee a login is linked to (primary or alias), for the edit-history links in the Manage sheet.
  const linkedAllByUser = new Map<string, Array<{ id: string; name: string | null }>>()
  for (const e of employees) {
    for (const uid of new Set([e.user_id, ...(e.linked_user_ids ?? [])])) {
      if (!uid || !profileIds.has(uid)) continue
      linkedAllByUser.set(uid, [...(linkedAllByUser.get(uid) ?? []), { id: e.id, name: e.full_name?.trim() || null }])
    }
  }

  const rows: Row[] = profiles.map((p) => {
    const linked = linkedByUser.get(p.id) ?? null
    const { last_seen_at, ...profile } = p
    const all = linkedAllByUser.get(p.id)
    return {
      profile,
      linked: linked && { id: linked.id, guard_code: linked.guard_code, full_name: linked.full_name, employee_type: linked.employee_type, status: linked.status, detachment_name: linked.detachment_name },
      ...(all ? { linkedEmployees: all } : {}),
      // Linked rows: pull from employees (canonical). Unlinked rows: fall
      // back to whatever the user submitted on the /profile-setup form.
      displayLast:      ((linked?.last_name      ?? p.last_name      ?? '') as string).trim(),
      displayFirst:     ((linked?.first_name     ?? p.first_name     ?? '') as string).trim(),
      displayGuardCode:  linked?.guard_code      ?? p.guard_code_input ?? null,
      displayContact:    linked?.contact_number  ?? p.contact_number   ?? null,
      // Activity signals (plain ISO strings — safe across the Server→Client boundary).
      lastActivity: activityMap.get(p.id) ?? null,
      lastSeen: last_seen_at ?? null,
    }
  })

  // Buckets are mutually exclusive: admin > linked > pending profile > unlinked.
  // "Pending profile" = signed in via Google but never completed /profile-setup
  // (no guard code, name, contact submitted yet). These can't be linked to an
  // employee until they finish the form, so they get their own section instead
  // of cluttering Unlinked accounts. Office staff aren't a separate bucket —
  // they're admins (granted via the Manage panel's Admin-access section).
  // "Admin" is the admin tier (splitAdminAccounts → isAdminRole), so a super admin or
  // department manager lands here with or without the injected 'admin' bit.
  const { adminRows, nonAdmin } = splitAdminAccounts(rows)
  const linkedRows = nonAdmin.filter((r) => r.linked)
  const pendingRows = nonAdmin.filter((r) => !r.linked && !r.profile.profile_form_submitted_at)
  const unlinkedRows = nonAdmin.filter((r) => !r.linked && r.profile.profile_form_submitted_at)

  // The notice's login is still waiting (Unlinked) or was reset to Pending profile: that section shows it. Neither: say so.
  const loginShown = loginParam && [...unlinkedRows, ...pendingRows].some((r) => r.profile.id === loginParam) ? loginParam : null
  const loginGone = loginParam !== null && loginShown === null

  // For unlinked rows, look up whether their claimed guard_code already
  // exists on an employee. Surfaced in the Unlinked table as a one-click
  // "Match" hyperlink so the admin can jump to the candidate employee
  // profile and finish the link without typing.
  const claimedCodes = Array.from(new Set(
    unlinkedRows.map((r) => r.displayGuardCode?.trim()).filter((c): c is string => !!c),
  ))
  const matchByGuardCode = new Map<string, LinkMatch>()
  // A failed lookup must not read as "no employee with this code": the page still renders, the rows say "Matches unavailable".
  let matchesUnavailable = false
  let matchData: Awaited<ReturnType<typeof findEmployeesByClaimedCodes>> = []
  if (claimedCodes.length > 0) {
    try {
      matchData = await findEmployeesByClaimedCodes(supabase, claimedCodes)
    } catch (e) {
      matchesUnavailable = true
      console.error('[admin-users] claimed-code match lookup failed', { error: e })
    }
  }
  if (matchData.length > 0) {
    // contact_number is closed to `authenticated` (same admin-gated read as the linked employees above); the "Possible match" panel compares it.
    const matchPii = await loadEmployeePii(
      matchData.map((m) => m.id),
      ['contact_number'],
      "requireAdmin() in dashboard/admin/layout.tsx",
    )
    for (const m of matchData) {
      const det = Array.isArray(m.detachments) ? m.detachments[0] : m.detachments
      const logins = new Set([m.user_id, ...(m.linked_user_ids ?? [])].filter((x): x is string => !!x))
      if (m.guard_code) {
        const key = m.guard_code.trim().toLowerCase()
        const earlier = matchByGuardCode.get(key)
        matchByGuardCode.set(key, {
          ...(earlier && (earlier.code_shared || earlier.id !== m.id) ? { code_shared: true } : {}),
          ...matchExtras(m),
          id: m.id,
          full_name: m.full_name ?? '(unnamed)',
          status: m.status,
          detachment_name: det?.name ?? null,
          guard_code: m.guard_code,
          contact_number: matchPii.get(m.id)?.contact_number ?? null,
          linked_login_count: logins.size,
        })
      }
    }
  }
  const { byProfile: matchByName, pendingUnavailable, officeUnavailable, contactReadFailed } = await nameWork
  const matchByGuardCodeObj: Record<string, LinkMatch> = {}
  for (const [k, v] of matchByGuardCode) matchByGuardCodeObj[k] = v

  // Multiple-logins triage: employees whose linked accounts resolve to >=2 real
  // profiles. Reuses data already loaded (empData + profiles + activityMap).
  const profileById = new Map<string, PageProfile>()
  for (const p of profiles) profileById.set(p.id, p)
  // A replaced login is off on purpose, for THAT employee: neither "Login still off" nor an unused login to remove.
  // With the markers unreadable every login that is off is treated that way.
  const isReplaced = replacedLoginCheck(replacedData)
  const multiLoginRows = groupMultiLoginEmployees(
    (showActive ? employees : []) as EmployeeLinks[],
    (uid) => {
      const p = profileById.get(uid)
      if (!p) return null
      return {
        email: p.email ?? null,
        fullName: p.full_name ?? null,
        lastActivity: activityMap.get(uid) ?? null,
        lastSeen: p.last_seen_at ?? null,
        accountStatus: p.status ?? null,
      }
    },
  ).map((r) => ({ ...r, accounts: r.accounts.map((a) => (isReplaced(r.employeeId, a.id, a.accountStatus) ? { ...a, replaced: true } : a)) }))

  // Back (not a departed status) while a linked login is still off: rehire did not turn it on, so an admin has to.
  const returnedLogins: ReturnedLogin[] = (showActive ? employees : []).flatMap((e) => {
    if (!e.status || (EMPLOYEE_INACTIVE_STATUSES as readonly string[]).includes(e.status)) return []
    const emails = [...new Set([e.user_id, ...(e.linked_user_ids ?? [])])].flatMap((uid) => {
      const p = uid ? profileById.get(uid) : undefined
      return p?.status === 'inactive' && !isReplaced(e.id, p.id, p.status) ? [p.email ?? '(no email)'] : []
    })
    if (emails.length === 0) return []
    return [{ employeeId: e.id, name: e.full_name, guardCode: e.guard_code, status: e.status, detachmentName: e.detachment_name, emails }]
  })

  // Flat index for the global "find a user" box — every account across all
  // four buckets, tagged with its bucket + section anchor.
  const toRecord = (
    r: Row,
    bucket: UserSearchRecord['bucket'],
  ): UserSearchRecord => ({
    profileId: r.profile.id,
    email: r.profile.email ?? '',
    guardCode: r.displayGuardCode,
    name: [r.displayFirst, r.displayLast].filter(Boolean).join(' ').trim() || (r.linked || r.profile.profile_form_submitted_at ? '' : (r.profile.full_name?.trim() ?? '')),
    bucket,
  })
  const searchIndex: UserSearchRecord[] = [
    ...adminRows.map((r) => toRecord(r, 'Admin')),
    ...linkedRows.map((r) => toRecord(r, 'Linked')),
    ...unlinkedRows.map((r) => toRecord(r, 'Unlinked')),
    ...pendingRows.map((r) => toRecord(r, 'Pending')),
  ]

  return (
    <div className={cn(WIDE_PAGE, 'py-3 sm:py-6')}>
      <div className="flex items-center justify-between mb-2 md:mb-6 gap-3">
        <h1 className="text-xl font-bold text-gray-900">Manage Users</h1>
        {ctx.isSuperAdmin && (
          <span className="inline-flex items-center text-[10px] font-bold uppercase tracking-wider px-2 py-1 rounded-full bg-purple-100 text-purple-800 border border-purple-200">
            Super Admin
          </span>
        )}
      </div>

      <GlobalUserSearch records={searchIndex} />

      <div className="bg-blue-50 border border-blue-200 rounded-lg px-3 py-1.5 text-xs text-blue-800 mb-2 md:mb-4 md:py-2">
        <span className="md:hidden">Automatic actions show as System (not listed).</span>
        <span className="hidden md:inline">
        Actions the app files automatically (overnight AWOL sweeps, auto-closed
        augmentation reports) are recorded under the built-in{' '}
        <span className="font-semibold">System</span> actor. It
        isn&apos;t a login account, can&apos;t be edited or deleted, and is
        deliberately absent from the lists below.
        </span>
      </div>

      {/* Two tabs separate accounts that can't use the app yet (Pending access
          — the default, where triage work lives) from those that can (Active
          accounts). The sticky tab toolbar hosts the per-tab section chips;
          the Active panel is read on demand, so the global search deep-links
          across tabs. See UsersTabs. */}
      <LinkedRowsProvider snapshot={now}>
      <UsersTabs
        focusRowId={loginShown}
        anchorTab={{
          'unlinked-accounts': 'pending',
          'pending-profile': 'pending',
          'admin-accounts': 'active',
          'linked-accounts': 'active',
          'multiple-logins': 'active',
          'returned-logins': 'active',
        }}
        pendingLabel="Pending access"
        pendingCount={unlinkedRows.length + pendingRows.length}
        pendingCaption="Signed up but not yet linked to an employee — these accounts can't use Eaglewatch yet."
        pendingSections={[
          { id: 'unlinked-accounts', label: 'Unlinked', count: unlinkedRows.length, rowIds: unlinkedRows.map((r) => r.profile.id) },
          { id: 'pending-profile', label: 'Pending', count: pendingRows.length, rowIds: pendingRows.map((r) => r.profile.id) },
        ]}
        pendingPanel={
          <>
            <UsersSection
              anchorId="unlinked-accounts"
              title="Unlinked accounts"
              rows={unlinkedRows}
              empty="No unlinked accounts."
              nextStep={unlinkedRows.some((r) => r.profile.office_staff_claim) ? UNLINKED_OFFICE_NEXT_STEP + (ctx.isSuperAdmin ? ' Grant admin access in Manage if they are head-office staff.' : ' Ask a super admin to grant admin access if they are head-office staff.') : undefined}
              isSuperAdmin={ctx.isSuperAdmin}
              canOpenEmployees={canOpenEmployees}
              claimedGroup
              matchByGuardCode={matchByGuardCodeObj}
              matchesUnavailable={matchesUnavailable}
              matchByName={matchByName}
              nameMatchesUnavailable={officeUnavailable}
              now={now}
              bulkAction="delete"
              canPromote
              hideLinked
              focusProfileId={loginShown}
              notice={loginGone ? 'That login is no longer waiting to be linked.' : null}
            />
            <div className="h-8" />
            <UsersSection anchorId="pending-profile" hideLinked title="Pending profile" rows={pendingRows} empty="No pending signups." matchByName={matchByName} nameMatchesUnavailable={pendingUnavailable || contactReadFailed} nextStep={PENDING_PROFILE_NEXT_STEP + (ctx.isSuperAdmin ? PENDING_PROFILE_NEXT_STEP_SUPER : '')} isSuperAdmin={ctx.isSuperAdmin} canOpenEmployees={canOpenEmployees} stalePendingAfterDays={14} now={now} bulkAction="delete" canPromote focusProfileId={loginShown} />
          </>
        }
        activeLabel="Active accounts"
        activeCount={adminRows.length + linkedRows.length}
        activeCaption="Admins, linked guards, and multi-login accounts. A login that is off (for example, after the employee left) can't sign in."
        activeLoaded={showActive}
        activeSections={!showActive ? [] : [
          ...(returnedLogins.length > 0 ? [{ id: 'returned-logins', label: 'Login still off', count: returnedLogins.length }] : []),
          { id: 'admin-accounts', label: 'Admin', count: adminRows.length },
          { id: 'linked-accounts', label: 'Linked', count: linkedRows.length },
          { id: 'multiple-logins', label: 'Multiple logins', count: multiLoginRows.length },
        ]}
        activePanel={!showActive ? null : (
          <>
            <ReturnedLoginsSection anchorId="returned-logins" rows={returnedLogins} canOpenEmployees={canOpenEmployees} unavailable={replacedData === null} />
            {(returnedLogins.length > 0 || replacedData === null) && <div className="h-8" />}
            <UsersSection anchorId="admin-accounts" title="Admin accounts" rows={adminRows} empty="No admin accounts yet." isSuperAdmin={ctx.isSuperAdmin} canOpenEmployees={canOpenEmployees} now={now} bulkAction="assign-role" />
            <div className="h-8" />
            <UsersSection anchorId="linked-accounts" title="Linked accounts" rows={linkedRows} empty="No linked accounts yet." isSuperAdmin={ctx.isSuperAdmin} canOpenEmployees={canOpenEmployees} now={now} bulkAction="assign-role" canPromote />
            <div className="h-8" />
            <MultipleLoginsSection anchorId="multiple-logins" rows={multiLoginRows} now={now} />
          </>
        )}
      />
      </LinkedRowsProvider>
    </div>
  )
}
