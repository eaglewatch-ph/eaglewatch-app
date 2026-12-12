import { requireSupervisorOrAdminPage, getAuthUser } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import AugmentationForm from './AugmentationForm'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import PickDetachment from '@/components/supervisors-portal/PickDetachment'
import { PORTAL_BASE } from '@/components/nav/portal-nav-config'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import ShellOwnerGate from '@/components/offline/ShellOwnerGate'

export const metadata = { title: 'New Augmentation Report' }


export const dynamic = 'force-dynamic'

export default async function NewAugmentationPage({
  searchParams,
}: {
  searchParams: Promise<{
    det?: string; start?: string; end?: string
    dets?: string; sup?: string; client?: string; view?: string
  }>
}) {
  const scope = await searchParams
  const { det, start, end } = scope
  const access = await requireSupervisorOrAdminPage()
  // The service worker caches this path by pathname, so EVERY branch below renders inside the gate
  // (the picker lists this supervisor's detachments): the next account on the phone gets a refusal.
  const user = await getAuthUser()
  if (!det) {
    return (
      <ShellOwnerGate userId={user!.id}>
        <PickDetachment
          access={access}
          path={`${PORTAL_BASE}/daily-reports/augmentation/new`}
          params={scope}
          title="Pick a detachment"
          body="Pick a detachment from the header first."
        />
      </ShellOwnerGate>
    )
  }
  if (!access.detachmentIds.includes(det)) {
    return (
      <ShellOwnerGate userId={user!.id}>
        <EmptyState title="Access denied" body="You don't have access to this detachment." />
      </ShellOwnerGate>
    )
  }

  const supabase = await createClient()
  const { data: detRow } = await (supabase as any)
    .from('detachments').select('id, name').eq('id', det).single() as { data: { id: string; name: string } | null }
  if (!detRow) {
    return (
      <ShellOwnerGate userId={user!.id}>
        <div className="px-6 py-6">Detachment not found.</div>
      </ShellOwnerGate>
    )
  }

  return (
    <ShellOwnerGate userId={user!.id}>
      <AugmentationForm
        detachmentId={detRow.id}
        detachmentName={detRow.name}
        userId={user!.id}
        defaultReportDate={start || getRequestTodayPHT()}
        defaultEndDate={end}
        defaultsToToday={!start}
        serverNowMs={getRequestNow()}
        scope={scope}
      />
    </ShellOwnerGate>
  )
}
