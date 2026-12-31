// Server-only auth helpers. For client-safe role helpers, import from @/lib/roles.
import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import { throwSignedOut } from '@/lib/auth/signed-out'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { UserRole } from '@/types/auth'
import { hasSuperAdminRole, isPrivilegedProfile, isAdminRole, activeRolesOf } from '@/lib/roles'
import { isSystemActor } from '@/lib/system-actor'
import { aliasMatchOr } from '@/lib/auth-link'
import { pickPrimaryOrLoneAlias } from '@/lib/employees/employee-for-user'
import { getHeadClientIds, loadHeadStores, loadHeadDetachmentIds } from '@/lib/sa-scope/head'
import { checkRead } from '@/lib/export/scope-read'
import { verificationJwks } from '@/lib/staging/verification-jwks'
import { providersFromAppMetadata } from '@/lib/sign-in-method'

/** `providers` = the auth identities linked to the account (from the JWT's
 *  app_metadata); optional so hand-built users in tests need not set it. */
export type AuthUser = { id: string; email: string | null; providers?: string[] }

/**
 * Current authenticated user via LOCAL JWT verification — the ES256 signature
 * is checked in-process against the static JWKS, with no Supabase Auth
 * round-trip (the Aug 5 auth-service degradation hung every page because
 * getUser() hit /auth/v1/user on each request). Middleware already refreshed
 * the token for this request, so this never needs the network.
 *
 * Authorization stays exactly as fresh as before: roles/status are read live
 * from `profiles` by every gate below. What local verification trades away is
 * only auth-server-side session revocation inside the token's ≤1h lifetime —
 * acceptable for reads and role-gated writes. Genuinely sensitive mutations
 * (account edits, impersonation) keep a full `supabase.auth.getUser()` check.
 *
 * Cached per request (React cache), so layouts + pages + nested readers share
 * one verification.
 */
export const getAuthUser = cache(async (): Promise<AuthUser | null> => {
  const supabase = await createClient()
  const { data } = await supabase.auth.getClaims(undefined, { jwks: verificationJwks() })
  const claims = data?.claims
  if (!claims?.sub) return null
  return { id: claims.sub, email: claims.email ?? null, providers: providersFromAppMetadata(claims.app_metadata) }
})

/**
 * The caller's own `profiles` row — the ONE read every gate shares.
 *
 * Before this existed, a single admin page render read `profiles` four times:
 * `getCurrentUserRoles()` (dashboard layout), `requireAdmin()` (admin layout,
 * the only uncached gate), `getAdminAccess()`, and `Sidebar` — each on its own
 * serial round trip, on top of middleware's. They all wanted overlapping
 * subsets of the same row, so the column list here is the UNION of what those
 * callers need; add to it rather than opening a second read.
 *
 * `maybeSingle()`, not `single()`: a signed-in user with no profiles row is a
 * real state (a fresh Google sign-in before the row is provisioned) and every
 * caller already degrades on null via `?? []`. Callers that must distinguish
 * "no session" from "no profile row" should check `getAuthUser()` themselves —
 * this returns null for both.
 */
export type MyProfile = {
  id: string
  full_name: string | null
  email: string | null
  roles: string[]
  admin_classifications: string[]
  manager_classifications: string[]
  /** profiles.status (NOT NULL; 'active' | 'pending' | …). getAdminAccess grants nothing unless it is 'active'. */
  status: string
}

/** The profile read with its outcome. `readFailed` is true when the query itself errored (a transient failure),
 *  as opposed to a signed-out session or a missing row — both of which leave `readFailed` false. getMyProfile
 *  returns null for all three; the section gates (lib/admin-rbac) need to tell a failed read (retryable) from a
 *  non-active account (refused), so they read this. Cached per request, shared with getMyProfile. */
export type MyProfileRead = { profile: MyProfile | null; readFailed: boolean }

export const getMyProfileRead = cache(async (): Promise<MyProfileRead> => {
  const user = await getAuthUser()
  if (!user) return { profile: null, readFailed: false }
  const supabase = await createClient()
  const { data, error, status } = await supabase
    .from('profiles')
    .select('id, full_name, roles, admin_classifications, manager_classifications, status')
    .eq('id', user.id)
    .maybeSingle<{
      id: string
      full_name: string | null
      roles: string[] | null
      admin_classifications: string[] | null
      manager_classifications: string[] | null
      status: string
    }>()
  // A request that got no answer comes back as { data: null, error: null, status: 0 }: a failed read, not "no profile".
  if (error || status === 0) return { profile: null, readFailed: true }
  if (!data) return { profile: null, readFailed: false }
  return {
    profile: {
      id: data.id,
      full_name: data.full_name,
      // The caller's own address is the session's; it is not read from the row.
      email: user.email ?? null,
      roles: data.roles ?? [],
      admin_classifications: data.admin_classifications ?? [],
      manager_classifications: data.manager_classifications ?? [],
      status: data.status,
    },
    readFailed: false,
  }
})

export const getMyProfile = cache(async (): Promise<MyProfile | null> => (await getMyProfileRead()).profile)

/**
 * The roles a profile may ACT on: its stored roles when `status === 'active'`, else none. A deactivated, pending
 * or rejected profile keeps its stored roles, and middleware skips its status check while the 60s profile cookie
 * is warm — so every role gate reads roles through here, never `profile.roles` directly. Mirrors the DB's
 * is_active_user() and getAdminAccess()'s status check. Enforced by lib/__tests__/profile-roles-ratchet.test.ts.
 */
export function activeRoles(profile: Pick<MyProfile, 'roles' | 'status'> | null | undefined): string[] {
  return activeRolesOf(profile)
}

/** The current session's actable roles (see activeRoles). Cached per request like getMyProfile, which it reads. */
export const getMyActiveRoles = cache(async (): Promise<string[]> => activeRoles(await getMyProfile()))

/**
 * Returns the current authenticated user, redirecting to /login if not signed in.
 * Use this when an action needs the user but doesn't require role gating
 * (role-gated callers use requireAdmin, requireSaOrAdmin, etc.).
 */
export async function requireUser(opts?: { signedOut?: 'redirect' | 'throw' }): Promise<AuthUser> {
  const user = await getAuthUser()
  // An offline-capable form's submit action asks for a THROW: a redirect makes Next navigate the tab away and unmount
  // the form (#2034). Everything else keeps the redirect.
  if (!user && opts?.signedOut === 'throw') throwSignedOut()
  if (!user) redirect('/login')
  return user
}

// Find the employees row associated with an auth user, regardless of
// whether the link is via the primary user_id column or via the
// linked_user_ids array (multiple Google accounts on one employee).
//
// Crucially, this does NOT filter by employee_type. SA / supervisor /
// guard reports look up the caller's employees.id by user, but a
// person promoted to SA via profile.roles may still have
// employee_type='guard' or 'supervisor' on their employees row — the
// strict employee_type filter that used to live in each action was
// blocking those legitimately promoted users from filing reports.
//
// Callers must enforce the role check separately (typically via the
// page-level requireSaOrAdmin / route gating).
//
// A failed READ also returns null here (the error is not inspected), so a WRITE,
// submit or offline-replayable path must NOT use this: it would turn a transient
// database error into "no employee linked" (a permanent refusal). Writers use
// findEmployeeIdForUserRead (result-returning) or findEmployeeIdForUserOrThrow.
export async function findEmployeeIdForUser(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
): Promise<string | null> {
  // Single round-trip over the old primary-then-linked pair (~40ms each on
  // field submit paths). Primary (user_id) match still wins; an ambiguous
  // alias match (same uuid in two employees' linked_user_ids) resolves to
  // null, matching the old .maybeSingle() behaviour.
  const { data } = await supabase
    .from('employees')
    .select('id, user_id')
    .or(aliasMatchOr(userId))
  return pickEmployeeId((data ?? []) as { id: string; user_id: string | null }[], userId)
}

function pickEmployeeId(rows: { id: string; user_id: string | null }[], userId: string): string | null {
  return pickPrimaryOrLoneAlias(rows, userId)?.id ?? null
}

/**
 * Same lookup, but a failed READ is an error, not "no employee". A scope
 * decision ("this SA's detachments") must never read a transient database
 * error as "this person has none" — the caller turns that into an empty
 * result and the failure becomes invisible. Throws on a Supabase error or a
 * dead connection (status 0); null still means a genuine no/ambiguous match.
 */
export async function findEmployeeIdForUserOrThrow(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
): Promise<string | null> {
  const res = await supabase
    .from('employees')
    .select('id, user_id')
    .or(aliasMatchOr(userId))
  checkRead(res, 'employee lookup')
  return pickEmployeeId((res.data ?? []) as { id: string; user_id: string | null }[], userId)
}

/** The employee lookup with its outcome, like MyProfileRead. `readFailed` is true when the query errored or the connection
 *  was dead (status 0); `employeeId` null with `readFailed` false is a genuine no / ambiguous match. A submit path maps
 *  `readFailed` to its retryable "could not verify" deny instead of "no employee linked" (#2096). */
export type EmployeeLinkRead = { employeeId: string | null; readFailed: boolean }
export async function findEmployeeIdForUserRead(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
): Promise<EmployeeLinkRead> {
  // Ordered by id so two legacy primary rows for one login resolve to the LOWEST id, the same employee the SQL guard-phone reader
  // picks (guard_phone_readable_detachment_ids, as beyond12__caller_employee_id): one login must not get two different scopes.
  const res = await supabase
    .from('employees')
    .select('id, user_id')
    .or(aliasMatchOr(userId))
    .order('id', { ascending: true })
  if (res.error || res.status === 0) return { employeeId: null, readFailed: true }
  return { employeeId: pickEmployeeId((res.data ?? []) as { id: string; user_id: string | null }[], userId), readFailed: false }
}

/**
 * The CALLER'S OWN `employees.id`, resolved once per request.
 *
 * `findEmployeeIdForUser` is uncached by necessity — it takes a client and a
 * user id, so it also serves service-role lookups of OTHER people. But the
 * overwhelmingly common case is "which employee am I", and that answer cannot
 * change inside one request. My Training was paying for the same `employees`
 * round trip three times in one render (the portal loader's resolveViewer,
 * ensureEnrollments, and ensureAdminTrainingProfile), each one serial.
 *
 * Use this from any self-scoped read. Keep `findEmployeeIdForUser` for the
 * service-role / other-user cases.
 */
export const getMyEmployeeId = cache(async (): Promise<string | null> => {
  const user = await getAuthUser()
  if (!user) return null
  const supabase = await createClient()
  return findEmployeeIdForUser(supabase, user.id)
})

/**
 * Cached per request, like every other gate here. It was the ONLY uncached one,
 * so a page that called it after its layout already had (the norm — see
 * employees/list and detachments/[id]) paid a second serial `profiles` read for
 * an answer that cannot change inside one request.
 */
export const requireAdmin = cache(async (): Promise<void> => {
  const user = await getAuthUser()
  if (!user) redirect('/login')
  if (!isAdminRole(await getMyActiveRoles())) {
    throw new Error('Forbidden: admin role required')
  }
})

export type AdminContext = {
  userId: string
  email: string
  isSuperAdmin: boolean
}

// Return current admin's identity + super-admin flag.  Use this in any page
// that needs to gate UI on "is the current user the Super Admin?". Throws
// if the caller isn't an admin.
export async function getAdminContext(): Promise<AdminContext> {
  const user = await getAuthUser()
  if (!user) redirect('/login')
  const profile = await getMyProfile()
  const roles = activeRoles(profile)
  if (!isAdminRole(roles)) {
    throw new Error('Forbidden: admin role required')
  }
  return {
    userId: user.id,
    email: profile!.email ?? user.email ?? '',
    isSuperAdmin: hasSuperAdminRole(roles),
  }
}

// What the permission gate authorized: the acting admin and the target as the
// gate READ them. The database functions that link or delete an account take the
// target's roles/status from here (not from a later read) as their "expected"
// snapshot, so a change after the gate is refused instead of acted on.
export type UserEditAuth = {
  actorId: string
  actorIsSuperAdmin: boolean
  targetFound: boolean
  targetRoles: string[] | null    // as read by the gate; null when no profile row
  targetStatus: string | null
}

// Permission rule for editing a specific target user account:
//   - Super Admin can edit anyone (including fellow admins + self).
//   - Regular Admin can edit anyone EXCEPT admins and the super admin.
// Throws if the caller can't edit the target, EXCEPT a missing target profile,
// which is returned (targetFound = false) so a caller can treat "already gone"
// as its own outcome. Call this from any server action that mutates a profile /
// employee link.
export async function authorizeUserEdit(targetUserId: string): Promise<UserEditAuth> {
  const supabase = await createClient()
  // Deliberately a full getUser() network check, not getAuthUser(): account
  // mutations are sensitive enough to require a live auth-server session
  // (catches a revoked session inside the token's remaining lifetime).
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: caller } = await supabase
    .from('profiles')
    .select('roles, status')
    .eq('id', user.id)
    .single<{ roles: string[]; status: string }>()
  const callerRoles = activeRoles(caller)
  if (!isAdminRole(callerRoles)) {
    throw new Error('Forbidden: admin role required')
  }

  // Before the super-admin bypass: nobody — not even the Super Admin — may
  // mutate the system actor. Cron-filed movements/audit rows FK auth.users at
  // its fixed id, so deleting it would orphan the automation audit trail.
  if (isSystemActor(targetUserId)) {
    throw new Error('"System" is the built-in automation account. It cannot be edited or deleted.')
  }

  const actorIsSuperAdmin = hasSuperAdminRole(callerRoles)

  const { data: target, error: targetErr } = await supabase
    .from('profiles')
    // profile-roles-ok: the TARGET user's row for the privileged-account check; the caller's roles come from activeRoles (kept on purpose, #2230)
    .select('roles, status')
    .eq('id', targetUserId)
    .maybeSingle<{ roles: UserRole[]; status: string }>()
  // A failed read is not "the account is gone": only a successful empty read returns targetFound = false.
  if (targetErr) throw new Error('Could not verify the account. Try again.')

  if (!actorIsSuperAdmin && target && isPrivilegedProfile({ roles: target.roles })) {
    throw new Error('Forbidden: only the Super Admin can edit admin accounts')
  }

  return {
    actorId: user.id,
    actorIsSuperAdmin,
    targetFound: !!target,
    targetRoles: target ? [...(target.roles ?? [])] : null,
    targetStatus: target ? target.status : null,
  }
}

export async function requireUserEditPermission(targetUserId: string): Promise<void> {
  const auth = await authorizeUserEdit(targetUserId)
  // A Super Admin never needed the target row; a regular admin always did.
  if (!auth.targetFound && !auth.actorIsSuperAdmin) throw new Error('Target user not found')
}

export type SupervisorPortalAccess = {
  userId: string
  roles: string[]
  isAdmin: boolean
  isSupervisor: boolean
  employeeId: string | null
  detachmentIds: string[]  // admin: all detachments; supervisor: their assigned ones
  detachments: { id: string; name: string; status: string; clientId: string | null; clientName: string | null }[]
  supervisors: { id: string; fullName: string; employeeType: string; detachmentIds: string[] }[]  // admin only: everyone in detachment_supervisors (supervisor + SA)
  clients: { id: string; name: string }[]
  /** True when the employees / detachment_supervisors / detachments read that builds the scope FAILED (#2196): `detachmentIds` is
   *  then [] because nothing was read, not because the caller supervises nothing. A write path (an offline replay) answers
   *  retryable on it instead of "not assigned"; a page may treat it as an empty scope. */
  readFailed?: boolean
}

/**
 * Load supervisor-portal access, or null when the caller holds neither role.
 *
 * Returns null rather than throwing so the two gates below can each react the
 * way their surface needs — pages bounce, actions throw. Still redirects to
 * /login when there is no session at all: that is an unauthenticated request,
 * not a denied one.
 */
const loadSupervisorPortalAccess = cache(
  async (): Promise<SupervisorPortalAccess | null> => {
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const supabase = await createClient()
  const roles = await getMyActiveRoles()
  const isAdmin = isAdminRole(roles)
  const isSupervisor = roles.includes('supervisor')

  if (!isAdmin && !isSupervisor) return null

  if (isAdmin) {
    const { data: detData, error: detErr } = await (supabase as any)
      .from('detachments')
      .select('id, name, status, client_id, clients(id, name)')
      .order('name')
    const detachments = ((detData ?? []) as any[]).map((d) => ({
      id: d.id,
      name: d.name,
      status: d.status,
      clientId: d.client_id ?? null,
      clientName: d.clients?.name ?? null,
    }))

    // Supervisor/SA → detachment map (anyone assigned via detachment_supervisors,
    // including guards that were promoted to supervisor/SA for a detachment)
    const { data: supRows } = await (supabase as any)
      .from('detachment_supervisors')
      .select('detachment_id, position, employees!inner(id, full_name, employee_type)')
    const supMap = new Map<string, { id: string; fullName: string; employeeType: string; detachmentIds: string[] }>()
    for (const r of (supRows ?? []) as any[]) {
      const emp = r.employees
      if (!emp) continue
      if (!supMap.has(emp.id)) {
        supMap.set(emp.id, { id: emp.id, fullName: emp.full_name ?? '(unnamed)', employeeType: emp.employee_type, detachmentIds: [] })
      }
      supMap.get(emp.id)!.detachmentIds.push(r.detachment_id)
    }
    const supervisors = [...supMap.values()].sort((a, b) => a.fullName.localeCompare(b.fullName))

    const clientIds = [...new Set(detachments.map((d) => d.clientId).filter((x): x is string => !!x))]
    const { data: clientsData } = clientIds.length
      ? await (supabase as any).from('clients').select('id, name').in('id', clientIds).order('name')
      : { data: [] }
    const clients = (clientsData ?? []) as { id: string; name: string }[]

    return {
      userId: user.id,
      roles,
      isAdmin: true,
      isSupervisor,
      employeeId: null,
      detachmentIds: detachments.map((d) => d.id),
      detachments,
      supervisors,
      clients,
      ...(detErr && { readFailed: true }),
    }
  }

  // supervisor-only: resolve employee_id → detachment_supervisors rows.
  // Don't filter by employee_type — users promoted to supervisor via
  // profiles.roles often keep employee_type='sa' or 'guard' on their
  // employees row, but they still have legitimate detachment_supervisors
  // assignments. The role check above (isSupervisor) already gates entry.
  const link = await findEmployeeIdForUserRead(supabase, user.id)
  const emp = link.employeeId ? { id: link.employeeId } : null

  if (!emp?.id) {
    return {
      userId: user.id, roles, isAdmin: false, isSupervisor: true,
      employeeId: null, detachmentIds: [], detachments: [], supervisors: [], clients: [],
      ...(link.readFailed && { readFailed: true }),
    }
  }

  const { data: assignments, error: assignErr } = await (supabase as any)
    .from('detachment_supervisors')
    .select('detachment_id, detachments!inner(id, name, status, client_id, clients(id, name))')
    .eq('employee_id', emp.id)

  type AssignRow = { detachment_id: string; detachments: { id: string; name: string; status: string; client_id: string | null; clients: { id: string; name: string } | null } | null }
  const detachments: SupervisorPortalAccess['detachments'] = []
  const seen = new Set<string>()
  for (const row of (assignments ?? []) as AssignRow[]) {
    const d = row.detachments
    if (!d || seen.has(d.id)) continue
    seen.add(d.id)
    detachments.push({
      id: d.id, name: d.name, status: d.status,
      clientId: d.client_id ?? null,
      clientName: d.clients?.name ?? null,
    })
  }
  detachments.sort((a, b) => a.name.localeCompare(b.name))

  const clientIds = [...new Set(detachments.map((d) => d.clientId).filter((x): x is string => !!x))]
  const { data: clientsData } = clientIds.length
    ? await (supabase as any).from('clients').select('id, name').in('id', clientIds).order('name')
    : { data: [] }
  const clients = (clientsData ?? []) as { id: string; name: string }[]

  return {
    userId: user.id,
    roles,
    isAdmin: false,
    isSupervisor: true,
    employeeId: emp.id,
    detachmentIds: detachments.map((d) => d.id),
    detachments,
    supervisors: [],
    clients,
    ...(assignErr && { readFailed: true }),
  }
  },
)

/**
 * Gate for server ACTIONS. A signed-out caller is redirected to /login; a denied one gets a thrown
 * Forbidden, which the caller's catch turns into a `{ error }` result (CLAUDE.md #7).
 */
export async function requireSupervisorOrAdmin(): Promise<SupervisorPortalAccess> {
  const access = await loadSupervisorPortalAccess()
  if (!access) throw new Error('Forbidden: supervisor or admin role required')
  return access
}

/**
 * Gate for PAGES and LAYOUTS. Bounces a signed-in user who lacks the role to
 * their own dashboard instead of throwing.
 *
 * Mirrors `requireAdminSection` in lib/admin-rbac/require.ts, which is the
 * house pattern for a view gate. Throwing here rendered a hard 500 crash
 * screen: guards were sharing the portal URL on Facebook, and every guard who
 * tapped it hit "Something went wrong" (Sentry EWIAPP-1G + EWIAPP-4, 75 events)
 * rather than being quietly sent home.
 */
export async function requireSupervisorOrAdminPage(): Promise<SupervisorPortalAccess> {
  const access = await loadSupervisorPortalAccess()
  if (!access) redirect('/dashboard')
  return access
}

export async function assertDetachmentAccess(
  access: SupervisorPortalAccess,
  detachmentId: string | null | undefined,
): Promise<boolean> {
  if (!detachmentId) return false
  return access.detachmentIds.includes(detachmentId)
}

export type SaStore = {
  id: string
  name: string
  clientId: string | null
  clientName: string | null
  detachmentId: string | null
}

export type SaAccess = {
  userId: string
  roles: string[]
  isAdmin: boolean
  isSa: boolean
  employeeId: string | null
  storeIds: string[]
  // Detachments where this SA is assigned (position='Security Assistant'
  // in detachment_supervisors). UIRs filed against a detachment with no
  // mapped store ride on this list — see assertSaUirAccess.
  detachmentIds: string[]
  stores: SaStore[]
  // Head-SA-per-client scope (spec 2026-10-08-head-sa-design). `storeIds` / `stores` /
  // `detachmentIds` above are own ∪ head. `ownStoreIds` / `ownDetachmentIds` are the
  // pre-head, ordinary-assignment sets — use them where head scope must NOT authorise
  // (e.g. sharing a peer's inspection). Admin and the no-employee case: all three [].
  headClientIds: string[]
  ownStoreIds: string[]
  ownDetachmentIds: string[]
}

/**
 * SA / admin access loader (null when the signed-in user is neither). **Cached per request** (React `cache`), the same way
 * `getAuthUser` and `getAdminAccess` are.
 *
 * The admin branch below reads the ENTIRE `stores` table with two nested
 * client embeds on every call, and nothing about the answer can change inside
 * one request — so an action that gates itself and then calls a helper that
 * gates again was paying for that query twice. The slot-linking bulk path was
 * the worst case: `linkSlotsBulk` → `saveSlot` per pair meant 59 full stores
 * reads for one "Link all 58" click.
 *
 * The returned snapshot is shared by every caller in the request — treat it as
 * immutable (all 114 call sites only read / `.map` it today).
 */
const loadSaAccess = cache(async (): Promise<SaAccess | null> => {
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const supabase = await createClient()
  const roles = await getMyActiveRoles()
  const isAdmin = isAdminRole(roles)
  const isSa = roles.includes('sa')

  if (!isAdmin && !isSa) return null

  if (isAdmin) {
    const { data: storeRows } = await (supabase as any)
      .from('stores')
      .select('id, name, detachment_id, clients(id, name), detachments(client_id, clients(id, name))')
      .order('name')
    const stores: SaStore[] = ((storeRows ?? []) as any[]).map((s) => {
      const client = s.clients ?? s.detachments?.clients ?? null
      return {
        id: s.id,
        name: s.name,
        clientId: client?.id ?? null,
        clientName: client?.name ?? null,
        detachmentId: s.detachment_id ?? null,
      }
    })
    return {
      userId: user.id,
      roles,
      isAdmin: true,
      isSa,
      employeeId: null,
      storeIds: stores.map((s) => s.id),
      detachmentIds: [],
      stores,
      headClientIds: [],
      ownStoreIds: [],
      ownDetachmentIds: [],
    }
  }

  const { data: emp, error: empErr } = await supabase
    .from('employees')
    .select('id')
    .or(aliasMatchOr(user.id))
    .eq('employee_type', 'sa')
    .maybeSingle<{ id: string }>()
  // Fail closed (no employee -> empty scope), but say why: one login matching two SA rows errors here.
  if (empErr) console.warn('[head-sa] ambiguous/failed SA employee lookup', { error: empErr })

  if (!emp?.id) {
    return {
      userId: user.id, roles, isAdmin: false, isSa: true,
      employeeId: null, storeIds: [], detachmentIds: [], stores: [],
      headClientIds: [], ownStoreIds: [], ownDetachmentIds: [],
    }
  }

  const { data: asgn } = await (supabase as any)
    .from('sa_store_assignments')
    .select('store_id, stores!inner(id, name, detachment_id, clients(id, name), detachments(client_id, clients(id, name)))')
    .eq('sa_id', emp.id)

  const stores: SaStore[] = []
  const seen = new Set<string>()
  for (const row of (asgn ?? []) as any[]) {
    const s = row.stores
    if (!s || seen.has(s.id)) continue
    seen.add(s.id)
    const client = s.clients ?? s.detachments?.clients ?? null
    stores.push({
      id: s.id,
      name: s.name,
      clientId: client?.id ?? null,
      clientName: client?.name ?? null,
      detachmentId: s.detachment_id ?? null,
    })
  }
  stores.sort((a, b) => a.name.localeCompare(b.name))

  // Pull SA detachment assignments straight from the canonical source so
  // detachment-anchored UIRs (store_id NULL) authorise correctly. Includes
  // detachments that have no rows in sa_store_assignments yet.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: dsRows } = await (supabase as any)
    .from('detachment_supervisors')
    .select('detachment_id')
    .eq('employee_id', emp.id)
    .eq('position', 'Security Assistant')
  const detachmentIdSet = new Set<string>()
  for (const s of stores) if (s.detachmentId) detachmentIdSet.add(s.detachmentId)
  for (const r of ((dsRows ?? []) as { detachment_id: string }[])) {
    if (r.detachment_id) detachmentIdSet.add(r.detachment_id)
  }

  // Captured BEFORE the head union: the ordinary-assignment sets.
  const ownStoreIds = stores.map((s) => s.id)
  const ownDetachmentIds = Array.from(detachmentIdSet)

  // Head SA per client: union the whole headed client's stores + detachments. Every reader
  // here fails SAFE to own scope only (lib/sa-scope/head.ts).
  const headClientIds = await getHeadClientIds()
  if (headClientIds.length) {
    const [headStores, headDets] = await Promise.all([
      loadHeadStores(supabase, headClientIds),
      loadHeadDetachmentIds(supabase, headClientIds),
    ])
    for (const s of headStores) {
      if (seen.has(s.id)) continue
      seen.add(s.id)
      stores.push({ id: s.id, name: s.name, clientId: s.clientId, clientName: s.clientName, detachmentId: s.detachmentId })
    }
    for (const d of headDets) detachmentIdSet.add(d)
    stores.sort((a, b) => a.name.localeCompare(b.name))
  }

  return {
    userId: user.id,
    roles,
    isAdmin: false,
    isSa: true,
    employeeId: emp.id,
    storeIds: stores.map((s) => s.id),
    detachmentIds: Array.from(detachmentIdSet),
    stores,
    headClientIds,
    ownStoreIds,
    ownDetachmentIds,
  }
})

/**
 * Gate for server ACTIONS. A signed-out caller is redirected to /login; a denied one gets a thrown
 * Forbidden, which the caller's catch turns into a `{ error }` result (CLAUDE.md #7). Pages use
 * `requireSaOrAdminPage`.
 */
export async function requireSaOrAdmin(): Promise<SaAccess> {
  const access = await loadSaAccess()
  if (!access) throw new Error('Forbidden: SA or admin role required')
  return access
}

/**
 * Gate for PAGES. Bounces a signed-in user who is neither SA nor admin to their
 * own dashboard instead of throwing, the same as `requireSupervisorOrAdminPage`.
 * Throwing rendered the 500 crash screen when a guard or supervisor opened a
 * shared McDonald's SA-portal link (Sentry EWIAPP-1Q + EWIAPP-4).
 */
export async function requireSaOrAdminPage(): Promise<SaAccess> {
  const access = await loadSaAccess()
  if (!access) redirect('/dashboard')
  return access
}

export type SaSupervisorAccess = {
  userId: string
  roles: string[]
  isAdmin: boolean
  isSa: boolean
  isSupervisor: boolean
  employeeId: string | null
}

/**
 * SA / supervisor / admin gate — the union of `requireSaOrAdmin`'s and
 * `requireSupervisorOrAdmin`'s role checks, without either's heavier
 * stores/detachments payload. Built for the Critical Incident Statistics
 * route, which needs nothing beyond `isAdmin` + `userId` + `employeeId` — RLS
 * on `sa_critical_incidents` (the `ci_viewer_detachment_ids()` arm) does the
 * actual per-detachment row-scoping, see `lib/ci-stats/scope.ts`. Owner
 * decision 2026-09-07: a supervisor becomes a first-class viewer of their own
 * detachments' incidents, not just SAs/admins.
 *
 * Cached per request (React `cache`), like its two siblings. The loader returns null for a
 * denied signed-in user; `requireSaSupervisorOrAdmin` (actions, API) throws on it and
 * `requireSaSupervisorOrAdminPage` (pages) redirects.
 */
const loadSaSupervisorAccess = cache(async (): Promise<SaSupervisorAccess | null> => {
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const supabase = await createClient()
  const roles = await getMyActiveRoles()
  const isAdmin = isAdminRole(roles)
  const isSa = roles.includes('sa')
  const isSupervisor = roles.includes('supervisor')

  if (!isAdmin && !isSa && !isSupervisor) return null

  const employeeId = isAdmin ? null : await findEmployeeIdForUser(supabase, user.id)

  return { userId: user.id, roles, isAdmin, isSa, isSupervisor, employeeId }
})

/**
 * Gate for server ACTIONS and API routes. A signed-out caller is redirected to /login; a denied
 * one gets a thrown Forbidden, which the caller's catch turns into a `{ error }` result
 * (CLAUDE.md #7). Pages use `requireSaSupervisorOrAdminPage`.
 */
export async function requireSaSupervisorOrAdmin(): Promise<SaSupervisorAccess> {
  const access = await loadSaSupervisorAccess()
  if (!access) throw new Error('Forbidden: SA, supervisor, or admin role required')
  return access
}

/**
 * Gate for PAGES. Bounces a signed-in user who is none of SA, supervisor or admin to their own
 * dashboard instead of throwing, the same as `requireSaOrAdminPage`. Throwing rendered the 500
 * crash screen when a guard-only account opened a shared Critical Incident Statistics link (#2880).
 */
export async function requireSaSupervisorOrAdminPage(): Promise<SaSupervisorAccess> {
  const access = await loadSaSupervisorAccess()
  if (!access) redirect('/dashboard')
  return access
}

export function assertSaStoreAccess(access: SaAccess, storeId: string | null | undefined): boolean {
  if (access.isAdmin) return true
  if (!storeId) return false
  return access.storeIds.includes(storeId)
}

// UIR-specific access — admit by EITHER store or detachment match. Many
// guard-side UIRs are filed with store_id NULL (the form lets the guard
// pick a detachment when their store mapping isn't set up). The list page
// already filters on both axes; the detail + write paths must too or
// SAs see their guards' UIRs in the queue but get redirected on click.
export function assertSaUirAccess(
  access: SaAccess,
  storeId: string | null | undefined,
  detachmentId: string | null | undefined,
): boolean {
  if (access.isAdmin) return true
  if (storeId && access.storeIds.includes(storeId)) return true
  if (detachmentId && access.detachmentIds.includes(detachmentId)) return true
  return false
}
