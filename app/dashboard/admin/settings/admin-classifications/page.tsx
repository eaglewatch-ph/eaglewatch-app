// app/dashboard/admin/settings/admin-classifications/page.tsx
//
// Admin Classifications settings page. Two tabs: Users (assign roles +
// classifications) and Permissions matrix (restrict classifications from
// specific sections).
//
// Visible to: admin / department_manager / super_admin (gated by the
// /dashboard/admin/settings layout via requireAdminSection('settings')).
// Editable by super_admin + department_manager. Granting/revoking the
// super_admin role is super_admin-only (UserEditSheet disables that switch
// for DMs; setUserAdminRoles enforces it). Passed through to child
// components via `canEdit` + `callerIsSuperAdmin` props.

import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSettings } from '@/lib/admin-rbac/access'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import UsersTab from './UsersTab'
import PermissionsMatrix from './PermissionsMatrix'
import { listAdminUsers, listRestrictions } from './queries'

export const metadata = { title: 'Admin Classifications' }


export default async function AdminClassificationsPage() {
  await requireAdmin()
  const access = await getAdminAccess()
  const canEdit = canEditSettings(access)
  const callerIsSuperAdmin = !!access?.isSuperAdmin

  const [users, restrictions] = await Promise.all([
    listAdminUsers(),
    listRestrictions(),
  ])

  return (
    <div className="p-6 space-y-6">
      <div>
        <h1 className="text-xl font-bold text-gray-900">Admin Classifications</h1>
        <p className="mt-1 text-sm text-gray-500">
          Per-department admin access control. Restrictions are exception-based —
          empty matrix means all classifications can view all sections.
          {!canEdit && (
            <span className="block mt-1 text-amber-700">
              Read-only view. Only Super Admins and Department Managers can make changes.
            </span>
          )}
        </p>
      </div>

      <Tabs defaultValue="users" className="w-full">
        <TabsList>
          <TabsTrigger value="users">Users</TabsTrigger>
          <TabsTrigger value="matrix">Permissions matrix</TabsTrigger>
        </TabsList>
        <TabsContent value="users" className="mt-4">
          <UsersTab users={users} canEdit={canEdit} callerIsSuperAdmin={callerIsSuperAdmin} />
        </TabsContent>
        <TabsContent value="matrix" className="mt-4">
          <PermissionsMatrix initialRestrictions={restrictions} canEdit={canEdit} />
        </TabsContent>
      </Tabs>
    </div>
  )
}
