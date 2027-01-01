import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { canEditSection } from '@/lib/admin-rbac/access'
import ReadOnlyNotice from '@/components/master-lists/ReadOnlyNotice'
import { createClient } from '@/lib/supabase/server'
import { isUuid } from '@/lib/uuid'
import { PageHeading } from '@/components/ui/page-heading'
import { FitSubNav } from './FitSubNav'
import { FitGuardClient } from './FitGuardClient'

export const metadata = { title: 'Guard Fit' }


export default async function FitPage({ searchParams }: { searchParams: Promise<{ employeeId?: string }> }) {
  const access = await requireAdminSection('human-resources')
  // Every placement-suggestion action (suggest / road-check / geocode) is gated on Human Resources
  // EDIT because it reads guards' home addresses with the service role, so a view-only admin has
  // nothing the page could show: say so instead of mounting a client whose first run would error.
  const canEdit = canEditSection(access, 'human-resources')
  // Typed by whoever opens the link: anything but a uuid counts as no guard, so it is never read or logged.
  const { employeeId: asked } = await searchParams
  const employeeId = isUuid(asked) ? asked : undefined
  let initialLabel: string | null = null
  if (employeeId && canEdit) {
    const supabase = await createClient()
    const { data, error } = await (supabase as any).from('employees').select('full_name').eq('id', employeeId).maybeSingle()
    if (error) console.error('[guard-fit] could not load the chosen guard name', { guardId: employeeId, error })
    initialLabel = error ? "Guard name couldn't be loaded" : data?.full_name ?? 'Unknown guard'
  }
  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
      <PageHeading
        title="Better sites for a guard"
        caption="Ranks sites by how well a guard fits them: distance, record, tenure and training. These are suggestions only: moving a guard is still decided by a movement report or an assignment order."
      />
      <FitSubNav />
      {canEdit ? (
        <FitGuardClient initialGuardId={employeeId ?? null} initialGuardLabel={initialLabel} />
      ) : (
        <ReadOnlyNotice>
          Read-only: these suggestions use guards&apos; home addresses, so they need Human Resources edit access.
        </ReadOnlyNotice>
      )}
    </div>
  )
}
