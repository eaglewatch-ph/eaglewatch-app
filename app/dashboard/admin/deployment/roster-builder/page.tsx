import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { loadRosterTarget, loadCandidatePool, listRosterDrafts } from '@/lib/roster/data'
import { RosterBuilderClient } from './RosterBuilderClient'
import { RosterDetachmentPicker } from './RosterDetachmentPicker'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'

export const metadata = { title: 'Roster Builder' }


export default async function RosterBuilderPage({
  searchParams,
}: {
  searchParams: Promise<{ detachmentId?: string }>
}) {
  const { detachmentId } = await searchParams

  if (!detachmentId) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
        <div className="space-y-1">
          <h1 className="text-2xl font-bold">Roster Builder</h1>
          <p className="text-sm text-muted-foreground">
            Pick a detachment to build a candidate roster sized to its IDOF.
          </p>
        </div>
        <RosterDetachmentPicker />
      </div>
    )
  }

  const target = await loadRosterTarget(detachmentId)

  if (!target) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
        <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          Detachment not found. Please pick a valid detachment below.
        </div>
        <RosterDetachmentPicker />
      </div>
    )
  }

  // saveRosterDraft / deleteRosterDraft gate on requireAdminSectionEdit('deployment'); the draft
  // controls follow it. deployment/layout.tsx guarantees an admin, so the bare form narrows.
  const canEdit = canEditSection(await getAdminAccess(), 'deployment')
  const [plan, drafts] = await Promise.all([
    loadCandidatePool(target, { transferMode: 'surplus' }),
    listRosterDrafts(detachmentId),
  ])

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">Roster Builder</h1>
        <RosterDetachmentPicker currentId={detachmentId} currentLabel={target.name} />
      </div>

      <RosterBuilderClient
        initialPlan={plan}
        detachmentId={detachmentId}
        initialDrafts={drafts}
        canEdit={canEdit}
      />
    </div>
  )
}
