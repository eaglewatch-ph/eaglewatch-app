import { permanentRedirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { resolveLegacyDmcPeriodCode } from '@/lib/dmc/legacy-redirect'
import { loadViewerRoles } from '@/lib/export/scope-read'
import { isAdminRole } from '@/lib/roles'
import { SaDmcPage } from '../../../_dmc/SaDmcPage'

export const metadata = { title: 'Planet Sports DMC' }


// Admin tier: 308 to the admin DMC surface (admin links such as DarRowActions keep working). Everyone else: the Security Assistant's own DMC page
// (preview while the period is open, final print once it is closed); the page itself refuses anyone who is not an SA.
export default async function DmcPage({
  searchParams,
}: {
  searchParams: Promise<{ periodStart?: string; periodEnd?: string; sa?: string; detachment?: string }>
}) {
  await requireSectionViewPage('reports-sa')
  const params = await searchParams
  const { detachment, periodStart, periodEnd } = params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  const roles = user ? await loadViewerRoles(supabase, user.id) : []
  if (!isAdminRole(roles)) return <SaDmcPage clientKey="planet-sports" searchParams={params} />

  if (detachment && periodStart && periodEnd) {
    const periodCode = await resolveLegacyDmcPeriodCode(supabase as any, { detachmentId: detachment, periodStart, periodEnd })
    if (periodCode) {
      permanentRedirect(`/dashboard/admin/manhour/dmc/${detachment}/${periodCode}`)
    }
  }

  permanentRedirect('/dashboard/admin/manhour/dmc')
}
