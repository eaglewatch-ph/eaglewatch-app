// app/dashboard/admin/settings/admin-classifications/UserEditSheet.tsx
//
// Right-side Sheet rendered when admin clicks "Edit" on a user row. Two
// role toggles (SuperAdmin / Department Manager) + the department
// (classification) checkboxes. Atomic save via setUserAdminRoles, which keeps
// manager_classifications in sync (one "Departments" concept drives both access
// and notification routing).

'use client'

import { useEffect, useState, useTransition } from 'react'
import { toast } from 'sonner'
import {
  Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription,
} from '@/components/ui/sheet'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { TAP_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { ASSIGNABLE_DEPARTMENTS, classificationLabel, type AdminClassification } from '@/lib/admin-rbac/sections'
import { setUserAdminRoles } from './actions'
import { isDepartmentlessAdmin, mergeAdminRoles, DEPARTMENTLESS_ADMIN_MESSAGE } from './actions-pure'
import type { AdminUserRow } from './queries'

type Props = {
  user: AdminUserRow | null
  open: boolean
  onOpenChange: (open: boolean) => void
  canEdit: boolean
  callerIsSuperAdmin: boolean
  /** Fired after a successful save. Server-rendered callers rely on
   *  revalidatePath; the inline AccessControlPanel holds its user list in
   *  client state, so it passes this to re-fetch. Optional / no-op otherwise. */
  onSaved?: () => void
}

function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const sb = new Set(b)
  return a.every((x) => sb.has(x))
}

export default function UserEditSheet({ user, open, onOpenChange, canEdit, callerIsSuperAdmin, onSaved }: Props) {
  const [pending, startTransition] = useTransition()
  // Three tiers. `admin` is the base bit (scoped to the departments below);
  // Department Manager / Super Admin are elevations that imply it.
  const [admin, setAdmin] = useState(false)
  const [superAdmin, setSuperAdmin] = useState(false)
  const [departmentManager, setDepartmentManager] = useState(false)
  const [classifications, setClassifications] = useState<AdminClassification[]>([])
  const [confirmOpen, setConfirmOpen] = useState(false)

  // Re-initialize state when the selected user changes. Depending only on
  // `user?.id` avoids reference-equality resets when the parent re-renders
  // with a fresh AdminUserRow array containing the same logical user
  // (which would silently discard the admin's in-progress edits).
  useEffect(() => {
    if (!user) return
    // admin-literal-ok: edits/displays the admin role bit itself (owner ruling 2026-10-08, group F)
    setAdmin(user.roles.includes('admin'))
    setSuperAdmin(user.roles.includes('super_admin'))
    setDepartmentManager(user.roles.includes('department_manager'))
    setClassifications(user.classifications)
    setConfirmOpen(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id])

  if (!user) return null

  // Enforce the tier hierarchy: removing Admin drops the elevations; picking an
  // elevation implies Admin.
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

  function toggleClassification(c: AdminClassification) {
    setClassifications((prev) =>
      prev.includes(c) ? prev.filter((x) => x !== c) : [...prev, c],
    )
  }

  // The server refuses this state too (setUserAdminRoles); saying so before
  // Save beats a toast after it.
  const departmentless = isDepartmentlessAdmin(
    mergeAdminRoles([], { admin, superAdmin, departmentManager }),
    classifications,
  )

  const rolesChanged =
    // admin-literal-ok: edits/displays the admin role bit itself (owner ruling 2026-10-08, group F)
    admin !== user.roles.includes('admin') ||
    superAdmin !== user.roles.includes('super_admin') ||
    departmentManager !== user.roles.includes('department_manager') ||
    !sameSet(classifications, user.classifications)

  // A role save that keeps an admin role on a Deactivated / Pending / Rejected account turns its access back on (#3528): say so, and
  // confirm before saving. The server refuses such a save without the opt-in.
  const reactivates = rolesChanged && user.status !== 'active' && (admin || superAdmin || departmentManager)

  function handleSave() {
    if (!rolesChanged) {
      onOpenChange(false)
      return
    }
    if (reactivates) { setConfirmOpen(true); return }
    save(false)
  }

  function save(confirmActivation: boolean) {
    if (!user) return
    const u = user
    startTransition(async () => {
      const res = await setUserAdminRoles(u.id, {
        admin, superAdmin, departmentManager, classifications,
        ...(confirmActivation ? { confirmActivation: true } : {}),
      })
      // The server knows the real status: when it asks for the confirmation the editor's own copy of it did not (stale, or the Add admin stub row).
      if (!res.ok && res.needsConfirmation && !confirmActivation) { setConfirmOpen(true); return }
      setConfirmOpen(false)
      if (!res.ok) { toast.error(res.error); return }
      toast.success(`${u.fullName} updated.`)
      onOpenChange(false)
      onSaved?.()
    })
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>Edit admin roles</SheetTitle>
          <SheetDescription>{user.fullName} · {user.email}</SheetDescription>
        </SheetHeader>

        <div className="mt-4 space-y-4 px-4">
          {/* Each row's <Label> carries the 44px floor, which makes the ROW 44px
              tall; that is what lets the right-hand Switch take a hit slop at
              all — a 44px square centred in a 44px row cannot overhang into its
              neighbour, and `space-y-3` then leaves 56px centre-to-centre
              (tap-target.ts trap 5 wants 44). */}
          <div className="space-y-3">
            <h3 className="text-sm font-medium">Roles</h3>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="role-admin" className={cn(TAP_MD, 'font-normal')}>
                Admin<span className="block text-xs text-muted-foreground">Limited to the departments ticked below.</span>
              </Label>
              <Switch id="role-admin" className={TAP_SLOP_FIXED_MD} disabled={!canEdit} checked={admin} onCheckedChange={changeAdmin} />
            </div>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="role-dm" className={cn(TAP_MD, 'font-normal')}>
                Department Manager<span className="block text-xs text-muted-foreground">Admin for all departments.</span>
              </Label>
              <Switch id="role-dm" className={TAP_SLOP_FIXED_MD} disabled={!canEdit} checked={departmentManager} onCheckedChange={changeDepartmentManager} />
            </div>
            <div>
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="role-super" className={cn(TAP_MD, 'font-normal')}>
                  SuperAdmin<span className="block text-xs text-muted-foreground">Full control, including this matrix.</span>
                </Label>
                <Switch id="role-super" className={TAP_SLOP_FIXED_MD} disabled={!canEdit || !callerIsSuperAdmin} checked={superAdmin} onCheckedChange={changeSuperAdmin} />
              </div>
              {canEdit && !callerIsSuperAdmin && (
                <p className="mt-1 text-xs text-amber-700">Only a Super Admin can change this.</p>
              )}
            </div>
          </div>

          <div className="space-y-3">
            <h3 className="text-sm font-medium">Departments</h3>
            <p className="text-xs text-muted-foreground">
              Departments this person covers. For a plain <span className="font-medium">Admin</span> these
              limit what they can see; Department Managers &amp; SuperAdmins see everything regardless.
              Either way they drive which departments&rsquo; manager notifications go to them.
            </p>
            {ASSIGNABLE_DEPARTMENTS.map((c) => (
              <div key={c} className="flex items-center gap-2">
                <Checkbox
                  id={`cls-${c}`}
                  className={TAP_SLOP_FIXED_MD}
                  disabled={!canEdit}
                  checked={classifications.includes(c)}
                  onCheckedChange={() => toggleClassification(c)}
                />
                <Label htmlFor={`cls-${c}`} className={TAP_MD}>{classificationLabel(c)}</Label>
              </div>
            ))}
            {departmentless && (
              <p role="alert" className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-2">
                {DEPARTMENTLESS_ADMIN_MESSAGE}
              </p>
            )}
          </div>

          {canEdit && reactivates && (
            <p role="status" className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-2">
              Saving will turn this account&rsquo;s access back on.
            </p>
          )}

          {canEdit && (
            <div className="flex gap-2 pt-4">
              <Button className={TAP_MD} onClick={handleSave} disabled={pending || departmentless}>
                {pending ? 'Saving…' : 'Save'}
              </Button>
              <Button className={TAP_MD} variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>
                Cancel
              </Button>
            </div>
          )}
        </div>
      </SheetContent>
      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Turn this account's access back on?"
        description={`${user.fullName}'s account is not active. Saving these roles will activate it, and they will be able to sign in as an admin.`}
        confirmLabel="Save and turn on"
        pendingLabel="Saving…"
        pending={pending}
        onConfirm={() => save(true)}
      />
    </Sheet>
  )
}
