import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { findOpenSaStart } from '../open-start'
import NewSASoundoffForm from './NewSASoundoffForm'
import TodayLockBanner from './TodayLockBanner'
import { resolveSaForLock, lockForSa } from './lock-context'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import ShellOwnerGate from '@/components/offline/ShellOwnerGate'

export const metadata = { title: 'New Sound-off' }


export default async function NewSASoundoffPage() {
  await requireSectionViewPage('reports-sa')
  const supabase = await createClient()

  const user = await getAuthUser()
  if (!user) redirect('/login')

  // A failed employee read is NOT 'no SA record': it leaves saId null (the page behaves as it does for an admin) but the lock unknown.
  const sa = await resolveSaForLock(supabase, user.id, 'sa-soundoff')
  const saId = sa.saId
  const [{ data }, { openStart }, lock] = await Promise.all([
    supabase
      .from('detachments')
      .select('city')
      .not('city', 'is', null)
      .neq('city', '')
      .order('city'),
    saId ? findOpenSaStart(supabase, saId) : Promise.resolve({ openStart: null, closingEnd: null }),
    lockForSa(supabase, sa, getRequestTodayPHT(), getRequestNow()),
  ])

  const cities = [...new Set((data ?? []).map((r: { city: string }) => r.city))]

  return (
    <ShellOwnerGate userId={user.id}>
      <>
        <TodayLockBanner lock={lock} />
        <NewSASoundoffForm cities={cities} userId={user.id} openDuty={openStart} />
      </>
    </ShellOwnerGate>
  )
}
