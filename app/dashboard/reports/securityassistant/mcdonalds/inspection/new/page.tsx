import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { redirect } from 'next/navigation'
import SAInspectionSPForm from './SAInspectionSPForm'
import HiddenStoresHint from '@/components/reports/inspection/HiddenStoresHint'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { canOpenSoundoffInspection } from '@/lib/soundoff/soundoff-inspection-routes'
import { resolveSaForLock } from '../../../soundoff/new/lock-context'
import { visitLockForSa } from '@/lib/sa-payroll/visit-lock'
import ShellOwnerGate from '@/components/offline/ShellOwnerGate'
import { MSG_CLIENT_NOT_SET_UP, spInspectionClient } from '@/lib/sa-inspections/visit-fields'

export const metadata = { title: "New McDonald's Inspection" }


// Guard statuses that mean the guard is no longer eligible to be inspected.
const EXCLUDED_GUARD_STATUSES = ['dismissed', 'resigned', 'backout']

export default async function NewSAInspectionSPPage() {
  await requireSectionViewPage('reports-sa')
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Owner decision 2026-10-06: filing an inspection is for SAs and the admin
  // tier. A supervisor who is not also an SA is redirected (never thrown at)
  // before any data loads; every real SA carries `supervisor` too, so this keys on
  // canOpenSoundoffInspection, never on "is a supervisor".
  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  if (!canOpenSoundoffInspection(activeRolesOf(profile))) redirect('/dashboard')

  // Filter detachments to the McDonald's client (this is the McDo-specific
  // inspection form; Planet Sports has its own new-inspection form under
  // planet-sports/inspection. The McDonald's list is a tab of Sound-off &
  // Inspection (INSPECTION_LIST_PATH.mcdo), not a page at this folder.)
  const { data: mcdoClient, error: clientError } = await spInspectionClient(supabase, 'McDonalds')
  // A failed read is not "no client row": throw to the route error boundary (constant text), never the not-set-up message.
  if (clientError) throw new Error('Could not load the inspection client.')
  const mcdoId = (mcdoClient as { id: string } | null)?.id
  // No client row: fail closed (the actions and the store trigger refuse every store), never the unfiltered store list.
  if (!mcdoId) return <ShellOwnerGate userId={user.id}><div className="p-6"><p className="text-sm text-red-700">{MSG_CLIENT_NOT_SET_UP}</p></div></ShellOwnerGate>

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const detachmentsQuery = (supabase as any)
    .from('detachments')
    .select('id, name, area, client_id')
    .eq('status', 'single_post')
    .order('name')

  const { data: detachments, error: detachmentsError } = await detachmentsQuery.eq('client_id', mcdoId)
  // A failed store-list read is not an empty list: throw to the error boundary like the client read.
  if (detachmentsError) throw new Error('Could not load the inspection stores.')

  // How many ACTIVE McDonald's stores are hidden from the picker because they're
  // tagged Operational instead of Single Post (this form filters to single_post).
  // Surfaces the mis-tag that would otherwise silently drop a store from the list.
  let hiddenCount = 0
  if (mcdoId) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { count } = await (supabase as any)
      .from('detachments')
      .select('id', { count: 'exact', head: true })
      .eq('client_id', mcdoId)
      .eq('status', 'operational')
    hiddenCount = count ?? 0
  }

  // Guards: all clients, exclude statuses that mean the guard isn't active.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: guardsRaw } = await (supabase as any)
    .from('employees')
    .select('id, full_name, guard_code, status')
    .eq('employee_type', 'guard')
    .eq('is_placeholder', false)
    .not('status', 'in', `(${EXCLUDED_GUARD_STATUSES.join(',')})`)
    .order('full_name')

  type GuardRow = { id: string; full_name: string; guard_code: string | null }
  const guards: GuardRow[] = ((guardsRaw ?? []) as GuardRow[]).map((g) => ({
    id: g.id, full_name: g.full_name, guard_code: g.guard_code,
  }))

  // Time since this SA's last activity across all 6 SA report tables (sound-offs,
  // inspections, critical incidents, accessibility reports, other activities).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: lastTs } = await (supabase as any).rpc('sa_last_submission_at', { p_submitted_by: user.id })
  const lastMs = lastTs ? new Date(lastTs as string).getTime() : null
  const minsSinceLast = lastMs ? Math.floor((getRequestNow() - lastMs) / 60000) : null

  // Advance notice only (the DB guard stays the authority): is the Visit Date's payroll period submitted or approved? The admin tier is exempt
  // from the guard, so no read and no banner. The SA is the same row the submit action files under (findEmployeeIdForUser; this is its
  // throwing twin), so the banner checks what the guard will. A failed employee lookup is unknown, never "no banner".
  const isAdmin = isAdminRole(activeRolesOf(profile))
  const todayPht = getRequestTodayPHT()
  const visitLock = isAdmin ? null : await visitLockForSa(supabase, await resolveSaForLock(supabase, user.id, 'sa-inspection'), todayPht)

  return (
    <ShellOwnerGate userId={user.id}>
      <div className="p-6">
        <h1 className="text-xl font-bold text-gray-900 mb-1">SA Inspection — Single Post</h1>
        <p className="text-sm text-gray-500 mb-6">Report 2: Single post store inspection.</p>
        {mcdoId && (
          <HiddenStoresHint hiddenCount={hiddenCount} clientId={mcdoId} clientName="McDonald's" />
        )}
        <SAInspectionSPForm
          detachments={(detachments ?? []) as { id: string; name: string; area: string | null }[]}
          guards={guards}
          minsSinceLast={minsSinceLast}
          todayPht={todayPht}
          isAdmin={isAdmin}
          visitLock={visitLock}
          userId={user.id}
        />
      </div>
    </ShellOwnerGate>
  )
}
