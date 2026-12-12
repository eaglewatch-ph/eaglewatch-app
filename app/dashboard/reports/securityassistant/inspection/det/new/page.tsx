import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { redirect } from 'next/navigation'
import SAInspectionDetForm from './SAInspectionDetForm'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { canOpenSoundoffInspection } from '@/lib/soundoff/soundoff-inspection-routes'
import ShellOwnerGate from '@/components/offline/ShellOwnerGate'
import { activeRolesOf, isAdminRole } from '@/lib/roles'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { resolveSaForLock } from '../../../soundoff/new/lock-context'
import { visitLockForSa } from '@/lib/sa-payroll/visit-lock'

export const metadata = { title: 'New Detachment Inspection' }


export default async function NewSAInspectionDetPage() {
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

  // Exclude Planet Sports detachments — they have their own form at
  // /planet-sports/inspection/det/new.
  const { data: psClient } = await supabase
    .from('clients').select('id').eq('name', 'Planet Sports').single()
  const psId = (psClient as { id: string } | null)?.id

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let detQuery = (supabase as any)
    .from('detachments')
    .select('id, name, client_id')
    .eq('status', 'operational')
    .order('name')
  if (psId) detQuery = detQuery.neq('client_id', psId)
  const { data: detachments } = await detQuery

  // Advance notice only (the DB guard stays the authority): is the Visit Date's payroll period submitted or approved? The admin tier is exempt
  // from the guard, so no read and no banner; a failed employee lookup is unknown, never "no banner".
  const isAdmin = isAdminRole(activeRolesOf(profile))
  const todayPht = getRequestTodayPHT()
  const visitLock = isAdmin ? null : await visitLockForSa(supabase, await resolveSaForLock(supabase, user.id, 'sa-inspection'), todayPht)

  return (
    <ShellOwnerGate userId={user.id}>
      <div className="p-6">
        <h1 className="text-xl font-bold text-gray-900 mb-1">SA Inspection — Detachment</h1>
        <p className="text-sm text-gray-500 mb-6">Detachment inspection form — only detachments classified as <strong>Detachment</strong> appear below.</p>
        <SAInspectionDetForm detachments={detachments ?? []} userId={user.id} todayPht={todayPht} isAdmin={isAdmin} visitLock={visitLock} />
      </div>
    </ShellOwnerGate>
  )
}
