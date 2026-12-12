// app/dashboard/admin/settings/admin-classifications/UsersTab.tsx
//
// Lists every profile with an admin-family role. Each row shows the name,
// email, role badges, classifications badges, and an Edit button. The
// edit button opens UserEditSheet for that user.

'use client'

import { useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { classificationLabel } from '@/lib/admin-rbac/sections'
import type { AdminUserRow } from './queries'
import type { PromotableUser } from './actions'
import UserEditSheet from './UserEditSheet'
import { AccountStatusChip } from '@/app/dashboard/admin/users/UsersSection'
import { isDepartmentlessAdmin } from './actions-pure'
import AddAdminDialog from './AddAdminDialog'
import { TAP_MD } from '@/lib/ui/tap-target'

type Props = {
  users: AdminUserRow[]
  canEdit: boolean
  callerIsSuperAdmin: boolean
  /** Called after a successful add/edit. Server-rendered callers refresh via
   *  revalidatePath; the inline panel passes this to re-fetch its client-held
   *  user list. Optional / no-op otherwise. */
  onMutated?: () => void
}

// Turn a search hit (a not-yet-admin profile) into an editable row so the same
// UserEditSheet handles the promotion. Roles/classifications start empty; the
// save reads the real DB row to merge, so this stub never overwrites anything.
function stubRow(u: PromotableUser): AdminUserRow {
  return {
    id: u.id,
    fullName: u.fullName,
    email: u.email,
    roles: [],
    status: 'active',
    classifications: [],
    managerClassifications: [],
  }
}

// Highest-tier badge for an account. mergeAdminRoles() still injects the base
// 'admin' bit under every elevation (RLS keys on it until the RLS admin-tier
// batches; app checks follow the tier via isAdminRole), so collapse to a single
// label rather than showing both.
function tierBadge(roles: string[]): { label: string; variant: 'default' | 'secondary' | 'outline' } | null {
  if (roles.includes('super_admin')) return { label: 'Super', variant: 'default' }
  if (roles.includes('department_manager')) return { label: 'Dept Mgr', variant: 'secondary' }
  // admin-literal-ok: the badge reads the admin role bit itself (owner ruling 2026-10-08, group F)
  if (roles.includes('admin')) return { label: 'Admin', variant: 'outline' }
  return null
}

export default function UsersTab({ users, canEdit, callerIsSuperAdmin, onMutated }: Props) {
  // Every opening of the sheet gets its own token, so a late reply from an earlier opening of the SAME account is told apart from the current one.
  const [editing, setEditing] = useState<{ row: AdminUserRow; opening: number } | null>(null)
  const openings = useRef(0)
  const openSheet = (row: AdminUserRow) => setEditing({ row, opening: ++openings.current })
  // Plain Admins with no department can open and edit no classified section.
  // New ones can't be saved any more; these are the ones that predate the rule.
  // A non-active account passes no gate, so it is no admin head count (#2230); it stays listed and tagged below.
  const departmentless = users.filter((u) => u.status === 'active' && isDepartmentlessAdmin(u.roles, u.classifications)).length

  return (
    <div className="space-y-3">
      {departmentless > 0 && (
        <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          {departmentless} admin{departmentless === 1 ? ' has' : 's have'} no department and can&rsquo;t open or edit
          any admin section. Edit {departmentless === 1 ? 'the account' : 'each account'} to pick a department, make it a
          Department Manager, or remove admin access.
        </p>
      )}
      {canEdit && (
        <div className="flex justify-end">
          <AddAdminDialog onPick={(u) => openSheet(stubRow(u))} />
        </div>
      )}
      <div className="rounded-lg border border-gray-200 bg-white overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-xs uppercase text-gray-500 bg-gray-50 border-b border-gray-200">
          <tr>
            <th className="text-left px-3 py-2">Name</th>
            <th className="text-left px-3 py-2">Email</th>
            <th className="text-left px-3 py-2">Roles</th>
            <th className="text-left px-3 py-2">Departments</th>
            <th className="text-right px-3 py-2">Action</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {users.map((u) => (
            <tr key={u.id}>
              <td className="px-3 py-2 font-medium text-gray-900">
                {u.fullName}
                {u.status !== 'active' && (
                  <span className="ml-2 align-middle font-normal"><AccountStatusChip status={u.status} /></span>
                )}
              </td>
              <td className="px-3 py-2 text-gray-600">{u.email}</td>
              <td className="px-3 py-2">
                <div className="flex flex-wrap gap-1">
                  {(() => {
                    const t = tierBadge(u.roles)
                    return t ? <Badge variant={t.variant}>{t.label}</Badge> : null
                  })()}
                </div>
              </td>
              <td className="px-3 py-2">
                <div className="flex flex-wrap gap-1">
                  {u.status === 'active' && isDepartmentlessAdmin(u.roles, u.classifications) ? (
                    <Badge variant="outline" className="border-amber-300 bg-amber-50 text-amber-800">
                      No department · view-only
                    </Badge>
                  ) : u.classifications.length === 0 ? (
                    <span className="text-xs text-gray-400">(none)</span>
                  ) : (
                    u.classifications.map((c) => (
                      <Badge key={c} variant="outline">{classificationLabel(c)}</Badge>
                    ))
                  )}
                </div>
              </td>
              <td className="px-3 py-2 text-right">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!canEdit}
                  onClick={() => openSheet(u)}
                  className={TAP_MD}
                >
                  Edit
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>

      {/* Keyed by opening: a late save reply (its confirmation request) can only land in the sheet it was sent from, not one opened since. */}
      <UserEditSheet
        key={editing?.opening ?? 'none'}
        user={editing?.row ?? null}
        open={editing !== null}
        // Close only the opening this sheet was rendered for: a late save success must not close the sheet now open for another account (#9)
        // or for the same account reopened after a dismissal (#48).
        onOpenChange={(o) => { if (!o) { const shown = editing?.opening; setEditing((cur) => (cur?.opening === shown ? null : cur)) } }}
        canEdit={canEdit}
        callerIsSuperAdmin={callerIsSuperAdmin}
        onSaved={onMutated}
      />
    </div>
  )
}
