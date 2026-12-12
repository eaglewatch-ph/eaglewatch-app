import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { redirect } from 'next/navigation'
import SAInspectionDetForm from './SAInspectionDetForm'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'
import {
  PS_DET_DRAFT_NOTE,
  PS_DET_PAUSED_HINT,
  PS_DET_PAUSED_MESSAGE,
  isNewInspectionPaused,
  loadOperationalPsDetachments,
} from '@/lib/soundoff/ps-det-sites'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { canOpenSoundoffInspection } from '@/lib/soundoff/soundoff-inspection-routes'
import ShellOwnerGate from '@/components/offline/ShellOwnerGate'
import { activeRolesOf, isAdminRole } from '@/lib/roles'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { resolveSaForLock } from '../../../../soundoff/new/lock-context'
import { visitLockForSa } from '@/lib/sa-payroll/visit-lock'

export const metadata = { title: 'New Planet Sports Detachment Inspection' }


export default async function NewPSInspectionDetPage() {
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

  // Operational detachments of the Planet Sports client — the form's picker.
  const operational = await loadOperationalPsDetachments(supabase)

  // Advance notice only (the DB guard stays the authority): is the Visit Date's payroll period submitted or approved? The admin tier is exempt
  // from the guard, so no read and no banner; a failed employee lookup is unknown, never "no banner".
  const isAdmin = isAdminRole(activeRolesOf(profile))
  const todayPht = getRequestTodayPHT()
  const visitLock = isAdmin ? null : await visitLockForSa(supabase, await resolveSaForLock(supabase, user.id, 'sa-inspection'), todayPht)

  return (
    <ShellOwnerGate userId={user.id}>
      <div className="p-6">
        <h1 className="text-xl font-bold text-gray-900 mb-1">SA Inspection — Detachment (Planet Sports)</h1>
        <p className="text-sm text-gray-500 mb-6">Detachment-type stores under the Planet Sports client.</p>
        {isNewInspectionPaused(operational) ? (
          // Only for a read that SUCCEEDED with zero sites. A failed read (including
          // a failed Planet Sports client lookup) keeps today's behaviour (the
          // form). The empty state is decided only in a server render: an offline
          // cold-open (or a NetworkFirst timeout) replays the last cached shell,
          // which may be a stale paused box. The picker is client-scoped, so it
          // never substitutes the cross-client IndexedDB roster.
          <div className="max-w-2xl rounded-xl border border-amber-200 bg-amber-50 p-5 space-y-3">
            <p className="text-sm font-semibold text-amber-900">{PS_DET_PAUSED_MESSAGE}</p>
            <p className="text-sm text-amber-900">
              {PS_DET_PAUSED_HINT} {PS_DET_DRAFT_NOTE}
            </p>
            <Link
              href={INSPECTION_LIST_PATH.planet_sports_det}
              className={`inline-flex items-center text-sm font-medium text-blue-700 hover:underline ${TAP_ALWAYS}`}
            >
              ← Back to Planet Sports detachment inspections
            </Link>
          </div>
        ) : (
          <SAInspectionDetForm detachments={operational.options} userId={user.id} todayPht={todayPht} isAdmin={isAdmin} visitLock={visitLock} />
        )}
      </div>
    </ShellOwnerGate>
  )
}
