// app/dashboard/reports/guard/page.tsx
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser, getMyEmployeeId } from '@/lib/auth'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { hasRole, isAdminRole } from '@/lib/roles'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { passesSectionView } from '@/lib/admin-rbac/require'
import { isUuid } from '@/lib/uuid'
import { canShowGuideLink } from '@/lib/guard-guide/link-visibility'
import { RoleHomeHeader } from '@/components/dashboard/role-home/RoleHomeHeader'
import { RoleHomeGrid } from '@/components/dashboard/role-home/RoleHomeGrid'
import SoundoffHero from '@/components/guard-home/SoundoffHero'
import GuardHomeBottomBar from '@/components/guard-home/GuardHomeBottomBar'
import { SubjectHomePicker } from '@/components/dashboard/role-home/SubjectHomePicker'
import { getGuardTodaySoundoffState } from '@/lib/dashboard/role-home/fetchers/guard/soundoff-state'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export const metadata = { title: 'Guard Home' }


export const dynamic = 'force-dynamic'

function EmptyState({ title, body }: { title: string; body: string }) {
  return (
    <div className="rounded-xl border border-dashed border-gray-200 bg-white px-4 py-10 text-center">
      <p className="text-sm font-medium text-gray-700">{title}</p>
      <p className="mt-1 text-sm text-gray-400">{body}</p>
    </div>
  )
}

export default async function GuardHomePage({
  searchParams,
}: { searchParams: Promise<{ preview?: string; as?: string }> }) {
  const { preview, as } = await searchParams
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Roles come from the shell's shared profile read (getMyProfile), so they are
  // free here — this page used to open its own serial `profiles` query for the
  // same row. The employee lookup no longer waits behind it: unless an admin is
  // previewing someone via ?as=, we need our own id on every branch, so start
  // both together. Whether ?as= applies depends on the roles, which are read in the
  // same batch, so the own-id read always runs (a guard or guard-admin with a
  // malformed or foreign ?as= still needs it).
  const [roles, adminAccess, ownEmployeeId] = await Promise.all([
    getCurrentUserRoles(),
    getAdminAccess(),
    getMyEmployeeId(),
  ])
  const isGuard = hasRole(roles, 'guard')
  // Admin tier (admin / super_admin / department_manager) by role tier, not by the
  // write-time-injected 'admin' role. Pure read: the picker and ?as= only choose whose
  // home to render (links + reads); no server action is reachable from it.
  const isAdminViewer = isAdminRole(roles)

  // Gate: guards see their own home; admin viewers may view any guard via ?as=.
  if (!isGuard && !isAdminViewer) redirect('/dashboard')

  // Admin viewers pick a subject via ?as=<employeeId>; real guards always see
  // their own home (the `as` param is honoured for admin viewers only). A malformed
  // id is ignored like no id. Lowercased: isUuid accepts uppercase hex but ids in
  // the database are lowercase.
  // `preview` is accepted for backward-compat with old preview URLs.
  void preview
  const previewId = isAdminViewer && isUuid(as) ? as.toLowerCase() : null
  // An admin viewing (a picked guard, or the picker) needs the same section view the other
  // guard pages enforce; a real guard viewing their own home is not an admin viewer here.
  // Fail closed with no access.
  const adminMaySee = isAdminViewer && !!adminAccess && passesSectionView(adminAccess, 'reports-guard')
  if (isAdminViewer && (previewId || !isGuard) && !adminMaySee) redirect('/dashboard')

  const viewingAsSubject = !!previewId
  const subjectEmployeeId = previewId ?? (isGuard ? ownEmployeeId : null)

  // Admin viewer hasn't picked a guard yet → show the picker + prompt (no fetches).
  if (!subjectEmployeeId && adminMaySee) {
    return (
      <div className="mx-auto w-full max-w-2xl p-4 sm:p-6 space-y-4">
        <h1 className="text-lg font-bold text-gray-900">Guard — Home</h1>
        <SubjectHomePicker role="guard" currentAsId="" />
        <EmptyState title="Select a guard" body="Choose a guard above to view their home dashboard." />
      </div>
    )
  }
  if (!subjectEmployeeId) {
    return (
      <div className="mx-auto w-full max-w-2xl p-4 sm:p-6 space-y-4">
        <h1 className="text-lg font-bold text-gray-900">Home</h1>
        <EmptyState title="No guard profile found" body="We couldn't match your account to a guard record. Contact your administrator." />
      </div>
    )
  }

  // Greeting name + duty status pill. Independent reads — run in parallel.
  const [{ data: emp }, todayState] = await Promise.all([
    supabase.from('employees').select('full_name').eq('id', subjectEmployeeId).maybeSingle<{ full_name: string }>(),
    getGuardTodaySoundoffState(supabase, subjectEmployeeId),
  ])
  const pill: { label: string; tone: 'ok' | 'warn' | 'muted' } =
    todayState.state === 'on_duty' ? { label: 'On Duty', tone: 'ok' }
    : todayState.state === 'day_off' ? { label: 'Day Off', tone: 'muted' }
    : todayState.state === 'ended' ? { label: 'Duty Done', tone: 'muted' }
    : { label: 'Off Duty', tone: 'warn' }

  const ctx: RoleHomeContext = {
    role: 'guard',
    viewerUserId: user.id,
    detachmentIds: [],
    employeeId: subjectEmployeeId,
    previewEmployeeId: viewingAsSubject ? subjectEmployeeId : null,
  }

  return (
    <div className="mx-auto w-full max-w-2xl p-4 sm:p-6 pb-24 md:pb-6 space-y-4">
      {adminMaySee && (
        <SubjectHomePicker role="guard" currentAsId={subjectEmployeeId} currentLabel={emp?.full_name ?? ''} />
      )}
      <RoleHomeHeader name={emp?.full_name ?? 'there'} roleLabel="Guard" statusPill={pill} />
      <SoundoffHero employeeId={subjectEmployeeId} state={todayState} />
      <RoleHomeGrid ctx={ctx} />
      <GuardHomeBottomBar showGuide={canShowGuideLink(roles, adminAccess)} />
    </div>
  )
}
