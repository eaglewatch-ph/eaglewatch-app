import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import OtherActivityForm from './OtherActivityForm'
import { getRequestNow } from '@/lib/datetime/request-now'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { canOpenSoundoffInspection } from '@/lib/soundoff/soundoff-inspection-routes'
import ShellOwnerGate from '@/components/offline/ShellOwnerGate'
import { activeRolesOf } from '@/lib/roles'

export const metadata = { title: 'New Activity Report' }


export default async function NewOtherActivityPage() {
  await requireSectionViewPage('reports-sa')
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Owner decision 2026-10-07: filing an Other Activity is for SAs and the admin
  // tier. A supervisor who is not also an SA (or a guard) is redirected (never
  // thrown at) before any data loads; every real SA carries `supervisor` too, so
  // this keys on canOpenSoundoffInspection, never on "is a supervisor".
  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  if (!canOpenSoundoffInspection(activeRolesOf(profile))) redirect('/dashboard')

  // Independent reads — one parallel round-trip instead of two sequential.
  const [{ data: detachments }, { data: lastIso }] = await Promise.all([
    supabase
      .from('detachments')
      .select('id, name')
      .neq('status', 'terminated' as never)
      .order('name'),
    (supabase as any).rpc('sa_last_submission_at', { p_submitted_by: user.id }),
  ])

  return (
    <ShellOwnerGate userId={user.id}>
      <div className="max-w-3xl p-6">
        <h1 className="text-xl font-bold text-gray-900">New Other Activity</h1>
        <p className="text-sm text-gray-500 mt-0.5 mb-6">
          Log an activity that isn&apos;t a standard inspection (CCTV review, store opening, recruitment, errand, etc.).
        </p>
        <OtherActivityForm
          detachments={(detachments ?? []) as { id: string; name: string }[]}
          lastSubmittedAt={(lastIso as string | null) ?? null}
          userId={user.id}
          nowMs={getRequestNow()}
        />
      </div>
    </ShellOwnerGate>
  )
}
