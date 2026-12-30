import { Suspense } from 'react'
import Link from 'next/link'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { resolveRosterScope } from '@/lib/supervisors-portal/scope'
import { getTodoRows } from '@/lib/supervisors-portal/home-cards'
import { resolveAuditSites } from '@/lib/dashboard/role-home/fetchers/audits'
import TodoList from '@/components/supervisors-portal/TodoList'
import { Skeleton } from '@/components/ui/skeleton'
import { RoleHomeHeader } from '@/components/dashboard/role-home/RoleHomeHeader'
import { RoleHomeGrid } from '@/components/dashboard/role-home/RoleHomeGrid'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { ReasonsToFile } from '@/components/seven-day/ReasonsToFile'

export const metadata = { title: 'Supervisors Portal' }


export const dynamic = 'force-dynamic'

function Panel({ title, body }: { title: string; body: string }) {
  return (
    <div className="mx-auto max-w-md rounded-xl border border-gray-200 bg-white p-6 text-center">
      <h2 className="text-base font-semibold text-gray-800">{title}</h2>
      <p className="mt-1 text-sm text-gray-500">{body}</p>
    </div>
  )
}

async function TodoSection({ scopeIds, options }: { scopeIds: string[]; options: Parameters<typeof getTodoRows>[1] }) {
  return <TodoList rows={await getTodoRows(scopeIds, options)} />
}

export default async function SupervisorsPortalHome({
  searchParams,
}: {
  searchParams: Promise<{ det?: string; dets?: string; sup?: string; view?: string; client?: string }>
}) {
  const params = await searchParams
  const { det, dets, sup, view } = params
  const access = await requireSupervisorOrAdminPage()
  // An admin who picked no site and no person is asked to pick, never shown the whole company.
  const mustPick = access.isAdmin && !det && !dets && !sup && (!view || view === 'supervisor')
  const scope = resolveRosterScope(params, access)
  const scopeIds = scope.ok ? scope.scopeIds : []

  // Placeholder branches (unchanged behavior): admin hasn't picked, or no scope.
  if (mustPick) {
    return (
      <div className="mx-auto w-full max-w-2xl p-4 sm:p-6 space-y-4">
        <h1 className="text-lg font-bold text-gray-900">Dashboard</h1>
        <Panel
          title="Pick a detachment or supervisor"
          body="Use the filters above to see what a supervisor has to do and what is good to know."
        />
      </div>
    )
  }

  // A head SA can have open 7th-day reasons with no detachment of their own, so the no-scope view shows them too.
  const reasonsToFile = (
    <Suspense fallback={null}>
      <ReasonsToFile roles={(await getCurrentUserRoles()) as string[]} />
    </Suspense>
  )

  if (scopeIds.length === 0) {
    // Sites covered for someone else (issue #710) take manhour audits only, so no covered id goes to any other reader.
    // A failed read keeps this view, where the to-do row says it could not check.
    if (!access.isAdmin && access.employeeId) {
      const auditSites = await resolveAuditSites({ access, params }).catch((error) => {
        console.error('[portal-home] audit sites read failed', { error })
        return null
      })
      if (auditSites === null || auditSites.length > 0) {
        return (
          <div className="mx-auto w-full max-w-2xl p-4 sm:p-6 space-y-4">
            <h1 className="text-lg font-bold text-foreground">Dashboard</h1>
            {reasonsToFile}
            <p className="text-sm text-muted-foreground">These are sites you are covering, so only manhour audits show here for them.</p>
            <section className="space-y-2">
              <h2 className="text-sm font-semibold text-foreground">To do</h2>
              <Suspense fallback={<Skeleton className="h-24 w-full" />}>
                <TodoSection scopeIds={[]} options={{ access, headerScope: params, only: ['audits'] }} />
              </Suspense>
            </section>
          </div>
        )
      }
    }
    return (
      <div className="mx-auto w-full max-w-2xl p-4 sm:p-6 space-y-4">
        <h1 className="text-lg font-bold text-gray-900">Dashboard</h1>
        {reasonsToFile}
        {/* A pick that matches nothing says why; a viewer with no site at all keeps the plain message. */}
        <Panel
          {...(!scope.ok && access.detachmentIds.length > 0
            ? { title: scope.title, body: scope.body }
            : { title: 'No detachments in scope', body: "You don't currently have any assigned detachments to summarize." })}
        />
      </div>
    )
  }

  // Resolve a friendly first name for the greeting. A supervisor sees their own
  // name; an admin previewing a specific supervisor sees that supervisor's name;
  // otherwise we fall back to a neutral greeting.
  let displayName = 'there'
  if (sup && access.isAdmin) {
    const picked = access.supervisors.find((s) => s.id === sup)
    if (picked?.fullName) displayName = picked.fullName
  } else if (access.employeeId) {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabase as any)
      .from('employees')
      .select('full_name')
      .eq('id', access.employeeId)
      .maybeSingle()
    if (data?.full_name) displayName = data.full_name
  }

  const ctx: RoleHomeContext = {
    role: 'supervisor',
    viewerUserId: access.userId,
    detachmentIds: scopeIds,
    employeeId: access.employeeId,
    portalScope: params,
  }

  // The Addresses row counts for the signed-in supervisor, or for the supervisor an admin is previewing (an admin with nobody picked gets no row)
  const asked = sup || view
  const previewId = access.isAdmin && asked && access.supervisors.some((s) => s.id === asked) ? asked : null
  const addressActor = access.isAdmin && !previewId ? null : { userId: access.userId, previewEmployeeId: previewId }

  return (
    <div className="mx-auto w-full max-w-2xl p-4 sm:p-6 space-y-4">
      <RoleHomeHeader name={displayName} roleLabel="Supervisor" />

      {reasonsToFile}

      <Link
        href="/dashboard/supervisors-portal/guide"
        className={`inline-block rounded-sm text-sm text-blue-700 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-600 ${TAP_ALWAYS}`}
      >
        New here? Read the Portal Guide →
      </Link>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold text-foreground">To do</h2>
        <Suspense fallback={<Skeleton className="h-24 w-full" />}>
          <TodoSection scopeIds={scopeIds} options={{ access, addressActor, headerScope: params }} />
        </Suspense>
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold text-foreground">Good to know</h2>
        <RoleHomeGrid ctx={ctx} />
      </section>
    </div>
  )
}
