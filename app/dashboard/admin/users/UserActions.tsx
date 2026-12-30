'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import {
  updateUserRoles,
  unlinkEmployee,
  resetProfileSetup,
  deleteUserAccount,
} from './actions'
import { setUserAdminRoles } from '@/app/dashboard/admin/settings/admin-classifications/actions'
import {
  isDepartmentlessAdmin, mergeAdminRoles, DEPARTMENTLESS_ADMIN_MESSAGE,
} from '@/app/dashboard/admin/settings/admin-classifications/actions-pure'
import { ASSIGNABLE_DEPARTMENTS, classificationLabel, type AdminClassification } from '@/lib/admin-rbac/sections'
import { useFocusTrap } from '@/lib/use-focus-trap'
import UserAuditPeek from './UserAuditPeek'
import LinkAccountConfirmDialog from './LinkAccountConfirmDialog'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import type { UserRole } from '@/types/auth'
import type { UserRowProfile } from './UsersSection'
import { ROLES, getRoleLabel, hasSuperAdminRole, isPrivilegedProfile } from '@/lib/roles'
import {
  Sheet,
  SheetTrigger,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetFooter,
  SheetClose,
} from '@/components/ui/sheet'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

interface LinkedEmployeeInfo {
  id: string
  guard_code: string | null
  full_name: string | null
  employee_type: string
}

interface UserActionsProps {
  profile: UserRowProfile
  linkedEmployee: LinkedEmployeeInfo | null
  isSuperAdmin: boolean
  /** The viewer can open the HR employee profile: only then does the link toast offer "Open employee" (the destination redirects anyone else to the dashboard). */
  canOpenEmployees?: boolean
  /** Every employee the login is linked to: the "View employee edit history" links (shown only when `canOpenEmployees`). */
  linkedEmployees?: Array<{ id: string; name: string | null }>
}

export default function UserActions({ profile, linkedEmployee, isSuperAdmin, canOpenEmployees = false, linkedEmployees = [] }: UserActionsProps) {
  const safeRefresh = useSafeRefresh()
  const [isPending, startTransition] = useTransition()
  // updateUserRoles writes the WHOLE list it is sent, and an unreachable probe leaves the old props on screen: after an ok save the next toggle starts from
  // the list the server confirmed (valid only while the props still hold the list it was built on; fresh props drop it).
  const [confirmed, setConfirmed] = useState<{ base: string; roles: UserRole[] } | null>(null)
  // Fresh data (props that differ from the list the override was built on) retires it for good: it must never revive when the props later return to that list.
  if (confirmed && confirmed.base !== profile.roles.join(',')) setConfirmed(null)
  const currentRoles = confirmed && confirmed.base === profile.roles.join(',') ? confirmed.roles : profile.roles
  const [guardCode, setGuardCode] = useState(profile.guard_code_input ?? '')
  const [linkError, setLinkError] = useState<string | null>(null)
  // The typed code the shared link confirmation is open for (null = closed). Typing a new code and pressing Link opens a fresh preview.
  const [linkDialogCode, setLinkDialogCode] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<{ label: string; run: () => Promise<void> | void } | null>(null)

  // Permissions: regular admins cannot edit admin or super-admin accounts.
  // Super Admin can edit anyone (including self / fellow admins).
  const targetIsPrivileged = isPrivilegedProfile({ roles: profile.roles })
  const targetIsSuperAdmin = hasSuperAdminRole(profile.roles)
  const canEdit = isSuperAdmin || !targetIsPrivileged
  // Privileged-account edits require an explicit confirmation prompt.
  const requiresConfirmation = targetIsPrivileged

  // A REJECTED action (network drop, deploy) may have landed: fixed sentence (never the caught text), breadcrumb, one probed repaint (h34), awaited
  // inside the transition that locks the controls. `show` is the existing error surface of the handler (the link error line, or a toast).
  async function rejected(e: unknown, crumb: string, verb: string, done: string, show: (m: string) => void) {
    addBreadcrumbLazy('action.rejected', `admin-users:${crumb}`)
    show(actionFailureText(e, maybeDoneText(verb, done)))
    if (!isSignedOutRejection(e)) await safeRefresh()
  }

  function withConfirmation(label: string, run: () => Promise<void> | void) {
    if (requiresConfirmation) {
      setPendingAction({ label, run })
    } else {
      const result = run()
      if (result instanceof Promise) result.catch(() => undefined)
    }
  }

  // updateUserRoles refuses an empty operational list, so the last ticked role stays ticked: on an unlinked account until the employee link replaces it, on a linked one until another role is ticked.
  const lastRoleLocked = ROLES.filter((r) => currentRoles.includes(r)).length === 1

  function handleRoleToggle(role: UserRole) {
    if (!canEdit) return
    if (!linkedEmployee && !currentRoles.includes(role)) return // linking recomputes every role from the employee, so an added role on an unlinked account would be wiped
    if (lastRoleLocked && currentRoles.includes(role)) return
    const next = currentRoles.includes(role)
      ? currentRoles.filter((r) => r !== role)
      : [...currentRoles, role]
    const verb = currentRoles.includes(role) ? 'remove' : 'add'
    withConfirmation(`${verb} the “${getRoleLabel(role)}” role`, () => {
      startTransition(async () => {
        try {
          const res = await updateUserRoles(profile.id, next, currentRoles)
          noteServerReached() // the repaint below covers an owed refresh
          if (res.error) {
            // Refused: the screen was stale. Keep no override (the props are known wrong) and reload the fresh list.
            setConfirmed(null)
            toast.error(res.error)
          } else {
            setConfirmed({ base: profile.roles.join(','), roles: next })
          }
          await safeRefresh({ startTransition }) // awaited: the controls stay locked until the rows land
        } catch (e) {
          if (isNextRedirect(e)) return
          await rejected(e, 'update-roles', 'Role change', 'saved', (m) => toast.error(m))
        }
      })
    })
  }

  // Link goes through the shared confirmation (preview of the roles the link grants, then confirm) for EVERY target, privileged or not: the
  // dialog is the confirmation, so there is no second prompt. Its errors land on the inline link-error line below.
  function handleLink() {
    if (!canEdit) return
    setLinkError(null)
    const code = guardCode.trim()
    if (!code) {
      setLinkError('Enter a guard code.')
      return
    }
    setLinkDialogCode(code)
  }

  function handleUnlink() {
    if (!canEdit) return
    setLinkError(null)
    withConfirmation('unlink this employee record', () => {
      startTransition(async () => {
        try {
          const res = await unlinkEmployee(profile.id)
          const owed = noteServerReached()
          if (res.error) {
            setLinkError(res.error)
            if (owed) await safeRefresh()
          } else await safeRefresh({ startTransition }) // awaited: the controls stay locked until the rows land
        } catch (e) {
          if (isNextRedirect(e)) return
          await rejected(e, 'unlink-employee', 'Unlink', 'unlinked', setLinkError)
        }
      })
    })
  }

  // Pending profiles signed up via Google but never filled out the
  // profile-setup form, so there's no data worth preserving. For those,
  // the destructive button removes the auth account entirely. For all
  // other (already-set-up) profiles, the same button label is "Delete
  // — force re-submit" and runs resetProfileSetup, preserving the auth
  // account so the user keeps their Google session and can redo the
  // setup form on next sign-in.
  // A hand-linked, active or inactive account also lacks the submitted-form stamp but is not a pending signup: it gets the reset path, never the permanent delete (deleteUserAccount refuses it server-side too).
  const isPendingProfile = !profile.profile_form_submitted_at && !linkedEmployee && profile.status === 'pending'

  const [confirmReset, setConfirmReset] = useState(false)

  // Focus traps for the two hand-rolled confirmation overlays. Both calls run
  // unconditionally at the top level (hooks rules); each is gated by its own
  // open boolean.
  const confirmResetRef = useRef<HTMLDivElement>(null)
  const pendingActionRef = useRef<HTMLDivElement>(null)
  useFocusTrap(confirmReset, confirmResetRef)
  useFocusTrap(!!pendingAction, pendingActionRef)

  function handleResetProfile() {
    if (!canEdit) return
    setLinkError(null)
    setConfirmReset(true)
  }
  function runResetProfile() {
    setConfirmReset(false)
    startTransition(async () => {
      try {
        const res = isPendingProfile
          ? await deleteUserAccount(profile.id)
          : await resetProfileSetup(profile.id)
        const owed = noteServerReached()
        if (res.error) {
          setLinkError(res.error)
          if (owed) await safeRefresh()
        } else await safeRefresh({ startTransition }) // awaited: the controls stay locked until the rows land
      } catch (e) {
        if (isNextRedirect(e)) return
        await rejected(e, 'reset-profile', isPendingProfile ? 'Delete' : 'Reset', isPendingProfile ? 'deleted' : 'reset', setLinkError)
      }
    })
  }

  function confirmPending() {
    if (!pendingAction) return
    const { run } = pendingAction
    setPendingAction(null)
    const result = run()
    if (result instanceof Promise) result.catch(() => undefined)
  }

  const subtitle = linkedEmployee
    ? `Linked to ${linkedEmployee.full_name ?? '—'}${linkedEmployee.guard_code ? ` (${linkedEmployee.guard_code})` : ''}`
    : 'Not linked to an employees record yet.'

  return (
    <Sheet>
      <SheetTrigger asChild>
        <button
          type="button"
          className={cn(TAP_MD, 'text-xs px-3 py-1.5 bg-white border border-gray-300 text-gray-700 rounded-md hover:bg-gray-50 hover:border-gray-400 disabled:opacity-50')}
        >
          Manage
        </button>
      </SheetTrigger>

      <SheetContent side="right" className="sm:max-w-md w-full overflow-y-auto">
        <SheetHeader>
          <div className="flex items-center gap-2 flex-wrap">
            <SheetTitle className="truncate">{profile.email}</SheetTitle>
            {targetIsSuperAdmin ? (
              <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-purple-100 text-purple-800 border border-purple-200">
                Super Admin
              </span>
            ) : profile.roles.includes('admin') ? ( // admin-literal-ok: shows the admin role bit itself (owner ruling 2026-10-08, group F)
              <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-red-100 text-red-800 border border-red-200">
                Admin
              </span>
            ) : null}
          </div>
          <SheetDescription>{subtitle}</SheetDescription>
        </SheetHeader>

        {!canEdit && (
          <div className="mx-4 mt-3 rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900">
            You are viewing this account in read-only mode. Only the Super Admin can edit
            admin or Super Admin accounts.
          </div>
        )}

        <div className="px-4 space-y-6">
          {/* Roles */}
          <section>
            <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-2">
              Roles
            </h3>
            {!linkedEmployee && (
              <p className="text-xs text-gray-500 mb-2">
                Roles come from the employee record. Link this account below; linking sets the role from the employee&apos;s position. To give a different role later, use Change role on the employee profile.
                {lastRoleLocked && ' The only role cannot be cleared here: an account needs at least one, so linking replaces it.'}
              </p>
            )}
            {linkedEmployee && lastRoleLocked && (
              <p className="text-xs text-muted-foreground mb-2">
                The only role cannot be cleared here: an account needs at least one.
              </p>
            )}
            <div className="space-y-1">
              {ROLES.map((role) => {
                const checked = currentRoles.includes(role)
                const addBlocked = !linkedEmployee && !checked // unlinked: only a stale role can be cleared, none added
                const roleEditable = canEdit && !addBlocked && !(lastRoleLocked && checked)
                return (
                  <label
                    key={role}
                    className={cn(TAP_MD, `flex items-center gap-3 px-3 py-2 rounded-md transition-colors border ${
                      checked
                        ? 'bg-blue-50 border-blue-200 text-blue-800'
                        : 'bg-white border-gray-200 text-gray-700'
                    } ${
                      roleEditable ? 'cursor-pointer hover:bg-gray-50' : 'cursor-not-allowed opacity-60'
                    } ${isPending ? 'opacity-50 cursor-wait' : ''}`)}
                  >
                    {/* tap-ok: wrapping <label> above carries TAP_MD — a native checkbox is a replaced element and generates no ::before for a slop */}
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => handleRoleToggle(role)}
                      disabled={isPending || !roleEditable}
                      className="w-4 h-4 text-blue-600 rounded border-gray-300"
                    />
                    <span className="text-sm font-medium">{getRoleLabel(role)}</span>
                  </label>
                )
              })}
            </div>
          </section>

          {/* Admin access — office staff have no guard code, so this is how
              they get into the app: granting an admin role activates the
              account directly (no employee link required). Owner-only, mirrors
              the Admin Classifications matrix. */}
          {isSuperAdmin && <AdminAccessSection profile={profile} />}

          {/* Link / Unlink */}
          <section>
            <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-2">
              Employee link
            </h3>
            {linkedEmployee ? (
              <div className="space-y-2">
                <div className="text-sm bg-gray-50 border border-gray-200 rounded-md px-3 py-2">
                  <p className="text-gray-900 font-medium">{linkedEmployee.full_name ?? '—'}</p>
                  <p className="text-xs text-gray-500 mt-0.5">
                    {linkedEmployee.guard_code ?? 'no guard code'} · {linkedEmployee.employee_type}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleUnlink}
                  disabled={isPending || !canEdit}
                  className={cn(TAP_MD, 'w-full text-sm px-3 py-2 bg-white border border-red-300 text-red-700 rounded-md hover:bg-red-50 disabled:opacity-50 disabled:cursor-not-allowed')}
                >
                  Unlink employee record
                </button>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex items-stretch gap-2">
                  <input
                    type="text"
                    inputMode="text"
                    autoCapitalize="characters"
                    placeholder="Guard code"
                    value={guardCode}
                    onChange={(e) => setGuardCode(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') { e.preventDefault(); handleLink() }
                    }}
                    disabled={isPending || !canEdit}
                    className={cn(TAP_MD, 'flex-1 min-w-0 text-base md:text-sm border border-gray-300 rounded-md px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50 disabled:cursor-not-allowed')}
                  />
                  <button
                    type="button"
                    onClick={handleLink}
                    disabled={isPending || !canEdit}
                    className={cn(TAP_MD, 'text-sm px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed')}
                  >
                    Link
                  </button>
                </div>
                <p className="text-xs text-gray-500">
                  {isPendingProfile
                    ? 'Awaiting profile setup. Link by a verified roster code from the employees list.'
                    : 'Enter the guard code from the employees roster to link this user.'}
                </p>
              </div>
            )}

            {linkError && (
              <p className="text-xs text-red-700 mt-2">{linkError}</p>
            )}
          </section>

          {/* Audit peek — who linked / changed roles / unlinked this account. */}
          {/* canOpenEmployees = admin tier + the Human Resources section = the edit-history audience (this page is admin-gated); the server re-checks. */}
          <UserAuditPeek userId={profile.id} canViewEditHistory={canOpenEmployees} linkedEmployees={linkedEmployees} />
        </div>

        <SheetFooter>
          <div className="w-full space-y-2">
            <button
              type="button"
              onClick={handleResetProfile}
              disabled={isPending || !canEdit}
              className={cn(TAP_MD, 'w-full text-sm px-4 py-2 bg-white border border-red-300 text-red-700 rounded-md hover:bg-red-50 disabled:opacity-50 disabled:cursor-not-allowed')}
              title={isPendingProfile
                ? 'Delete this account entirely. The auth.users row and any links go away. They\'ll need to sign in again from scratch.'
                : 'Wipe this user\'s profile-setup answers + any employee links. They\'ll have to redo the profile-setup form the next time they sign in.'}
            >
              {isPendingProfile ? '× Delete account' : '× Delete — force re-submit'}
            </button>
            <SheetClose asChild>
              <button
                type="button"
                className={cn(TAP_MD, 'w-full text-sm px-4 py-2 bg-gray-100 text-gray-700 rounded-md hover:bg-gray-200')}
              >
                Done
              </button>
            </SheetClose>
          </div>
        </SheetFooter>

        {/* Reset-profile confirmation. Always shows (not just for privileged
            accounts) because the action wipes the user's profile-setup
            answers and any employee links — irreversible by Undo alone. */}
        {confirmReset && (
          <div
            ref={confirmResetRef}
            role="dialog"
            aria-modal="true"
            // tap-ok: full-screen backdrop — the card inside is the real target
            className="absolute inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-4"
            onClick={() => setConfirmReset(false)}
          >
            <div
              className="w-full max-w-sm bg-white rounded-xl shadow-xl border border-gray-200 p-5"
              onClick={(e) => e.stopPropagation()}
            >
              <h4 className="text-sm font-semibold text-gray-900">
                {isPendingProfile ? 'Delete account?' : 'Delete profile-setup data?'}
              </h4>
              <p className="mt-2 text-sm text-gray-600">
                {isPendingProfile ? (
                  <>
                    This <span className="font-medium text-gray-900">permanently deletes</span>{' '}
                    the auth account for{' '}
                    <span className="font-medium text-gray-900">{profile.email}</span>.
                    They haven&rsquo;t filled out the profile-setup form, so no data is lost — but
                    they&rsquo;ll have to sign in via Google again from scratch if they come back.
                  </>
                ) : (
                  <>
                    This wipes <span className="font-medium text-gray-900">{profile.email}</span>&rsquo;s
                    profile-setup answers (guard code, name, contact) and any employee links.
                    Next time they sign in, they&rsquo;ll be sent back to the profile-setup form.
                    The auth account itself stays — they don&rsquo;t lose access, just the data.
                  </>
                )}
              </p>
              <div className="mt-4 flex flex-col-reverse sm:flex-row gap-2 sm:justify-end">
                <button
                  type="button"
                  onClick={() => setConfirmReset(false)}
                  className={cn(TAP_MD, 'text-sm px-4 py-2 bg-white border border-gray-300 text-gray-700 rounded-md hover:bg-gray-50')}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={runResetProfile}
                  className={cn(TAP_MD, 'text-sm px-4 py-2 bg-red-600 text-white rounded-md hover:bg-red-700 font-medium')}
                >
                  {isPendingProfile ? 'Delete account' : 'Delete & force re-submit'}
                </button>
              </div>
            </div>
          </div>
        )}

        {linkDialogCode !== null && (
          <LinkAccountConfirmDialog
            open
            onOpenChange={(o) => { if (!o) setLinkDialogCode(null) }}
            userId={profile.id}
            email={profile.email}
            code={linkDialogCode}
            claimedCode={profile.guard_code_input}
            submittedAt={profile.profile_form_submitted_at ?? null}
            warning={requiresConfirmation
              ? (targetIsSuperAdmin ? 'This is the Super Admin account.' : 'This is an admin account with elevated access.')
              : undefined}
            onError={setLinkError}
            onLinked={() => setGuardCode('')}
            showOpenEmployee={canOpenEmployees}
            isSuperAdmin={isSuperAdmin}
          />
        )}

        {/* Confirmation prompt overlay — appears when editing a privileged
            account so the Super Admin must explicitly confirm changes that
            affect another admin or themselves. */}
        {pendingAction && (
          <div
            ref={pendingActionRef}
            role="dialog"
            aria-modal="true"
            // tap-ok: full-screen backdrop — the card inside is the real target
            className="absolute inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-4"
            onClick={() => setPendingAction(null)}
          >
            <div
              className="w-full max-w-sm bg-white rounded-xl shadow-xl border border-gray-200 p-5"
              onClick={(e) => e.stopPropagation()}
            >
              <h4 className="text-sm font-semibold text-gray-900">Confirm change</h4>
              <p className="mt-2 text-sm text-gray-600">
                You&rsquo;re about to {pendingAction.label} for{' '}
                <span className="font-medium text-gray-900">{profile.email}</span>.
                {targetIsSuperAdmin
                  ? ' This is the Super Admin account.'
                  : ' This is an admin account with elevated access.'}
              </p>
              <div className="mt-4 flex flex-col-reverse sm:flex-row gap-2 sm:justify-end">
                <button
                  type="button"
                  onClick={() => setPendingAction(null)}
                  className={cn(TAP_MD, 'text-sm px-4 py-2 bg-white border border-gray-300 text-gray-700 rounded-md hover:bg-gray-50')}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={confirmPending}
                  className={cn(TAP_MD, 'text-sm px-4 py-2 bg-purple-600 text-white rounded-md hover:bg-purple-700 font-medium')}
                >
                  Confirm
                </button>
              </div>
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  )
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const sb = new Set(b)
  return a.every((x) => sb.has(x))
}

// Admin-access controls inside the Manage modal. Parity with the Admin
// Classifications matrix: three tiers (Admin → scoped by departments;
// Department Manager → all departments; Super Admin → full control) + per-dept
// classifications, surfaced here so a fresh office-staff Google account can be
// promoted to admin in one place — without a guard code. Saving calls the same
// `setUserAdminRoles` action, which also flips status to 'active' (see
// reconcileAccessStatus). Rendered only for the owner (gated by the caller on
// isSuperAdmin).
export function AdminAccessSection({ profile }: { profile: UserRowProfile }) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const [err, setErr] = useState<string | null>(null)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [confirmActivate, setConfirmActivate] = useState(false)

  // admin-literal-ok: edits/displays the admin role bit itself (owner ruling 2026-10-08, group F)
  const initAdmin = profile.roles.includes('admin')
  const initSuper = profile.roles.includes('super_admin')
  const initDept = profile.roles.includes('department_manager')
  const initClass = (profile.admin_classifications ?? []) as AdminClassification[]
  const isAdminNow = initAdmin || initSuper || initDept

  const [admin, setAdmin] = useState(initAdmin)
  const [superAdmin, setSuperAdmin] = useState(initSuper)
  const [departmentManager, setDepartmentManager] = useState(initDept)
  const [classifications, setClassifications] = useState<AdminClassification[]>(initClass)

  // Re-sync from props after a save + revalidate. Keyed on the serialized admin
  // fields so an unrelated parent re-render can't discard in-progress edits.
  useEffect(() => {
    setAdmin(initAdmin)
    setSuperAdmin(initSuper)
    setDepartmentManager(initDept)
    setClassifications(initClass)
    setConfirmRemove(false)
    setConfirmActivate(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initAdmin, initSuper, initDept, initClass.join(',')])

  // Tier hierarchy: removing Admin drops elevations; an elevation implies Admin.
  function changeAdmin(v: boolean) {
    setAdmin(v)
    if (!v) { setSuperAdmin(false); setDepartmentManager(false) }
  }
  function changeDepartmentManager(v: boolean) {
    setDepartmentManager(v)
    if (v) setAdmin(true)
  }
  function changeSuperAdmin(v: boolean) {
    setSuperAdmin(v)
    if (v) setAdmin(true)
  }

  const dirty =
    admin !== initAdmin ||
    superAdmin !== initSuper ||
    departmentManager !== initDept ||
    !sameSet(classifications, initClass)
  const willBeAdmin = admin || superAdmin || departmentManager
  // The server refuses this state too (setUserAdminRoles); saying so before
  // Save beats an error after it.
  const departmentless = isDepartmentlessAdmin(
    mergeAdminRoles([], { admin, superAdmin, departmentManager }),
    classifications,
  )

  function toggle(list: AdminClassification[], c: AdminClassification): AdminClassification[] {
    return list.includes(c) ? list.filter((x) => x !== c) : [...list, c]
  }

  function persist(next: {
    admin: boolean
    superAdmin: boolean
    departmentManager: boolean
    classifications: AdminClassification[]
  }, confirmActivation = false) {
    startTransition(async () => {
      setErr(null)
      // setUserAdminRoles writes admin_classifications AND keeps
      // manager_classifications in sync (one "Departments" concept drives both
      // access and notification routing — see the action).
      try {
        const res = await setUserAdminRoles(profile.id, {
          admin: next.admin,
          superAdmin: next.superAdmin,
          departmentManager: next.departmentManager,
          classifications: next.classifications,
          // Set only after the admin confirmed that this save turns a non-active account's access on (#3528).
          ...(confirmActivation ? { confirmActivation: true } : {}),
        })
        // The server answered. An ok revalidates; a returned error revalidated nothing, so an owed recovery refresh runs now.
        const owed = noteServerReached()
        // The server knows the real status: it asks for the confirmation when this editor's copy of the profile did not.
        // The owed recovery refresh runs first: a cancelled dialog must not lose it.
        if (!res.ok && res.needsConfirmation && !confirmActivation) { if (owed) await safeRefresh(); setConfirmActivate(true); return }
        if (!res.ok) { setErr(res.error); if (owed) await safeRefresh(); return }
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'admin-users:set-admin-roles')
        // The save may have landed with only the response lost: fixed sentence on the existing error line, one probed repaint inside the transition.
        setErr(actionFailureText(e, maybeDoneText('Save', 'saved')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  // A save that keeps an admin role on a pending / deactivated account turns its access on: confirm first (the server refuses it otherwise,
  // and then asks through needsConfirmation, which opens the same dialog).
  const reactivates = profile.status !== 'active' && willBeAdmin

  function handleSave() {
    if (reactivates) { setConfirmActivate(true); return }
    persist({ admin, superAdmin, departmentManager, classifications })
  }

  function handleConfirmActivate() {
    setConfirmActivate(false)
    persist({ admin, superAdmin, departmentManager, classifications }, true)
  }

  function handleRemove() {
    setConfirmRemove(false)
    setAdmin(false)
    setSuperAdmin(false)
    setDepartmentManager(false)
    setClassifications([])
    persist({ admin: false, superAdmin: false, departmentManager: false, classifications: [] })
  }

  return (
    <section>
      <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-2">
        Admin access
      </h3>
      <div className="rounded-md border border-gray-200 bg-gray-50/60 p-3 space-y-3">
        <p className="text-xs text-gray-500">
          For office staff with <span className="font-medium text-gray-700">no guard code</span>.
          Granting an admin role activates the account — no employee link needed.
        </p>

        {/* Role tier — Admin is the base; the other two are elevations. */}
        <div className="space-y-1">
          {([
            ['Admin', admin, changeAdmin, 'Admin access, limited to the departments ticked below.'],
            ['Department Manager', departmentManager, changeDepartmentManager, 'Admin for all departments.'],
            ['Super Admin', superAdmin, changeSuperAdmin, 'Full control, including the settings matrix.'],
          ] as const).map(([label, checked, change, hint]) => (
            <label
              key={label}
              className={cn(TAP_MD, `flex items-start gap-3 px-3 py-2 rounded-md border cursor-pointer transition-colors ${
                checked ? 'bg-blue-50 border-blue-200' : 'bg-white border-gray-200 hover:bg-gray-50'
              } ${pending ? 'opacity-50 cursor-wait' : ''}`)}
            >
              {/* tap-ok: wrapping <label> above carries TAP_MD — a native checkbox is a replaced element and generates no ::before for a slop */}
              <input
                type="checkbox"
                checked={checked}
                onChange={(e) => change(e.target.checked)}
                disabled={pending}
                className="mt-0.5 w-4 h-4 text-blue-600 rounded border-gray-300"
              />
              <span className="text-sm">
                <span className="font-medium text-gray-800">{label}</span>
                <span className="block text-xs text-gray-500">{hint}</span>
              </span>
            </label>
          ))}
        </div>

        {/* Departments (classifications) */}
        <div>
          <p className="text-xs font-medium text-gray-600 mb-1">Departments</p>
          <div className="grid grid-cols-2 gap-1">
            {ASSIGNABLE_DEPARTMENTS.map((c) => (
              <label key={c} className={cn(TAP_MD, 'flex items-center gap-2 text-sm text-gray-700')}>
                {/* tap-ok: wrapping <label> above carries TAP_MD — a native checkbox is a replaced element and generates no ::before for a slop */}
                <input
                  type="checkbox"
                  checked={classifications.includes(c)}
                  onChange={() => setClassifications((p) => toggle(p, c))}
                  disabled={pending}
                  className="w-4 h-4 text-blue-600 rounded border-gray-300"
                />
                <span>{classificationLabel(c)}</span>
              </label>
            ))}
          </div>
          {departmentless && (
            <p role="alert" className="mt-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-2">
              {DEPARTMENTLESS_ADMIN_MESSAGE}
            </p>
          )}
        </div>

        {/* Actions */}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            onClick={handleSave}
            disabled={pending || !dirty || departmentless}
            className={cn(TAP_MD, 'text-sm px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed')}
          >
            {pending ? 'Saving…' : !isAdminNow && willBeAdmin ? 'Grant admin access' : 'Save admin access'}
          </button>

          {isAdminNow && !confirmRemove && (
            <button
              type="button"
              onClick={() => setConfirmRemove(true)}
              disabled={pending}
              className={cn(TAP_MD, 'text-sm px-3 py-2 bg-white border border-red-300 text-red-700 rounded-md hover:bg-red-50 disabled:opacity-50')}
            >
              Remove admin access
            </button>
          )}
          {isAdminNow && confirmRemove && (
            <span className="inline-flex items-center gap-2">
              <button
                type="button"
                onClick={handleRemove}
                disabled={pending}
                className={cn(TAP_MD, 'text-sm px-3 py-2 bg-red-600 text-white rounded-md hover:bg-red-700 disabled:opacity-50 font-medium')}
              >
                Confirm remove
              </button>
              <button
                type="button"
                onClick={() => setConfirmRemove(false)}
                disabled={pending}
                className={cn(TAP_MD, 'text-sm px-3 py-2 bg-white border border-gray-300 text-gray-700 rounded-md hover:bg-gray-50')}
              >
                Cancel
              </button>
            </span>
          )}
        </div>

        {err && <p className="text-xs text-red-700">{err}</p>}
      </div>
      <ConfirmActionDialog
        open={confirmActivate}
        onOpenChange={setConfirmActivate}
        title="Turn this account's access on?"
        description={`${profile.full_name ?? 'This user'}'s account is not active. Saving these roles will activate it, and they will be able to sign in as an admin.`}
        confirmLabel="Save and turn on"
        pendingLabel="Saving…"
        pending={pending}
        onConfirm={handleConfirmActivate}
      />
    </section>
  )
}
