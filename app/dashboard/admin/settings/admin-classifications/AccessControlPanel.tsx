'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import UsersTab from './UsersTab'
import PermissionsMatrix from './PermissionsMatrix'
import { loadAccessControlData } from './actions'
import type { AdminUserRow, RestrictionRow } from './queries'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

type Data = {
  users: AdminUserRow[]
  restrictions: RestrictionRow[]
  canEdit: boolean
  callerIsSuperAdmin: boolean
}

export default function AccessControlPanel() {
  const [data, setData] = useState<Data | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const mountedRef = useRef(true)

  // Loader shared by the initial mount fetch and the post-mutation refresh.
  // `silent` re-fetches in place after an add/edit without flashing the loading
  // skeleton or clobbering the table — the inline panel holds its user list in
  // client state, so the standalone page's revalidatePath never reaches it.
  const load = useCallback((silent = false) => {
    if (!silent) setState('loading')
    loadAccessControlData()
      .then((res) => {
        if (!mountedRef.current) return
        if (res.ok) {
          setData({ users: res.users, restrictions: res.restrictions, canEdit: res.canEdit, callerIsSuperAdmin: res.callerIsSuperAdmin })
          setState('ready')
        } else if (!silent) {
          setState('error')
        }
      })
      .catch(() => { if (mountedRef.current && !silent) setState('error') })
  }, [])

  useEffect(() => {
    mountedRef.current = true
    load()
    return () => { mountedRef.current = false }
  }, [load])

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-gray-500">
          Assign departments to admin users and tune the per-section permission matrix.
          Super Admins &amp; Department Managers can edit; only Super Admins can grant the Super Admin role.
        </p>
        <Link href="/dashboard/admin/settings/admin-classifications"
              className={cn(TAP_MD, 'inline-flex items-center shrink-0 text-sm font-medium text-blue-600 hover:text-blue-700 whitespace-nowrap')}>
          Open full page ↗
        </Link>
      </div>

      {state === 'loading' && (
        <div className="rounded-lg border border-gray-200 bg-white p-6 text-sm text-gray-400">Loading access control…</div>
      )}
      {state === 'error' && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          Couldn&apos;t load access control.{' '}
          {/* tap-ok: inline prose link mid-sentence */}
          <Link href="/dashboard/admin/settings/admin-classifications" className="underline">Open the full page</Link> instead.
        </div>
      )}
      {state === 'ready' && data && (
        <Tabs defaultValue="users" className="w-full">
          <TabsList>
            <TabsTrigger value="users">Users</TabsTrigger>
            <TabsTrigger value="matrix">Permissions matrix</TabsTrigger>
          </TabsList>
          <TabsContent value="users" className="mt-4">
            <UsersTab users={data.users} canEdit={data.canEdit} callerIsSuperAdmin={data.callerIsSuperAdmin} onMutated={() => load(true)} />
          </TabsContent>
          <TabsContent value="matrix" className="mt-4">
            <PermissionsMatrix initialRestrictions={data.restrictions} canEdit={data.canEdit} />
          </TabsContent>
        </Tabs>
      )}
    </div>
  )
}
