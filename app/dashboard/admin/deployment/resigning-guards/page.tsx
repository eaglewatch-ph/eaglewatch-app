// app/dashboard/admin/deployment/resigning-guards/page.tsx
// Resigning Guards (#2607): guards with a resignation letter on file and a last working day, plus those who left in the last 60 days whose original
// is not with HR yet. Inherits requireAdminSection('deployment') from the deployment layout; "Mark original received" needs document edit rights.
import { createClient } from '@/lib/supabase/server'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadResigningGuards } from '@/lib/employees/resigning-guards'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { PageHeading } from '@/components/ui/page-heading'
import ResigningGuardsClient from './ResigningGuardsClient'

export const metadata = { title: 'Resigning Guards' }

export default async function Page() {
  const today = getRequestTodayPHT()
  const canEdit = canEditSection(await getAdminAccess(), 'deployment')
  const supabase = await createClient()
  const rows = await loadResigningGuards(supabase, today)
  return (
    <div className={cn(WIDE_PAGE, 'space-y-4')}>
      <PageHeading title="Resigning Guards" caption="Guards with a resignation letter on file, soonest last working day first. A guard stays here until the exit is recorded." />
      <ResigningGuardsClient rows={rows} today={today} canEdit={canEdit} />
    </div>
  )
}
