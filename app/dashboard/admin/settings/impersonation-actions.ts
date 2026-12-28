'use server'

import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { DEFAULT_COOKIE_OPTIONS } from '@supabase/ssr'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { signSupabaseJwt } from '@/lib/impersonation/jwt'
import {
  backupCookieChunks,
  backupCookieNames,
  readBackupCookie,
} from '@/lib/impersonation/cookies'
import { hasSuperAdminRole } from '@/lib/roles'
import { activeRoles } from '@/lib/auth'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { isStaging } from '@/lib/staging/flag'

/** Deletes the backup in every shape it can be stored: the single cookie and
 *  every numbered chunk (cookies.ts). */
function deleteBackupCookies(cookieStore: Awaited<ReturnType<typeof cookies>>): void {
  for (const name of backupCookieNames(cookieStore.getAll())) cookieStore.delete(name)
}

/** The user the CURRENT request's session actually belongs to, or null. */
async function currentUserId(): Promise<string | null> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  return user?.id ?? null
}

function projectRef(): string {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  if (!url) throw new Error('NEXT_PUBLIC_SUPABASE_URL is not set')
  return new URL(url).hostname.split('.')[0]
}

function authCookiePrefix(): string {
  return `sb-${projectRef()}-auth-token`
}

export interface StartImpersonationResult {
  ok: boolean
  error?: string
}

// Mints a real Supabase session for `targetUserId` and swaps the current
// auth cookie with it. Backs up the super admin's session in separate
// HttpOnly cookie(s) — chunked, since it exceeds one cookie — so stopImpersonation() can restore it. Logs the start
// event to admin_impersonations.
export async function startImpersonation(targetUserId: string): Promise<StartImpersonationResult> {
  // Staging holds a copy of live accounts: acting as one of those people is off, whoever asks. Before any other work.
  if (isStaging()) return { ok: false, error: 'Impersonation is off on staging' }
  if (!hasAdminClient()) {
    return { ok: false, error: 'Impersonation is not configured. Set SUPABASE_SERVICE_ROLE_KEY and SUPABASE_JWT_SECRET in .env.local.' }
  }
  if (!process.env.SUPABASE_JWT_SECRET) {
    return { ok: false, error: 'SUPABASE_JWT_SECRET is not set in .env.local.' }
  }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not signed in.' }

  // roles + status through activeRoles: a deactivated super admin must not mint a session while the profile cookie is warm.
  const { data: callerProfile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  if (!hasSuperAdminRole(activeRoles(callerProfile))) {
    return { ok: false, error: 'Forbidden — Super Admin only.' }
  }
  if (targetUserId === user.id) {
    return { ok: false, error: "You can't impersonate yourself." }
  }

  // No nested start: a session that is already an impersonation (its verified token carries ew_impersonator, or has no session_id: view-as
  // tokens are forged without one, and ones signed before ew_impersonator existed stay valid for an hour) would sign the NEW token with
  // the first target as the impersonator, dropping the real super admin from the employee edit history, and the backup cookies below
  // would be replaced by the forged session. An unreadable claim set refuses too. Checked before any cookie is touched.
  const { data: claimData, error: claimErr } = await supabase.auth.getClaims()
  const claims = claimData?.claims as { ew_impersonator?: unknown; session_id?: unknown } | undefined
  if (claimErr || !claims || claims.ew_impersonator !== undefined || typeof claims.session_id !== 'string' || !claims.session_id) {
    return { ok: false, error: 'Stop the current view-as session before starting another.' }
  }

  const admin = createAdminClient()
  const { data: targetData, error: lookupErr } = await admin.auth.admin.getUserById(targetUserId)
  if (lookupErr || !targetData?.user) {
    return { ok: false, error: 'Target user not found.' }
  }
  const target = targetData.user
  if (!target.email) {
    return { ok: false, error: 'Target user has no email on file.' }
  }

  const cookieStore = await cookies()
  const prefix = authCookiePrefix()
  const existing = cookieStore.getAll().filter((c) => c.name.startsWith(prefix))

  // Backup the super admin's auth cookies + their user id (we need it on
  // stop to mark the right admin_impersonations row as ended; by then the
  // session will be the target user's).
  const backup = {
    cookies: existing.map((c) => ({ name: c.name, value: c.value })),
    impersonatorId: user.id,
  }
  // The backup is ~4.6 KB — over the browser's 4,096-byte per-cookie limit, which
  // silently drops it — so it is stored in chunks. Clear any earlier backup first
  // so a stale chunk can't be joined onto the new one.
  deleteBackupCookies(cookieStore)
  for (const chunk of backupCookieChunks(JSON.stringify(backup))) {
    cookieStore.set(chunk.name, chunk.value, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge: 60 * 60 * 2,
    })
  }

  // Forge a Supabase access token for the target user and write it into the
  // ssr cookie via setSession. We deliberately pass an empty refresh token
  // so the session can't silently extend past the 1-hour exp.
  const { accessToken, expiresAt } = await signSupabaseJwt({
    userId: target.id,
    email: target.email,
    impersonatorId: user.id,
  })

  // setSession rejects empty refresh tokens with "Auth session missing!" so
  // we pass a placeholder that the client never actually uses — the forged
  // access token has its own 1-hour exp and @supabase/ssr only attempts a
  // refresh when the access token is past expiry, by which point the
  // impersonation should be over (or the placeholder simply fails and the
  // session ends, which is the desired behavior).
  const { error: setErr } = await supabase.auth.setSession({
    access_token: accessToken,
    refresh_token: 'impersonation-no-refresh',
  })
  if (setErr) {
    // Roll back the backup cookies so the user isn't stuck in a half-state.
    deleteBackupCookies(cookieStore)
    return { ok: false, error: `Could not start impersonation: ${setErr.message}` }
  }

  // Defensive: confirm setSession actually rewrote the cookie. Different
  // @supabase/ssr versions name the cookie differently; if none of the new
  // cookies start with the expected prefix, the swap didn't take.
  const after = cookieStore.getAll().filter((c) => c.name.startsWith(prefix))
  if (after.length === 0) {
    deleteBackupCookies(cookieStore)
    return { ok: false, error: 'Cookie swap failed — session was not persisted.' }
  }

  // Audit log via service-role (RLS allows only super admin, but using admin
  // here is safer regardless of which session is active when the row lands).
  await admin.from('admin_impersonations').insert({
    impersonator_id: user.id,
    target_user_id: targetUserId,
  })
  await logAuditEvent({
    action: AUDIT_ACTIONS.admin.impersonation.start,
    actor: { id: user.id, email: user.email ?? null, role: 'super_admin' },
    resourceType: 'profile',
    resourceId: targetUserId,
  })

  redirect('/dashboard')
}

// Restores the super admin's session from the backup cookie(s) and marks the
// open admin_impersonations row as ended. Always redirects — invokable
// directly as a form action.
// authz-ok: self-scoped — the DB writes require the caller to BE the recorded
// impersonation target (see `authentic` below); the cookie restore only ever
// rewrites the caller's own cookies from a payload they supplied.
export async function stopImpersonation(): Promise<void> {
  const cookieStore = await cookies()
  const backupRaw = readBackupCookie(cookieStore.getAll())
  if (!backupRaw) {
    redirect('/dashboard/admin/settings')
  }

  let parsed: { cookies: { name: string; value: string }[]; impersonatorId: string }
  try {
    parsed = JSON.parse(backupRaw!)
  } catch {
    deleteBackupCookies(cookieStore)
    redirect('/login')
  }

  // The backup cookie is unsigned JSON. httpOnly stops browser scripts from
  // touching it, but not a raw HTTP client: anyone holding their own valid
  // session can attach a forged `eaglewatch_imp_backup` naming an arbitrary
  // impersonatorId. Read who the caller actually is BEFORE the cookie swap
  // below destroys the evidence — the DB writes further down are gated on it.
  const callerId = await currentUserId()

  const prefix = authCookiePrefix()
  for (const c of cookieStore.getAll()) {
    if (c.name.startsWith(prefix)) cookieStore.delete(c.name)
  }
  // The session cookies must stay readable by the page, as @supabase/ssr writes them: restored httpOnly, the browser client saw no session
  // and the account menu lost the admin's name and badge (#409). Only the backup cookies are httpOnly.
  for (const c of parsed.cookies) {
    cookieStore.set(c.name, c.value, {
      ...DEFAULT_COOKIE_OPTIONS,
      secure: process.env.NODE_ENV === 'production',
    })
  }
  deleteBackupCookies(cookieStore)

  // Mark the most-recent open row as ended. Service-role bypasses RLS so
  // this works whether or not the cookie swap has fully propagated yet.
  const admin = createAdminClient()
  const { data: openRow } = await admin
    .from('admin_impersonations')
    .select('id, target_user_id')
    .eq('impersonator_id', parsed.impersonatorId)
    .is('ended_at', null)
    .order('started_at', { ascending: false })
    .limit(1)
    .maybeSingle<{ id: string; target_user_id: string }>()

  // Only the account BEING impersonated may end that session. In a real
  // impersonation the live session is the target's (startImpersonation swapped
  // the cookie), so this holds for every legitimate call. Without it, a forged
  // impersonatorId let anyone terminate a super admin's open session and write
  // an admin_impersonations + audit row attributed to that super admin.
  //
  // The cookie restore above is deliberately NOT gated: it only ever rewrites
  // the caller's own cookies from a payload the caller supplied, so it grants
  // nothing — and leaving it ungated means a stale backup cookie can still be
  // cleared rather than stranding someone in a half-swapped state.
  const authentic = openRow != null && callerId != null && callerId === openRow.target_user_id
  if (authentic) {
    await admin
      .from('admin_impersonations')
      .update({ ended_at: new Date().toISOString() })
      .eq('id', openRow.id)
    await logAuditEvent({
      action: AUDIT_ACTIONS.admin.impersonation.end,
      actor: { id: parsed.impersonatorId, role: 'super_admin' },
      resourceType: 'admin_impersonation',
      resourceId: openRow.id,
    })
  }

  redirect('/dashboard/admin/settings?tab=super-admin')
}


// Returns the open impersonation context (if any) for the request's current
// user. The banner consumes this; if non-null, we're impersonating someone.
// When SUPABASE_SERVICE_ROLE_KEY isn't configured, the impersonation feature
// can't run at all — return null so the banner stays hidden cleanly.
// authz-ok: self-scoped — returns a row only when the caller IS the impersonated
// target, so it discloses nothing the caller is not already living inside.
export async function getActiveImpersonation(): Promise<{
  targetUserId: string
  targetName: string
  startedAt: string
} | null> {
  // View-as cannot start on staging, and /staging-denied must not touch a database that is being restored.
  if (isStaging() || !hasAdminClient()) return null
  const cookieStore = await cookies()
  const backupRaw = readBackupCookie(cookieStore.getAll())
  if (!backupRaw) return null

  let parsed: { impersonatorId: string }
  try {
    parsed = JSON.parse(backupRaw)
  } catch {
    return null
  }

  // The bar also renders on public pages and the cookie is unsigned: no session, no service-role read.
  const callerId = await currentUserId()
  if (!callerId) return null

  const admin = createAdminClient()
  const { data: row } = await admin
    .from('admin_impersonations')
    .select('target_user_id, started_at')
    .eq('impersonator_id', parsed.impersonatorId)
    .is('ended_at', null)
    .order('started_at', { ascending: false })
    .limit(1)
    .maybeSingle<{ target_user_id: string; started_at: string }>()
  if (!row) return null

  // Same forged-cookie problem as stopImpersonation: the backup cookie is unsigned,
  // so `impersonatorId` is attacker-controllable. Without this check, guessing a
  // super admin's uuid disclosed who they are currently impersonating — name,
  // email and start time — to any signed-in account. The banner this feeds is
  // only ever rendered inside the impersonated session, so requiring the caller
  // to BE the target costs nothing legitimate.
  if (callerId !== row.target_user_id) return null

  // Resolve the target's display name. Prefer the linked employee, fall back
  // to the email on file if no employee record exists.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const adminAny = admin as any
  const { data: emp } = await adminAny
    .from('employees')
    .select('full_name')
    .eq('user_id', row.target_user_id)
    .maybeSingle()
  let targetName = (emp as { full_name: string | null } | null)?.full_name ?? ''
  if (!targetName) {
    const { data: targetUserData } = await admin.auth.admin.getUserById(row.target_user_id)
    targetName = targetUserData?.user?.email ?? row.target_user_id.slice(0, 8)
  }
  return {
    targetUserId: row.target_user_id,
    targetName,
    startedAt: row.started_at,
  }
}

// Type used by the picker — exported so the loader and UI agree on the shape.
export interface ImpersonatableUser {
  userId: string
  email: string
  fullName: string | null
  roles: string[]
  employeeType: string | null
  /** profiles.status: non-active accounts stay in the list (owner decision 2026-12-11, #2230) and the picker tags them. */
  status: string
}

// Loads the staff list (admin / supervisor / sa / guard) for the picker.
// Filtered to users with a profile + email; sorted by full name then email.
// Returns [] when the service-role key isn't configured — the UI then shows
// a config-warning instead of crashing.
export async function loadImpersonatableUsers(): Promise<ImpersonatableUser[]> {
  if (!hasAdminClient()) return []
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return []
  const { data: callerProfile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  if (!hasSuperAdminRole(activeRoles(callerProfile))) return []

  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const adminAny = admin as any
  type ProfileRow = { id: string; email: string; roles: string[]; status: string | null }
  type EmpRow = { user_id: string; full_name: string | null; employee_type: string | null }
  let profiles: ProfileRow[]
  let empRows: EmpRow[]
  try {
    // Both reads are paged (profiles is far past PostgREST's 1,000-row cap). Employees is read whole (user_id not null) and joined in memory,
    // not by a per-id chunked .in(), which fired ~100 simultaneous service-role reads for a few thousand accounts. `id` is the unique tiebreak.
    profiles = (await fetchAllRows<ProfileRow>(() => adminAny
      .from('profiles')
      .select('id, email, roles, status'))).filter((p) => p.email)
    empRows = await fetchAllRows<EmpRow>(() => adminAny
      .from('employees')
      .select('user_id, full_name, employee_type')
      .not('user_id', 'is', null), 1000, { tiebreak: 'id' })
  } catch (e) {
    console.error('[impersonation] candidate list read failed', e)
    return []
  }
  const empByUser = new Map<string, EmpRow>()
  for (const e of empRows) {
    if (e.user_id) empByUser.set(e.user_id, e)
  }
  return profiles
    .filter((p) => p.id !== user.id)  // can't impersonate yourself
    .map((p) => {
      const emp = empByUser.get(p.id)
      return {
        userId: p.id,
        email: p.email,
        fullName: emp?.full_name ?? null,
        roles: p.roles ?? [],
        employeeType: emp?.employee_type ?? null,
        status: p.status ?? '',
      }
    })
    .sort((a, b) => {
      const an = a.fullName ?? a.email
      const bn = b.fullName ?? b.email
      return an.localeCompare(bn)
    })
}
