import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { MCDO_ADMIN_PATHS } from '@/lib/mcdo-form/routes'
import HeldView from '@/app/dashboard/reports/securityassistant/uir/mcdo/held/HeldView'
import { loadHeld } from '@/app/dashboard/reports/securityassistant/uir/mcdo/held/load-held'
import McdoSendingShell from '../McdoSendingShell'
import { loadTabCounts } from '../load-page'
import { gateMcdoPage } from '../page-gate'

export const dynamic = 'force-dynamic'

/**
 * Held tab: the same list, data and actions as the SA held page (one shared loader). It keeps the session client, so the row
 * policy decides what the viewer sees exactly as on the SA page; every chip and pager link stays on this route.
 */
export default async function McdoSendingHeldTab({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const gate = await gateMcdoPage()
  if (!gate.ok) return gate.unavailable
  const [data, counts] = await Promise.all([loadHeld(await searchParams), loadTabCounts()])
  // The Held actions gate on reports-sa edit (not reports-admin): the controls follow that too.
  const canEdit = gate.canEdit && (await requireSectionEdit('reports-sa')).ok
  return (
    <McdoSendingShell active="held" counts={counts}>
      <p className="text-sm text-gray-500">These approved reports are not sent to McDo yet. Fix the cause (or confirm the McDo type) and they move on by themselves.</p>
      <HeldView data={data} basePath={MCDO_ADMIN_PATHS.held} isAdmin={gate.isAdmin} canEdit={canEdit} />
    </McdoSendingShell>
  )
}
