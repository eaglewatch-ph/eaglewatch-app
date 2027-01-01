'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { requireAdmin, requireUserEditPermission, authorizeUserEdit, type UserEditAuth } from '@/lib/auth'
import type { UserRole, OperationalRole } from '@/types/auth'
import { ROLES, withPreservedRbacRoles, isAdminRole, computeRolesForEmployeeType } from '@/lib/roles'
import { fetchSupervisorTitles } from '@/lib/employees/link-defaults'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { resolveLinkOutcome, type LinkEmployeeFields, type LinkOutcome } from '@/lib/employees/link-outcome'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { loadOneEmployeePii } from '@/lib/employees/pii-lookup'
import { selfSignupRefusalText, type LoginFacts } from './self-signup-refusal-text'
import { comparePhones, compareNames, contactNumberUpdate, usedInLastWeek, type Comparison, type ContactUpdate, type NameComparison } from './match-compare'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { countSuperAdmins } from '@/app/dashboard/admin/settings/admin-classifications/queries'
import {
  removesActiveSuperAdmin, wouldLockOutSuperAdmin, LAST_ACTIVE_SUPER_ADMIN_MESSAGE,
} from '@/app/dashboard/admin/settings/admin-classifications/actions-pure'

const OPERATIONAL = new Set<string>(ROLES)

/**
 * The app-side twin of the database super_admin floor (#2119): true when moving this account off 'active' (set back to pending,
 * deleted) would leave no ACTIVE Super Admin. Role-preserving paths (unlink, reset) keep super_admin but the account stops passing
 * every gate, so a status change counts exactly like a role drop. `nextStatus` null = the account is deleted.
 */
async function wouldLeaveNoActiveSuperAdmin(
  prof: { roles: readonly string[] | null; status: string | null },
): Promise<boolean> {
  const args = { targetRoles: prof.roles ?? [], targetStatus: prof.status ?? null, nextSuperAdmin: true, nextStatus: 'pending' }
  if (!removesActiveSuperAdmin(args)) return false
  return wouldLockOutSuperAdmin({ ...args, activeSuperAdminCount: await countSuperAdmins() })
}

/**
 * The guard in front of every write that moves an account off 'active': returns the refusal message, or null when it may go ahead.
 * FAILS CLOSED: a failed profile read or a failed active-count read refuses (a read error used to look like
 * "no profile", which is not a Super Admin, so the guard passed and the action half-applied). A read that SUCCEEDED but found no row is a
 * non-Super-Admin (an orphan auth user, empty roles) and is NOT refused: the actions proceed as they always did.
 */
async function lastActiveSuperAdminRefusal(
  read: { data: { roles: readonly string[] | null; status: string | null } | null; error: unknown },
): Promise<string | null> {
  if (read.error) return "Couldn't check whether this is the last active Super Admin. Try again."
  if (!read.data) return null
  try {
    return (await wouldLeaveNoActiveSuperAdmin(read.data)) ? LAST_ACTIVE_SUPER_ADMIN_MESSAGE : null
  } catch {
    return "Couldn't check whether this is the last active Super Admin. Try again."
  }
}

// Fixed texts of the stale-screen guard in updateUserRoles (never the exception's own text, hard rule h14).
const STALE_ROLES_TEXT = "This account's roles were changed somewhere else. Reload the list, check it and try again."
const ROLES_READ_FAILED_TEXT = "Couldn't check this account's current roles. Try again."
const LAST_ROLE_TEXT = 'An account needs at least one role.'

/**
 * Saves the operational role list the Manage Users screen computed. `expectedRoles` is the operational list that screen SHOWED: the write goes
 * ahead only while the stored list is still that (a second tab, another admin's edit or a bulk assign whose refresh did not land would otherwise
 * be silently re-granted or dropped), and the write itself is a compare-and-set on the array just read, so a change landing between the read and
 * the write is refused too. A refused save returns `{ error }` and writes nothing; a failed read refuses (fails closed).
 */
export async function updateUserRoles(
  userId: string,
  roles: UserRole[],
  expectedRoles: UserRole[],
): Promise<{ error?: string }> {
  await requireUserEditPermission(userId)
  // Caller passes whatever the Manage Users UI toggles produced (operational
  // roles only). Narrow + filter here so any stray RBAC role from a future
  // caller falls through to the preserve path below instead of corrupting
  // the row.
  const opRoles = roles.filter((r): r is OperationalRole => OPERATIONAL.has(r))
  const supabase = await createClient()

  // Snapshot prior roles for the audit diff before we overwrite.
  const { data: prev, error: readError } = await supabase
    // profile-roles-ok: the TARGET user's stored roles (diff, preserved RBAC bits, role merge), not the caller's gate (kept on purpose, #2230)
    .from('profiles').select('roles').eq('id', userId).maybeSingle<{ roles: UserRole[] | null }>()
  if (readError) return { error: ROLES_READ_FAILED_TEXT }
  const prevRoles: UserRole[] = prev?.roles ?? []

  // Stale-screen check: the stored operational roles must be exactly what the screen showed (as sets).
  const storedOps = new Set(prevRoles.filter((r) => OPERATIONAL.has(r)))
  const expectedOps = new Set(expectedRoles.filter((r) => OPERATIONAL.has(r)))
  if (storedOps.size !== expectedOps.size || [...storedOps].some((r) => !expectedOps.has(r))) {
    return { error: STALE_ROLES_TEXT }
  }
  // After the stale check, so a stale screen gets the stale reason; still before any write.
  if (opRoles.length === 0) return { error: LAST_ROLE_TEXT }

  // RBAC family (super_admin / department_manager) is managed via the
  // admin-classifications matrix, not this UI. Preserve any existing RBAC
  // roles so toggling operational roles here doesn't silently nuke them.
  const nextRoles: UserRole[] = withPreservedRbacRoles(prevRoles, opRoles)

  const patch: { roles: UserRole[] } = { roles: nextRoles }
  // Compare-and-set: the row must still hold exactly the array read above (contains + containedBy = same set), else nothing matches.
  const { data: written, error } = await supabase
    .from('profiles')
    .update(patch)
    .eq('id', userId)
    .contains('roles', prevRoles)
    .containedBy('roles', prevRoles)
    .select('id')
  if (error) throw new Error(error.message)
  if (!written || written.length === 0) return { error: STALE_ROLES_TEXT }

  const added   = nextRoles.filter((r) => !prevRoles.includes(r))
  const removed = prevRoles.filter((r) => !nextRoles.includes(r))
  if (added.length > 0) {
    void logAuditEvent({
      action: AUDIT_ACTIONS.user.role.grant,
      resourceType: 'profile',
      resourceId: userId,
      metadata: { added, before: prevRoles, after: nextRoles },
    }).catch(() => {})
  }
  if (removed.length > 0) {
    void logAuditEvent({
      action: AUDIT_ACTIONS.user.role.revoke,
      resourceType: 'profile',
      resourceId: userId,
      metadata: { removed, before: prevRoles, after: nextRoles },
    }).catch(() => {})
  }

  // No revalidatePath: every caller router.refresh()es (one render per click), on a refused save too, so the screen reloads the fresh list.
  return {}
}

// Fixed texts for the account link / delete database steps. Never the exception's own text (hard rule h14).
const RETRY_TEXT = 'Another change was in progress. Try again.'
const LINK_FAILED_TEXT = "Couldn't link the account. Try again, or refresh the page."
const CONFIRM_AGAIN_TEXT = 'What this link does changed — close and confirm again.'
const DETAILS_CHANGED_TEXT = 'This person just updated their details — reload the page and check them before linking.'
const CONTACT_NOT_ALLOWED_TEXT = "Your access doesn't let you change an employee's contact number — untick the box, or ask an admin who can."
const CONTACT_TYPED_CHANGED_TEXT = 'The contact number this account typed changed — close and confirm again.'
const CONTACT_CHANGED_TEXT = "The contact number on this employee's record changed — close and confirm again."

type LinkEmployeeRow = LinkEmployeeFields & {
  guard_code: string | null
  full_name: string | null
  first_name: string | null
  middle_name: string | null
  last_name: string | null
  suffix: string | null
  start_date: string | null
  /** Moves whenever the employee's logins or addresses change: the confirmation is bound to it. */
  links_version: number
  detachments?: { name: string | null } | { name: string | null }[] | null
}

type LinkProfileRow = {
  first_name: string | null
  middle_name: string | null
  last_name: string | null
  suffix: string | null
  contact_number: string | null
  email: string | null
  /** The name on the account (not typed on /profile-setup). */
  full_name: string | null
  /** When the person last submitted /profile-setup (a correction restamps it). */
  profile_form_submitted_at: string | null
  /** The guard code they typed there. */
  guard_code_input: string | null
}

// The page offers a Link button for a code matched case-insensitively (match-lookup.ts
// runs the same ilike + exact-equality lookup), so the action must match the same way or
// a shown match fails with "No employee found". `ilike` with the typed code's LIKE
// wildcards escaped narrows the read, but PostgREST also treats `*` as `%`, so the
// rows are then required to equal the code exactly (case-insensitively). Two exact
// rows ⇒ ambiguous, unless the caller knows which employee it means
// (`expectedEmployeeId`): that one is used, and a code that no longer reaches it is
// reported as changed.
async function findEmployeeByGuardCode(
  supabase: Awaited<ReturnType<typeof createClient>>,
  code: string,
  expectedEmployeeId?: string,
): Promise<{ emp: LinkEmployeeRow; shared: boolean } | { error: string }> {
  const { data, error } = await supabase
    .from('employees')
    .select('id, guard_code, user_id, linked_user_ids, full_name, employee_type, status, position, employment_type, first_name, middle_name, last_name, suffix, start_date, links_version, detachments:detachment_id(name)')
    .ilike('guard_code', code.replace(/[\\%_]/g, '\\$&'))
    .limit(50)
  if (error) return { error: "Couldn't look up that guard code — try again." }
  const rows = ((data ?? []) as unknown as LinkEmployeeRow[])
    .filter((r) => (r.guard_code ?? '').toLowerCase() === code.toLowerCase())
  if (rows.length === 0) return { error: `No employee found with guard code "${code}".` }
  if (expectedEmployeeId) {
    const expected = rows.find((r) => r.id === expectedEmployeeId)
    if (!expected) return { error: 'The employee for this code changed — close and confirm again.' }
    return { emp: expected, shared: rows.length > 1 }
  }
  if (rows.length > 1) return { error: 'Several employees share this code — link from the employee profile.' }
  return { emp: rows[0], shared: false }
}

// The target account's own row: its self-reported name / contact (carried onto
// the employee when theirs are empty) and its email (added to the employee's
// emails). Roles and status are NOT read here: the decision and the database
// step's snapshot use what the permission gate read. A failed read must abort:
// the database step would otherwise move the login but leave its address behind.
async function readLinkTargetProfile(
  userId: string,
): Promise<{ prof: LinkProfileRow } | { error: string }> {
  // Read by the server: authorizeUserEdit(userId) in readLinkDecision has passed.
  const { data, error } = await createAdminClient()
    .from('profiles')
    .select('first_name, middle_name, last_name, suffix, contact_number, email, full_name, profile_form_submitted_at, guard_code_input')
    .eq('id', userId)
    .maybeSingle<LinkProfileRow>()
  if (error) return { error: "Couldn't read this account — try again." }
  if (!data) return { error: 'Account no longer exists. Refresh the page.' }
  return { prof: data }
}

const NAME_MATCH_NOT_PENDING_TEXT = 'This account is no longer pending, so the match by name is out of date. Refresh the page.'
const NAME_MATCH_TAKEN_TEXT ='This employee already has a login, and a match by name alone is not enough to add another. Check it is the same person, then use Manage → Employee link with their verified guard code.'

// "Link and next" links without the admin opening the person, so it takes only the plain case; the single link stays the way for the rest.
const queueRefusalText = (reason: string) => `This person needs an individual look: ${reason}. Skip them and link them from the list.`

type LinkDecision = {
  auth: UserEditAuth
  /** The roles the permission gate read (the snapshot the database step re-checks). */
  targetRoles: UserRole[]
  targetStatus: string
  emp: LinkEmployeeRow
  prof: LinkProfileRow
  /** Every employee holding this account now (primary or additional login). */
  holderIds: string[]
  outcome: LinkOutcome
  /** The employee form's Human Resources write gate: needed to replace a contact number, or to turn an old login off (#603). */
  canEditHr: boolean
}

// The read side shared by the preview and the link, so the dialog can never show
// something other than what the link decides: the permission gate, the employee
// lookup, the account's row, every employee already holding the account, and
// resolveLinkOutcome. Nothing is written.
async function readLinkDecision(
  userId: string,
  code: string,
  expectedEmployeeId?: string,
  matchedByName = false,
  queueMode = false,
): Promise<LinkDecision | { error: string }> {
  let auth: UserEditAuth
  try {
    auth = await authorizeUserEdit(userId)
  } catch (e) {
    if (isNextRedirect(e)) throw e
    return { error: e instanceof Error ? e.message : 'Forbidden' }
  }
  // The required profile keys of the snapshot are non-null: no profile, nothing to link.
  if (!auth.targetFound || !auth.targetRoles || !auth.targetStatus) {
    return { error: 'Account no longer exists. Refresh the page.' }
  }
  if (!code) return { error: 'Enter a guard code.' }
  if (!hasAdminClient()) {
    return { error: 'Service-role key not configured on this environment.' }
  }

  const supabase = await createClient()
  const found = await findEmployeeByGuardCode(supabase, code, expectedEmployeeId)
  if ('error' in found) return found
  const profRead = await readLinkTargetProfile(userId)
  if ('error' in profRead) return profRead
  const { emp } = found

  // Every employee already holding this account, read with the service-role client: the
  // signed-in admin's own read may not see all of them, and a holder missing from the
  // snapshot would let the database step skip its "someone else linked it" check. Their
  // names are what the preview shows as "also removes it from".
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const adminAny = createAdminClient() as any
  const [primary, alias] = await Promise.all([
    adminAny.from('employees').select('id, full_name').eq('user_id', userId),
    adminAny.from('employees').select('id, full_name').contains('linked_user_ids', [userId]),
  ])
  if (primary.error || alias.error) return { error: "Couldn't check where this account is linked now — try again." }
  const holders = new Map<string, string | null>()
  for (const r of [...(primary.data ?? []), ...(alias.data ?? [])] as Array<{ id: string; full_name: string | null }>) {
    holders.set(r.id, r.full_name)
  }

  const targetRoles = auth.targetRoles as UserRole[]
  const outcome = resolveLinkOutcome({
    employee: emp,
    supervisorTitles: await fetchSupervisorTitles(supabase, emp.id),
    userId,
    currentRoles: targetRoles,
    otherHolders: [...holders].filter(([id]) => id !== emp.id).map(([id, fullName]) => ({ id, fullName })),
  })
  // A suggestion found by NAME alone (the account typed no guard code) may add a first login, never a second one: two admins can hold stale
  // suggestions for the same employee, and a namesake's account would otherwise become an extra login on a name match. Preview and link
  // both refuse here, so the dialog says so before the admin confirms and a stale confirmation is refused again.
  if (matchedByName && outcome.kind === 'link' && (emp.user_id || (emp.linked_user_ids ?? []).some(Boolean))) {
    return { error: NAME_MATCH_TAKEN_TEXT }
  }
  // #3360 R1-B1: a name suggestion is only ever offered to a Pending account. If it was deactivated since, the link would send the status
  // read here to the database step as the expected one, which then sets the account active: refuse instead of reactivating it.
  // #3360 R2-B1: not when the account is already on this employee (a retry of a link that succeeded, now active): that stays the idempotent success.
  if (matchedByName && outcome.kind !== 'already_linked' && auth.targetStatus !== 'pending') {
    return { error: NAME_MATCH_NOT_PENDING_TEXT }
  }
  // The queue's rules, checked on what was read here (the database step re-checks the status and the holders under its locks).
  // Already on this employee stays the idempotent success: that is how a retry of a link that landed reads.
  if (queueMode && outcome.kind !== 'already_linked') {
    const reason = [...holders.keys()].some((id) => id !== emp.id) ? 'this login is already linked to another employee'
      : auth.targetStatus !== 'pending' ? 'the account is no longer pending'
      : !profRead.prof.profile_form_submitted_at ? 'they have not sent in the sign-up form'
      : (profRead.prof.guard_code_input ?? '').trim().toLowerCase() !== code.toLowerCase() ? 'this is not the guard code they signed up with'
      : found.shared ? 'several employees share this guard code'
      : null
    if (reason) return { error: queueRefusalText(reason) }
  }
  // Replacing an occupied contact number, or turning an old login off, is an employee edit: the HR form's gate
  // (requireSectionEdit('human-resources')), not just the right to manage this login. Without it the link still works; only those are withheld.
  const canEditHr = canEditSection(await getAdminAccess(), 'human-resources')
  return { auth, targetRoles, targetStatus: auth.targetStatus, emp, prof: profRead.prof, holderIds: [...holders.keys()], outcome, canEditHr }
}

/** The logins the employee already has, in either slot: never the account being linked, never a legacy NULL. */
function otherLoginIds(emp: LinkEmployeeRow, userId: string): string[] {
  return [...new Set([emp.user_id, ...(emp.linked_user_ids ?? [])])].filter((id): id is string => !!id && id !== userId)
}

// Replace the old login while linking (#603). The offer is worked out here for the preview AND again for the link, so the browser never says
// which login goes off or with what roles; replace_employee_login checks all of it once more under row locks. Anything unreadable = no offer.
type ReplaceOffer =
  | { old: { id: string; roles: UserRole[]; lastSeenAt: string | null }; offReason: null }
  /** `offReason`: why a login that IS on gets no offer (a fixed sentence); null when there is nothing to say. */
  | { old: null; offReason: string | null }

const noOffer = (offReason: string | null = null): ReplaceOffer => ({ old: null, offReason })
const OLD_LOGIN_UNREADABLE_TEXT = 'The old login could not be checked. Close and open this again.'
const OLD_LOGIN_UNPROVEN_TEXT = "The app can't confirm who holds the old login, so it can't be turned off here."

async function readReplaceOffer(decision: LinkDecision, userId: string, queueMode: boolean): Promise<ReplaceOffer> {
  const { auth, emp, outcome, canEditHr } = decision
  if (outcome.kind !== 'link' || queueMode) return noOffer()
  const ids = otherLoginIds(emp, userId)
  if (ids.length === 0) return noOffer()
  let unread: string | null = null // what a thrown read says: something only once a login is known to be on
  try {
    // Service role throughout: a login or an employee the admin's own read cannot see must still count.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    const logins = await admin.from('profiles').select('id, status, roles, last_seen_at').in('id', ids)
    if (logins.error || !logins.data) return noOffer()
    const on = (logins.data as Array<{ id: string; status: string | null; roles: UserRole[] | null; last_seen_at: string | null }>)
      .filter((p) => p.status === 'active')
    if (on.length === 0) return noOffer()
    unread = OLD_LOGIN_UNREADABLE_TEXT
    // Cheapest first; the two database reads last.
    if (!canEditHr) return noOffer('Turning off the old login needs Human Resources edit access.')
    if (typeof emp.employee_type !== 'string' || !emp.employee_type) return noOffer("The old login can't be turned off here: this employee has no employee type.")
    if (on.length > 1) return noOffer('More than one of their logins is on. Use Multiple logins to sort them out.')
    const [old] = on
    const roles = old.roles ?? []
    if (isAdminRole(roles)) return noOffer("The old login is an admin account, so it can't be turned off here.")
    if (old.id === auth.actorId) return noOffer("The old login is your own, so it can't be turned off here.")
    // As sets: undoing it then gives back the same roles, and the person loses no screen.
    const before = new Set(roles)
    const after = new Set(outcome.newRoles)
    if (before.size !== after.size || roles.some((r) => !after.has(r))) {
      return noOffer("The old login has different roles from the new one, so it can't be turned off here.")
    }
    const [primary, alias] = await Promise.all([
      admin.from('employees').select('id').eq('user_id', old.id),
      admin.from('employees').select('id').contains('linked_user_ids', [old.id]),
    ])
    // A lost connection comes back with no error at all ({ data: null, status: 0 }): that is "could not check", never "nobody holds it".
    if ([primary, alias].some((r) => r.error || r.status === 0 || !Array.isArray(r.data))) return noOffer(unread)
    if ([...primary.data, ...alias.data].some((r: { id: string }) => r.id !== emp.id)) {
      return noOffer("The old login is also on another employee's record, so it can't be turned off here.")
    }
    // A login that could not be turned back on is not turned off: only a plain `false` passes.
    const marker = await admin.rpc('auth_login_is_self_signup_by_id', { p_uid: old.id })
    if (marker.error) return noOffer(unread)
    if (marker.data !== false) return noOffer(OLD_LOGIN_UNPROVEN_TEXT)
    return { old: { id: old.id, roles, lastSeenAt: old.last_seen_at }, offReason: null }
  } catch {
    return noOffer(unread)
  }
}

/** What became of the old login a link was asked to turn off. 'unknown' = the answer was lost, or this click linked nothing and did not look: the employee profile is the truth. */
export type OldLoginResult = { state: 'off' } | { state: 'not_off'; reason: string } | { state: 'unknown' }

const OLD_LOGIN_FAILED_REASON = 'something went wrong while turning it off'

// Why replace_employee_login answered something other than ok (it wrote nothing): fixed words for the toast, never a database message.
const OLD_LOGIN_REFUSED_REASONS: Record<string, string> = {
  admin_account: 'it is an admin account',
  own_login: 'it is your own login',
  roles: 'the two logins have different roles',
  other_holder: "it is also on another employee's record",
  other_logins: 'more than one of their logins is on',
  self_signup: "the app can't confirm who holds it",
  unverified: 'it could not be checked',
}

function notOffReason(status: string, detail: string | null | undefined): string {
  switch (status) {
    case 'forbidden': return 'your access does not allow it'
    case 'not_found': return 'the login or the employee no longer exists'
    case 'employee_inactive': return 'the employee is no longer active'
    case 'not_linked': return 'a login is no longer on this employee'
    case 'not_on': return detail === 'new' ? 'the new login is not on' : 'it was no longer on'
    case 'changed': return 'the account or employee changed while you were linking'
    case 'refused': return OLD_LOGIN_REFUSED_REASONS[detail ?? ''] ?? OLD_LOGIN_FAILED_REASON
    default: return OLD_LOGIN_FAILED_REASON
  }
}

// The second step of a link that replaces a login: the link has already landed, so this NEVER throws and never answers { error }.
// The database function writes its own audit row.
async function turnOffReplacedLogin(args: {
  p_actor_id: string
  p_old: string
  p_new: string
  p_employee_id: string
  p_expect: { employee_type: string; links_version: number; old_roles: UserRole[]; new_roles: UserRole[] }
}): Promise<OldLoginResult> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    let reply = await admin.rpc('replace_employee_login', args)
    // A deadlock rolled the whole call back (offboarding and rehire lock the other way round): one more try is safe.
    if (reply.error?.code === '40P01') reply = await admin.rpc('replace_employee_login', args)
    const { data, error, status } = reply
    if (error) {
      console.error('[admin-users] replacing the old login failed', { employeeId: args.p_employee_id, code: error.code, error })
      // No proof the database refused it (connection lost, no code): it may have committed, so it is never retried.
      if (!isDefiniteRefusal(error, status)) return { state: 'unknown' }
      return { state: 'not_off', reason: error.code === '40P01' ? 'another change was in progress' : OLD_LOGIN_FAILED_REASON }
    }
    const result = (data ?? {}) as { status?: string; detail?: string | null }
    if (result.status === 'ok') return { state: 'off' }
    return result.status ? { state: 'not_off', reason: notOffReason(result.status, result.detail) } : { state: 'unknown' }
  } catch (e) {
    console.error('[admin-users] replacing the old login threw', { employeeId: args.p_employee_id, error: e })
    return { state: 'unknown' }
  }
}

/** What the admin saw in the confirmation; a link that would now do anything else is refused. */
export type LinkConfirmation = {
  slot: 'primary' | 'additional'
  newRoles: UserRole[]
  removedRoles: UserRole[]
  /** Ids of the employees the preview said the login is taken off. */
  movedFromIds: string[]
  /** employees.links_version the preview read: a login or address change since then refuses the link. */
  linksVersion: number
  /** The blank fields the preview said the link fills in ("Also sets"). */
  sets: { position?: string; employment_type?: string }
  /**
   * Present whenever the confirmation OFFERED to update the contact number (ticked or not): the two numbers the admin SAW. A record or
   * account that no longer holds them (including a number gone blank) refuses the link, so a declined number is never filled in later.
   * `replace` = the box was left ticked: the link then stores `typed` over `onFile`; numbers that no longer differ refuse the link.
   */
  contactOffer?: { onFile: string; typed: string; replace: boolean }
  /** Present only when the admin ticked "Turn off this old login": the login shown beside the box. The link works the offer out again. */
  replaceLogin?: { accountId: string }
}

function sameSet<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x))
}

export type LinkEmployeeResult =
  // `oldLogin` only when the link was asked to turn the old login off.
  | { ok: true; data: { outcome: 'linked' | 'already_linked'; roles: UserRole[]; oldLogin?: OldLoginResult } }
  | { error: string }

// INVARIANT: this action MUST NOT modify employees.status. Linking an auth
// user to an employee preserves whatever onboarding state the employee
// already had — see migration 20260427080000_restore_migrated_guards_status.sql
// for the regression that prompted this rule.
//
// The action only DECIDES (readLinkDecision: roles, slot, defaults, who loses the
// login; the carried name/contact fields below); the writes are ONE locked, re-authorised database step (link_account_to_employee)
// that checks the acting admin and the snapshot again under row locks and writes
// everything or nothing — the slot, the carried fields, the account taken off any
// other employee, and the profile. p_new_roles is only ever the roles THIS function
// computed, never a value that came from the browser.
// A ticked old login (#603) is a SECOND database step (replace_employee_login) after a fresh link only: when it fails, both logins stay on.
//
// `expectedEmployeeId`: the employee the admin saw. `matchedByName`: the suggestion came from a name match, not a code (refused when the
// employee already has a login). `expected`: what the
// confirmation showed; when the link would now grant, strip or move anything else,
// nothing is written and the admin confirms again. `expectedSubmittedAt`: the
// profile_form_submitted_at the admin's screen showed; a pending person can correct
// their details, so a different stamp now means the admin judged stale details.
// Omitted = "never submitted" (null), so a caller that forgets it is refused for
// anyone who has submitted, never waved through. `queueMode`: the "Link and next" queue, which refuses anything but the plain case.
export async function linkEmployeeByGuardCode(
  userId: string,
  guardCode: string,
  expectedEmployeeId?: string,
  expected?: LinkConfirmation,
  expectedSubmittedAt: string | null = null,
  matchedByName = false,
  queueMode = false,
): Promise<LinkEmployeeResult> {
  const code = guardCode.trim()
  const decision = await readLinkDecision(userId, code, expectedEmployeeId, matchedByName, queueMode)
  if ('error' in decision) return decision
  const { auth, targetRoles, targetStatus, emp, prof, holderIds, outcome, canEditHr } = decision
  // Nothing is written or read here, so it proves nothing about the old login: an earlier click whose answer was lost may have turned it off.
  const alreadyLinked = (): LinkEmployeeResult => ({
    ok: true,
    data: { outcome: 'already_linked', roles: targetRoles, ...(expected?.replaceLogin ? { oldLogin: { state: 'unknown' } } : {}) },
  })

  // Already linked is an idempotent no-op, intentionally BEFORE the offboard
  // refusal so re-confirming an existing link never errors (and never
  // re-activates). The offboard refusal is the counterpart to the offboard
  // trigger (revoke_account_on_employee_offboard); the database step re-checks
  // both under the row lock.
  if (outcome.kind === 'already_linked') {
    // No revalidatePath: every caller router.refresh()es on success (one render per click).
    return alreadyLinked()
  }
  if (outcome.kind === 'blocked_inactive') {
    return { error: inactiveText(emp.full_name, outcome.status) }
  }
  if (
    expected &&
    (expected.linksVersion !== emp.links_version ||
      expected.slot !== outcome.slot ||
      !sameSet(expected.newRoles, outcome.newRoles) ||
      !sameSet(expected.removedRoles, outcome.removedRoles) ||
      !sameSet(expected.movedFromIds, outcome.movedFrom.map((m) => m.id)) ||
      (expected.sets.position ?? null) !== (outcome.linkDefaults.position ?? null) ||
      (expected.sets.employment_type ?? null) !== (outcome.linkDefaults.employment_type ?? null))
  ) {
    return { error: CONFIRM_AGAIN_TEXT }
  }
  if ((prof.profile_form_submitted_at ?? null) !== expectedSubmittedAt) {
    return { error: DETAILS_CHANGED_TEXT }
  }

  // contact_number is closed to `authenticated` by the employees column
  // grant — authorizeUserEdit(userId) in readLinkDecision already gated this read.
  const empContactNumber = (await loadOneEmployeePii(
    emp.id,
    ['contact_number'],
    'authorizeUserEdit(userId) in readLinkDecision for linkEmployeeByGuardCode',
  ))?.contact_number ?? null

  // The ticked "Update contact number" box: re-derived here from the stored numbers, never trusted from the browser. Numbers that no longer
  // differ (or a number that changed after the admin looked) refuse the link before anything is written; the database step re-checks the
  // number on file under the employee row lock.
  const seenContact = expected?.contactOffer
  let replaceContact: ContactUpdate | null = null
  if (seenContact) {
    if (seenContact.replace && !canEditHr) return { error: CONTACT_NOT_ALLOWED_TEXT }
    // Both numbers must still be the ones the admin saw (an unticked box included: a number that went blank meanwhile must not be
    // blank-filled with the one declined); the database step checks them again under its locks.
    if ((empContactNumber ?? '').trim() !== seenContact.onFile.trim()) return { error: CONTACT_CHANGED_TEXT }
    if ((prof.contact_number ?? '').trim() !== seenContact.typed.trim()) return { error: CONTACT_TYPED_CHANGED_TEXT }
    if (seenContact.replace) {
      replaceContact = contactNumberUpdate(prof.contact_number, empContactNumber)
      if (!replaceContact) return { error: CONFIRM_AGAIN_TEXT }
    }
  }

  // The ticked old login: offered again and still the same one, read BEFORE the link (its roles are part of what the second step checks).
  let replaceOld: { id: string; roles: UserRole[] } | null = null
  if (expected?.replaceLogin) {
    const { old } = await readReplaceOffer(decision, userId, queueMode)
    if (!old || old.id !== expected.replaceLogin.accountId) return { error: CONFIRM_AGAIN_TEXT }
    replaceOld = old
  }

  // Carry what the user submitted on /profile-setup onto the employee row when
  // its columns are empty (never overwrite admin-edited data; the database step
  // fills blanks only).
  const carry: Record<string, string> = {}
  if (prof.first_name     && !emp.first_name)     carry.first_name     = prof.first_name
  if (prof.middle_name    && !emp.middle_name)    carry.middle_name    = prof.middle_name
  if (prof.last_name      && !emp.last_name)      carry.last_name      = prof.last_name
  if (prof.suffix         && !emp.suffix)         carry.suffix         = prof.suffix
  if (prof.contact_number && !empContactNumber)   carry.contact_number = prof.contact_number

  // add_email: the account's own address, so the employee's email set reflects every
  // Google account attached to the row (the database step moves it off a row it clears).
  // linkDefaults fills the two fields that are `required` on the employee form but that
  // no link path ever set (see lib/employees/link-defaults); employee_type is never written.
  const linkedEmail = (prof.email ?? '').trim().toLowerCase()
  const patch: Record<string, string> = {
    ...carry,
    ...(replaceContact ? { replace_contact_number: replaceContact.typed } : {}),
    ...outcome.linkDefaults,
    ...(linkedEmail ? { add_email: linkedEmail } : {}),
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const adminClient = createAdminClient() as any
  const { data: res, error: rpcErr } = await adminClient.rpc('link_account_to_employee', {
    p_actor_id: auth.actorId,
    p_account_id: userId,
    p_employee_id: emp.id,
    // First login → primary slot; later logins → linked_user_ids (the 'alias' slot).
    p_slot: outcome.slot === 'primary' ? 'primary' : 'alias',
    p_new_roles: outcome.newRoles,
    p_patch: patch,
    p_expect: {
      profile_status: targetStatus,
      profile_roles: targetRoles,
      employee_status: emp.status,
      employee_type: emp.employee_type,
      position: emp.position,
      employment_type: emp.employment_type,
      full_name: emp.full_name,
      user_id: emp.user_id,
      // NULL elements (legacy rows) mean "no account": dropped here, and the database step ignores the stored ones too.
      linked_user_ids: (emp.linked_user_ids ?? []).filter((id): id is string => typeof id === 'string'),
      holder_ids: holderIds,
      guard_code: emp.guard_code,
      // the version the admin SAW: a login or address change that lands after the check above is refused under the employee lock
      ...(expected ? { links_version: expected.linksVersion } : {}),
      // checked again under the profile lock (null = never submitted)
      profile_form_submitted_at: expectedSubmittedAt,
      // the two numbers as stored (already checked against what the admin saw), compared under the employee / profile locks; sent untrimmed
      // because the database trims spaces only, so a JS-trimmed copy of a number ending in a tab would never match (only sent with an offer)
      ...(seenContact ? { contact_number: empContactNumber, profile_contact_number: prof.contact_number } : {}),
    },
  })
  if (rpcErr) return { error: rpcErr.code === '40P01' ? RETRY_TEXT : LINK_FAILED_TEXT }

  const result = (res ?? {}) as {
    status?: string; detail?: string | null; employee_status?: string | null; granted_roles?: string[] | null
  }
  switch (result.status) {
    case 'ok': {
      const roles = (result.granted_roles ?? outcome.newRoles) as UserRole[]
      void logAuditEvent({
        action: AUDIT_ACTIONS.user.employee.link,
        resourceType: 'profile',
        resourceId: userId,
        metadata: { employee_id: emp.id, guard_code: code, granted_roles: roles, ...(replaceContact ? { contact_number_replaced: true } : {}) },
      }).catch(() => {})
      const oldLogin = replaceOld && expected
        ? await turnOffReplacedLogin({
            p_actor_id: auth.actorId,
            p_old: replaceOld.id,
            p_new: userId,
            p_employee_id: emp.id,
            // links_version is the PREVIEWED one: the function itself adds the one this link moved it by.
            p_expect: { employee_type: emp.employee_type, links_version: expected.linksVersion, old_roles: replaceOld.roles, new_roles: roles },
          })
        : undefined
      // No revalidatePath: every caller router.refresh()es on success (one render per click).
      return { ok: true, data: { outcome: 'linked', roles, ...(oldLogin ? { oldLogin } : {}) } }
    }
    case 'already_linked':
      return alreadyLinked()
    case 'changed':
      // the person re-saved their details after the admin's screen was read: reloading is what helps (a reopened dialog fetches a fresh stamp but the page prop is still the old one)
      return { error: result.detail === 'profile_form_submitted_at'
        ? DETAILS_CHANGED_TEXT
        : result.detail === 'contact_number'
          ? CONTACT_CHANGED_TEXT
          : result.detail === 'profile_contact_number'
            ? CONTACT_TYPED_CHANGED_TEXT
            : 'This account or employee changed while you were linking — close and confirm again.' }
    case 'forbidden':
      return { error: 'You no longer have permission to link this account.' }
    case 'inactive':
      return { error: inactiveText(emp.full_name, result.employee_status ?? emp.status) }
    case 'not_found':
      return { error: result.detail === 'employee'
        ? 'Employee no longer exists. Refresh the page.'
        : 'Account no longer exists. Refresh the page.' }
    case 'refused': {
      // #2598: a login the app cannot prove who holds (the database wrote nothing). The marker has three arms (see self-signup-refusal-text.ts):
      // read the login to tell the admin the true one (#2929); a failed lookup gets the general sentence.
      if (result.detail !== 'self_signup') return { error: LINK_FAILED_TEXT }
      return { error: await selfSignupText(userId) }
    }
    case 'email_conflict':
      return { error: "This login's email address is already on another employee record. Remove it there first, then link." }
    default:
      return { error: LINK_FAILED_TEXT }
  }
}

// The true sentence for a 'self_signup' refusal needs the Auth login; a failed lookup gets the general one.
async function selfSignupText(userId: string): Promise<string> {
  try {
    const { data } = await createAdminClient().auth.admin.getUserById(userId)
    return selfSignupRefusalText((data?.user as LoginFacts | null | undefined) ?? null)
  } catch {
    return selfSignupRefusalText(null)
  }
}

const TURN_ON_UNAVAILABLE_TEXT = 'Turning a login back on is not available yet. Try again later.'
const TURN_ON_FAILED_TEXT = "Couldn't turn the login on. Refresh the page and try again."
const TURN_ON_FORBIDDEN_TEXT = 'You do not have permission to turn this login on.'
const TURN_ON_DEPARTED_HOLDER_TEXT =
  'This login is also on the record of someone who has left, so it stays off. Unlink it from that record first, then try again.'

// This login is linked and off, so Manage Users cannot delete it yet: the reset comes first, then the delete (UserActions.tsx).
const TURN_ON_SELF_SIGNUP_TEXT =
  "The app can't confirm who holds this login, so it stays off. In Manage Users, press Manage on this login, then “× Delete — force re-submit” and confirm. Find it again (usually under “Pending access”), press Manage, then “× Delete account” and confirm. Then have the employee sign in with Google again."

/** What the admin's screen showed; the database step refuses when any of it has changed. */
export type TurnLoginOnSeen = { employeeStatus: string; employeeType: string; roles: UserRole[] }

// The profile card's button for a login that is off on a working employee (turn_login_back_on, 20270316100000: it
// re-checks the admin, the employee, the link and the screen's snapshot under row locks, and writes the audit row itself). It is also the
// undo of a login replaced at a link (#603). The
// roles are the ones for the employee's current type, computed here as the link does.
export async function turnLoginBackOn(
  userId: string,
  employeeId: string,
  seen: TurnLoginOnSeen,
): Promise<{ ok: true; data: { roles: UserRole[] } } | { error: string }> {
  let auth: UserEditAuth
  try {
    auth = await authorizeUserEdit(userId)
  } catch (e) {
    if (isNextRedirect(e)) throw e
    return { error: e instanceof Error ? e.message : 'Forbidden' } // raw-db-error-ok: authorizeUserEdit throws fixed sentences, never a database message
  }
  if (!canEditSection(await getAdminAccess(), 'human-resources')) return { error: TURN_ON_FORBIDDEN_TEXT }
  if (!auth.targetFound || !auth.targetRoles) return { error: 'Account no longer exists. Refresh the page.' }
  if (!hasAdminClient()) return { error: 'Service-role key not configured on this environment.' }

  const roles = withPreservedRbacRoles(auth.targetRoles as UserRole[], computeRolesForEmployeeType(seen.employeeType))
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: res, error: rpcErr } = await (createAdminClient() as any).rpc('turn_login_back_on', {
    p_actor_id: auth.actorId,
    p_account_id: userId,
    p_employee_id: employeeId,
    p_new_roles: roles,
    p_expect: { employee_status: seen.employeeStatus, employee_type: seen.employeeType, profile_roles: seen.roles },
  })
  if (rpcErr) {
    // The code ships before the owner applies the migration: PostgREST / Postgres then know no such function.
    if (rpcErr.code === 'PGRST202' || rpcErr.code === '42883') return { error: TURN_ON_UNAVAILABLE_TEXT }
    return { error: rpcErr.code === '40P01' ? RETRY_TEXT : TURN_ON_FAILED_TEXT }
  }

  const result = (res ?? {}) as { status?: string; detail?: string | null }
  switch (result.status) {
    case 'ok':
      // No revalidatePath: the caller router.refresh()es (one render per click).
      return { ok: true, data: { roles } }
    case 'forbidden':
      return { error: TURN_ON_FORBIDDEN_TEXT }
    case 'not_found':
      return { error: result.detail === 'employee' ? 'Employee no longer exists. Refresh the page.' : 'Account no longer exists. Refresh the page.' }
    case 'employee_inactive':
      return { error: 'This employee is not active, so the login stays off. Refresh the page.' }
    case 'not_linked':
      return { error: 'This login is no longer linked to this employee. Refresh the page.' }
    case 'not_off':
      return { error: 'This login is no longer off. Refresh the page.' }
    case 'changed':
      return { error: 'This account or employee changed since you opened the page. Refresh and try again.' }
    case 'refused':
      if (result.detail === 'departed_holder') return { error: TURN_ON_DEPARTED_HOLDER_TEXT }
      return { error: result.detail === 'self_signup' ? TURN_ON_SELF_SIGNUP_TEXT : 'This login could not be verified, so it stays off. Try again.' }
    default:
      return { error: TURN_ON_FAILED_TEXT }
  }
}

function inactiveText(fullName: string | null, status: string): string {
  return `Cannot link — ${fullName ?? 'this employee'} is ${status.replace(/_/g, ' ')}. Reinstate the employee before linking an account.`
}

/** A login the employee already has (never the account being linked). */
export type ExistingLogin = { id: string; email: string | null; accountStatus: string | null; lastSeenAt: string | null }

/** What the confirmation shows about the employee a link would go to. No number from the employee record is in here. */
export type LinkDetails = {
  guardCode: string | null
  status: string | null
  detachmentName: string | null
  startDate: string | null
  name: NameComparison
  contact: Comparison
  /** null = the logins could not be read (never shown as "none"). `missing` = ids with no account behind them. */
  logins: { rows: ExistingLogin[]; missing: number } | null
}

async function readExistingLogins(emp: LinkEmployeeRow, userId: string): Promise<LinkDetails['logins']> {
  const ids = otherLoginIds(emp, userId)
  if (ids.length === 0) return { rows: [], missing: 0 }
  // Read by the server: only the preview calls this, after authorizeUserEdit(userId) in readLinkDecision.
  const { data, error } = await createAdminClient().from('profiles').select('id, email, status, last_seen_at').in('id', ids)
  if (error || !data) return null
  const rows = (data as Array<{ id: string; email: string | null; status: string | null; last_seen_at: string | null }>)
    .map((p) => ({ id: p.id, email: p.email, accountStatus: p.status, lastSeenAt: p.last_seen_at }))
  return { rows, missing: ids.length - rows.length }
}

export type LinkPreview = {
  /** employees.links_version as read for this preview; the confirm sends it back. */
  linksVersion: number
  /** The Manila date on the server, for tenure. */
  today: string
  /** null when there is nothing to link (already linked, or the employee has left). */
  details: LinkDetails | null
  /** The profile_form_submitted_at this preview read; the confirm sends this one. */
  submittedAt: string | null
  employee: { id: string; full_name: string | null }
  /** The account's self-reported name from /profile-setup (not verified). */
  selfReportedName: string | null
  /** The name on the account, set only when the sign-up typed no name: the one the name comparison then used. */
  accountName?: string
  outcome: LinkOutcome
  /** Set when the account's typed number differs from the one on the employee's record (a link would then offer to replace it); else null. */
  contactUpdate: ContactUpdate | null
  /** The one old login the link may also turn off (#603), a row of `details.logins`; null = no such offer. */
  replaceLogin: { accountId: string; usedRecently: boolean } | null
  /** Why a login of theirs that is on gets no offer; null when there is nothing to say. */
  replaceOffReason: string | null
}

// Read-only twin of linkEmployeeByGuardCode: the same readLinkDecision, nothing is
// written. The confirmation dialog shows this before the admin confirms.
export async function previewLinkByGuardCode(
  userId: string,
  guardCode: string,
  expectedEmployeeId?: string,
  matchedByName = false,
  queueMode = false,
): Promise<{ ok: true; data: LinkPreview } | { error: string }> {
  const decision = await readLinkDecision(userId, guardCode.trim(), expectedEmployeeId, matchedByName, queueMode)
  if ('error' in decision) return decision
  const { emp, prof, outcome, canEditHr } = decision
  // The employee's number is read only for a link that would proceed and an account that typed one. Every admin gets the verdict; only one who
  // may edit contact numbers gets the two numbers (contactUpdate). contact_number is closed to `authenticated`: the same gate as the link's read.
  const empContactNumber = outcome.kind === 'link' && prof.contact_number
    ? (await loadOneEmployeePii(emp.id, ['contact_number'], 'authorizeUserEdit(userId) in readLinkDecision for previewLinkByGuardCode'))?.contact_number ?? null
    : null
  const contactUpdate = outcome.kind === 'link' && canEditHr ? contactNumberUpdate(prof.contact_number, empContactNumber) : null
  const detachment = Array.isArray(emp.detachments) ? emp.detachments[0] : emp.detachments
  const selfReportedName = [prof.first_name, prof.middle_name, prof.last_name, prof.suffix]
    .map((p) => (p ?? '').trim()).filter(Boolean).join(' ') || null
  // A sign-up that typed no name is compared by the name on the account, as the suggestion on the list was.
  const accountName = !selfReportedName && !prof.profile_form_submitted_at ? prof.full_name?.trim() || undefined : undefined
  const details: LinkDetails | null = outcome.kind === 'link'
    ? {
        guardCode: emp.guard_code,
        status: emp.status,
        detachmentName: detachment?.name ?? null,
        startDate: emp.start_date ?? null,
        name: compareNames(accountName ?? { ...prof, full_name: null }, emp),
        contact: comparePhones(prof.contact_number, empContactNumber),
        logins: await readExistingLogins(emp, userId),
      }
    : null
  const today = todayPHT()
  const offer = await readReplaceOffer(decision, userId, queueMode)
  return {
    ok: true,
    data: {
      employee: { id: emp.id, full_name: emp.full_name }, selfReportedName, ...(accountName ? { accountName } : {}), outcome, contactUpdate, submittedAt: prof.profile_form_submitted_at ?? null,
      linksVersion: emp.links_version, today, details,
      replaceLogin: offer.old ? { accountId: offer.old.id, usedRecently: usedInLastWeek(offer.old.lastSeenAt, today) } : null,
      replaceOffReason: offer.offReason,
    },
  }
}


// Deletes a PENDING signup: the auth.users row (the profiles row cascades) and nothing
// else. delete_pending_account does it in one locked transaction and refuses an account
// that is linked to any employee or active — those are working logins; use Reset
// (resetProfileSetup below), which keeps the auth account. The action only gates and
// reports; it never writes per table.
const DELETE_BLOCKED_TEXT = 'The database blocked the delete — records elsewhere in the app (movements, audit history) still name this account.'
const DELETE_REFUSED_TEXT = 'This account is linked to an employee or is not a pending signup, so it cannot be deleted. Use "Delete — force re-submit" to reset its profile setup instead.'
const DELETE_FAILED_TEXT = "Couldn't delete the account. Try again, or refresh the page."

// expectFormSubmittedAt is the profile-setup stamp the admin SAW when choosing the account: NULL for a single Delete (the UI offers it only
// for an unsubmitted signup) and for a Pending-section row, the shown stamp for an Unlinked-section row (that section deliberately
// bulk-deletes submitted-but-unlinked pending signups). A form submitted after the admin looked no longer matches, so the database step
// answers `changed` and deletes nothing.
async function deletePendingAccount(userId: string, expectFormSubmittedAt: string | null): Promise<{ error?: string }> {
  let auth: UserEditAuth
  try {
    auth = await authorizeUserEdit(userId)
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Forbidden' }
  }
  if (!hasAdminClient()) {
    return { error: 'Service-role key not configured on this environment.' }
  }

  // A missing profile is NOT an error here: the function answers not_found when neither row exists
  // (a retry of a real deletion is success) and inconsistent when only the auth row is left.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: res, error } = await (createAdminClient() as any).rpc('delete_pending_account', {
    p_actor_id: auth.actorId,
    p_user_id: userId,
    p_expect_roles: auth.targetRoles,
    p_expect_status: auth.targetStatus,
    p_expect_form_submitted_at: expectFormSubmittedAt,
  })
  if (error) return { error: error.code === '40P01' ? RETRY_TEXT : DELETE_FAILED_TEXT }

  const result = (res ?? {}) as { status?: string; email?: string | null }
  switch (result.status) {
    case 'ok':
      void logAuditEvent({
        action:       AUDIT_ACTIONS.user.account.delete,
        resourceType: 'profile',
        resourceId:   userId,
        metadata:     { email: result.email ?? null },
      }).catch(() => {})
      // No revalidatePath: every caller router.refresh()es on success (one render per click).
      return {}
    case 'not_found':
      return {}
    case 'refused_linked':
    case 'refused_active':
      return { error: DELETE_REFUSED_TEXT }
    case 'changed':
      return { error: 'This account changed while you were deleting it. Refresh the page and try again.' }
    case 'forbidden':
      return { error: 'You no longer have permission to delete this account.' }
    case 'inconsistent':
      return { error: 'This login has no profile record, so it was not deleted.' }
    case 'blocked':
      return { error: DELETE_BLOCKED_TEXT }
    default:
      return { error: DELETE_FAILED_TEXT }
  }
}

export async function deleteUserAccount(userId: string): Promise<{ error?: string }> {
  return deletePendingAccount(userId, null)
}

// Wipes the user's profile-setup answers and any employee links so the next
// sign-in routes them through /profile-setup again. Used when an admin
// discovers a profile has the wrong guard code / name / contact info and
// wants the guard to redo the form rather than editing it themselves.
//
// The auth.users row is NOT deleted — that would force a full re-sign-up
// (Google OAuth handshake again) and lose audit history. Resetting the
// profile is reversible if needed.
//
// ONE locked database step (reset_profile_setup, #2500): the action gates and computes the roles from the gate's read
// (RBAC roles are preserved, operational roles become guard: withPreservedRbacRoles); the step re-checks that snapshot under
// the account's row lock, then unlinks every employee and resets the profile in the same transaction. Fixed texts only (h14).
const RESET_FAILED_TEXT = "Couldn't reset the account. Try again, or refresh the page."
const RESET_GONE_TEXT = 'This account no longer exists. Refresh the page.'

export async function resetProfileSetup(userId: string): Promise<{ error?: string }> {
  let auth: UserEditAuth
  try {
    auth = await authorizeUserEdit(userId)
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Forbidden' }
  }
  if (!auth.targetFound || !auth.targetRoles || !auth.targetStatus) return { error: RESET_GONE_TEXT }
  if (!hasAdminClient()) {
    return { error: 'Service-role key not configured on this environment.' }
  }

  // Reset sets the account back to 'pending' (roles kept): refuse it for the last ACTIVE Super Admin, before anything is cleared.
  // Read from the gate's snapshot (the locked step re-checks that snapshot, so a change since is refused as 'changed').
  const guardRefusal = await lastActiveSuperAdminRefusal({ data: { roles: auth.targetRoles, status: auth.targetStatus }, error: null })
  if (guardRefusal) return { error: guardRefusal }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: res, error } = await (createAdminClient() as any).rpc('reset_profile_setup', {
    p_actor_id:      auth.actorId,
    p_user_id:       userId,
    p_expect_roles:  auth.targetRoles,
    p_expect_status: auth.targetStatus,
    p_new_roles:     withPreservedRbacRoles(auth.targetRoles as UserRole[], ['guard']),
  })
  if (error) return { error: error.code === '40P01' ? RETRY_TEXT : RESET_FAILED_TEXT }

  switch ((res ?? {}).status as string | undefined) {
    case 'ok':
      void logAuditEvent({
        action:       AUDIT_ACTIONS.user.profile.reset,
        resourceType: 'profile',
        resourceId:   userId,
      }).catch(() => {})
      // No revalidatePath: every caller router.refresh()es on success (one render per click).
      return {}
    case 'changed':
      return { error: 'This account changed while you were resetting it. Refresh the page and try again.' }
    case 'forbidden':
      return { error: 'You no longer have permission to reset this account.' }
    case 'not_found':
      return { error: RESET_GONE_TEXT }
    default:
      return { error: RESET_FAILED_TEXT }
  }
}

// Per-user audit peek: the management events recorded against this account
// (role grant/revoke, link/unlink, profile reset). audit_log is service-role
// only, so read through the admin client. The timestamp is pre-formatted in
// PHT here so the client just displays a string — no toLocale* on a raw
// timestamp in a client component (hydration-safe).
export type UserAuditEntry = {
  id: string
  action: string
  actorEmail: string | null
  actorRole: string | null
  fmtTime: string
  metadata: Record<string, unknown> | null
}

export async function getUserAuditLog(userId: string): Promise<UserAuditEntry[]> {
  await requireAdmin()
  if (!hasAdminClient()) return []
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (admin as any)
    .from('audit_log')
    .select('id, action, actor_email, actor_role, created_at, metadata')
    .eq('resource_type', 'profile')
    .eq('resource_id', userId)
    .order('created_at', { ascending: false })
    .limit(20)
  return ((data ?? []) as Array<{
    id: string; action: string; actor_email: string | null; actor_role: string | null
    created_at: string; metadata: Record<string, unknown> | null
  }>).map((r) => ({
    id: r.id,
    action: r.action,
    actorEmail: r.actor_email ?? null,
    actorRole: r.actor_role ?? null,
    fmtTime: formatPhtDateTime(new Date(r.created_at), 'medium'),
    metadata: r.metadata ?? null,
  }))
}

// ── Bulk actions ──────────────────────────────────────────────────────────
// Both loop the single-row actions above and aggregate, rather than rolling
// fresh SQL — so every per-target guard still applies: requireUserEditPermission
// (a regular admin can't touch a privileged account), the audit write, and the
// withPreservedRbacRoles role-preservation. None of them revalidate (BulkActionBar
// router.refresh()es once after the whole batch).

export type BulkResult = {
  ok: number
  skipped: number
  failed: number
  // Distinct error messages, for a legible toast.
  errors: string[]
}

// Delete the selected PENDING signups (Pending / Unlinked sections).
// Each call goes through deleteUserAccount (delete_pending_account), which needs the
// service-role admin client — if that key is absent every row fails with the same
// message, which the aggregated toast surfaces as "0 deleted, N failed". A linked or
// active account is refused per row (counted as failed, with the refusal text).
// Server-side ceiling on one bulk account operation. Matches the 200 used by
// every peer bulk cap (BULK_CAP in lib/uir/bulk.ts, BULK_MOVEMENT_CAP in
// lib/employees/bulk-movements.ts, REASSIGN_CAP in lib/reports/reassign.ts).
// These loops take a client-supplied array. The UI only ever passes on-screen
// checkbox selections, but a server action is its own entry point — and
// bulkDeleteAccounts deletes an auth login (irreversibly) once per id.
const BULK_USER_CAP = 200

function overUserCap(userIds: string[]): BulkResult | null {
  if (userIds.length <= BULK_USER_CAP) return null
  return {
    ok: 0,
    skipped: 0,
    failed: userIds.length,
    errors: [`Too many selected (${userIds.length}). Act on at most ${BULK_USER_CAP} accounts at a time.`],
  }
}

// Each selected row carries the profile-setup stamp the admin saw on it (see deletePendingAccount).
export type BulkDeleteRow = { id: string; formSubmittedAt: string | null }

export async function bulkDeleteAccounts(rows: BulkDeleteRow[]): Promise<BulkResult> {
  await requireAdmin()
  const capped = overUserCap(rows.map((r) => r.id))
  if (capped) return capped
  let ok = 0
  const errors: string[] = []
  for (const { id, formSubmittedAt } of rows) {
    const res = await deletePendingAccount(id, typeof formSubmittedAt === 'string' ? formSubmittedAt : null)
    if (res.error) errors.push(res.error)
    else ok++
  }
  return { ok, skipped: 0, failed: errors.length, errors: Array.from(new Set(errors)) }
}

// Add one operational role to the selected accounts (Admin / Linked sections).
// Additive — never strips existing roles. Already-has-the-role rows are skipped,
// not errored. RBAC family is preserved by updateUserRoles itself.
export async function bulkAssignRole(userIds: string[], role: UserRole): Promise<BulkResult> {
  await requireAdmin()
  const capped = overUserCap(userIds)
  if (capped) return capped
  if (!OPERATIONAL.has(role)) {
    return { ok: 0, skipped: 0, failed: userIds.length, errors: ['Only operational roles can be bulk-assigned.'] }
  }
  const supabase = await createClient()
  let ok = 0
  let skipped = 0
  const errors: string[] = []
  for (const id of userIds) {
    try {
      const { data } = await supabase
        // profile-roles-ok: the TARGET user's stored roles (diff, preserved RBAC bits, role merge), not the caller's gate (kept on purpose, #2230)
        .from('profiles').select('roles').eq('id', id).maybeSingle<{ roles: UserRole[] | null }>()
      const prev = data?.roles ?? []
      const opRoles = prev.filter((r) => OPERATIONAL.has(r))
      if (opRoles.includes(role)) { skipped++; continue }
      // updateUserRoles narrows to operational + preserves RBAC + audits + gates
      // per-target. Throws on a forbidden target → caught + aggregated below.
      const res = await updateUserRoles(id, [...opRoles, role], opRoles)
      if (res.error) errors.push(res.error)
      else ok++
    } catch (e) {
      errors.push(e instanceof Error ? e.message : 'Failed to assign role')
    }
  }
  return { ok, skipped, failed: errors.length, errors: Array.from(new Set(errors)) }
}

export async function unlinkEmployee(userId: string): Promise<{ error?: string }> {
  try {
    await requireUserEditPermission(userId)
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Forbidden' }
  }
  const supabase = await createClient()

  // Snapshot BEFORE we clear anything, so the audit row records exactly which
  // employee(s) this account was detached from and the prior role/status — the
  // blind UPDATEs below otherwise leave no trace of what was unlinked, which
  // makes the op non-reversible and the per-user audit peek useless.
  const prevRead = await supabase
    .from('profiles').select('roles, status').eq('id', userId)
    .maybeSingle<{ roles: UserRole[] | null; status: string | null }>()
  const prevProf = prevRead.data
  const prevRoles = prevProf?.roles ?? []

  // Unlinking sets the account back to 'pending' (RBAC roles kept): refuse it for the last ACTIVE Super Admin, before anything is cleared.
  const prevRefusal = await lastActiveSuperAdminRefusal(prevRead)
  if (prevRefusal) return { error: prevRefusal }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: primaryEmp } = await (supabase as any)
    .from('employees')
    .select('id, guard_code, full_name')
    .eq('user_id', userId)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: aliasEmps } = await (supabase as any)
    .from('employees')
    .select('id, guard_code, full_name, linked_user_ids')
    .contains('linked_user_ids', [userId])

  type DetachedEmp = { id: string; guard_code: string | null; full_name: string | null }
  const detachedById = new Map<string, DetachedEmp>()
  for (const row of (primaryEmp ?? []) as DetachedEmp[]) detachedById.set(row.id, row)
  for (const row of (aliasEmps ?? []) as Array<DetachedEmp & { linked_user_ids: string[] | null }>) {
    detachedById.set(row.id, { id: row.id, guard_code: row.guard_code, full_name: row.full_name })
  }
  const detachedEmployees = [...detachedById.values()]

  // Clear from primary slot wherever this user is the user_id.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any)
    .from('employees')
    .update({ user_id: null })
    .eq('user_id', userId)
  if (error) return { error: error.message }

  // Also remove from linked_user_ids on any employees that had this user as
  // an alias (second Google account). Without this, the multi-link path
  // would leave dangling references after an unlink.
  for (const row of (aliasEmps ?? []) as Array<{ id: string; linked_user_ids: string[] | null }>) {
    const next = (row.linked_user_ids ?? []).filter((u) => u !== userId)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: aliasErr } = await (supabase as any)
      .from('employees')
      .update({ linked_user_ids: next })
      .eq('id', row.id)
    if (aliasErr) return { error: aliasErr.message }
  }

  // Unlinking drops operational privileges (account falls back to pending),
  // but RBAC-family roles (super_admin / department_manager / 'admin') are
  // granted independently of the employee link via Admin Classifications —
  // preserve them or an unlink could lock an admin (incl. the owner) out of
  // their own console, unrecoverable via this UI. See withPreservedRbacRoles.
  const nextRoles = withPreservedRbacRoles(prevRoles, ['guard'])
  const { error: profErr } = await supabase
    .from('profiles')
    .update({ status: 'pending', roles: nextRoles })
    .eq('id', userId)
  if (profErr) return { error: profErr.message }

  void logAuditEvent({
    action: AUDIT_ACTIONS.user.employee.unlink,
    resourceType: 'profile',
    resourceId: userId,
    metadata: {
      detached_employees: detachedEmployees,
      before_roles:  prevRoles,
      after_roles:   nextRoles,
      before_status: prevProf?.status ?? null,
      after_status:  'pending',
    },
  }).catch(() => {})

  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return {}
}

// Bulk-promote the selected accounts to admin (Department Manager — the standard
// admin tier). Reuses setUserAdminRoles per row, which merges the role, sets
// admin_classifications, and flips status to 'active' (office staff need no
// guard code). Owner-only. Already-admin rows are skipped, not errored.
export async function bulkPromoteToAdmin(userIds: string[]): Promise<BulkResult> {
  const { getAdminAccess } = await import('@/lib/admin-rbac/access')
  const { setUserAdminRoles } = await import(
    '@/app/dashboard/admin/settings/admin-classifications/actions'
  )
  const access = await getAdminAccess()
  if (!access?.isSuperAdmin) {
    return { ok: 0, skipped: 0, failed: userIds.length, errors: ['Only the Owner can promote accounts to admin.'] }
  }
  const capped = overUserCap(userIds)
  if (capped) return capped

  const supabase = await createClient()
  let ok = 0
  let skipped = 0
  const errors: string[] = []
  for (const id of userIds) {
    try {
      const { data } = await supabase
        // profile-roles-ok: the TARGET user's stored roles (diff, preserved RBAC bits, role merge), not the caller's gate (kept on purpose, #2230)
        .from('profiles').select('roles').eq('id', id).maybeSingle<{ roles: UserRole[] | null }>()
      const roles = data?.roles ?? []
      if (isAdminRole(roles)) {
        skipped++
        continue
      }
      // The bulk dialog (BulkActionBar) tells the owner these accounts get activated: that is the confirmation.
      const res = await setUserAdminRoles(id, { superAdmin: false, departmentManager: true, classifications: [], confirmActivation: true })
      if (res.ok) ok++
      else errors.push(res.error)
    } catch (e) {
      errors.push(e instanceof Error ? e.message : 'Failed to promote account')
    }
  }
  return { ok, skipped, failed: errors.length, errors: Array.from(new Set(errors)) }
}
