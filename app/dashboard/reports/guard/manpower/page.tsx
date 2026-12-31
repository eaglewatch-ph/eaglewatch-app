// app/dashboard/reports/guard/manpower/page.tsx
//
// Guard portal: the guard's Security Assistant's Manpower, READ-ONLY and names only (no phone numbers, no edit or
// admin controls). Guards see their own; SAs keep their own editable pages. An admin-tier viewer may open it with
// ?as=<guard employee id> to see exactly what that guard sees (same pattern as the guard home): the param is honoured
// for admin viewers only, a real guard always gets their own data, and the preview only chooses whose data to READ.
// Reads run on the session client, except the temp-out lines, which the loader reads with the service role, limited to
// the stores in the subject guard's area.
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { findEmployeeIdForUserOrThrow, getAuthUser } from '@/lib/auth'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { hasRole, isAdminRole } from '@/lib/roles'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { passesSectionView } from '@/lib/admin-rbac/require'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadGuardManpower } from '@/lib/guard-manpower/load'
import { isUuid } from '@/lib/uuid'
import GuardManpowerView from '@/components/reports/GuardManpowerView'
import { SubjectHomePicker } from '@/components/dashboard/role-home/SubjectHomePicker'

export const metadata = { title: 'My SA Manpower' }

export const dynamic = 'force-dynamic'

export default async function GuardManpowerPage({
  searchParams,
}: { searchParams: Promise<{ as?: string }> }) {
  const { as } = await searchParams
  const user = await getAuthUser()
  if (!user) redirect('/login')
  const [roles, adminAccess] = await Promise.all([getCurrentUserRoles(), getAdminAccess()])
  const isGuard = hasRole(roles, 'guard')
  // Admin tier by role tier (admin / super_admin / department_manager), as on the guard home.
  const isAdminViewer = isAdminRole(roles)
  if (!isGuard && !isAdminViewer) redirect('/dashboard')

  // Only an admin viewer's ?as= picks the subject; a malformed id is ignored like no id.
  // Lowercased: isUuid accepts uppercase hex but the loader's "You" marker compares against the database's lowercase id.
  const previewId = isAdminViewer && isUuid(as) ? as.toLowerCase() : null
  // An admin viewing (a picked guard, or the picker) needs the same section view the other guard pages enforce; a real
  // guard viewing their own page is not an admin viewer here. Fail closed with no access.
  const adminMaySee = isAdminViewer && !!adminAccess && passesSectionView(adminAccess, 'reports-guard')
  if (isAdminViewer && (previewId || !isGuard) && !adminMaySee) redirect('/dashboard')

  const supabase = await createClient()

  // Admin viewer who hasn't picked a (valid) guard yet: the picker and a prompt, no fetches.
  if (!previewId && !isGuard) {
    return (
      <div className="mx-auto w-full max-w-2xl p-4 sm:p-6 space-y-5">
        <h1 className="text-xl font-bold text-foreground">My SA Manpower</h1>
        <SubjectHomePicker role="guard" currentAsId="" />
        <div className="rounded-xl border border-dashed border-border bg-card px-4 py-10 text-center">
          <p className="text-sm font-medium text-foreground">Select a guard</p>
          <p className="mt-1 text-sm text-muted-foreground">Choose a guard above to view their SA manpower.</p>
        </div>
      </div>
    )
  }

  const employeeId = previewId ?? await findEmployeeIdForUserOrThrow(supabase, user.id)
  const [data, subject] = await Promise.all([
    employeeId
      ? loadGuardManpower(supabase, { employeeId, today: getRequestTodayPHT() })
      : Promise.resolve({ hasAssignment: false, groupsUnavailable: false, clients: [] }),
    previewId
      ? supabase.from('employees').select('full_name').eq('id', previewId).maybeSingle<{ full_name: string }>()
      : Promise.resolve(null),
  ])

  return (
    <div className="mx-auto w-full max-w-2xl p-4 sm:p-6 space-y-5">
      {adminMaySee && (
        // Every admin viewer who may see guard pages gets the picker, also on their own record (an admin who is also a
        // guard clears ?as= with "Change"), like the guard home. A restricted admin using their guard role gets none.
        <SubjectHomePicker role="guard" currentAsId={previewId ?? ''} currentLabel={subject?.data?.full_name ?? ''} />
      )}
      <div>
        <h1 className="text-xl font-bold text-gray-900">My SA Manpower</h1>
        <p className="text-sm text-gray-500 mt-0.5">Who is posted where across your Security Assistant&apos;s stores. View only.</p>
      </div>
      <GuardManpowerView data={data} />
    </div>
  )
}
