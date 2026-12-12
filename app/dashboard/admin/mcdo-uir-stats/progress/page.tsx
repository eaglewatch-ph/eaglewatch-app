import { MCDO_ADMIN_PATHS } from '@/lib/mcdo-form/routes'
import { loadMcdoProgress } from '@/lib/mcdo-form/progress'
import McdoProgressView from '@/app/dashboard/reports/securityassistant/uir/mcdo/McdoProgressView'
import McdoSendingShell from '../McdoSendingShell'
import { loadTabCounts } from '../load-page'
import { gateMcdoPage } from '../page-gate'

export const dynamic = 'force-dynamic'

/** Progress tab: the all-stores progress view (the SA address shows the same view for an SA's own stores). */
export default async function McdoSendingProgressTab() {
  const gate = await gateMcdoPage()
  if (!gate.ok) return gate.unavailable
  const [view, counts] = await Promise.all([loadMcdoProgress(), loadTabCounts()])
  return (
    <McdoSendingShell active="progress" counts={counts}>
      <McdoProgressView view={view} heldPath={MCDO_ADMIN_PATHS.held} franchise={counts.franchise ?? null} franchisePath={MCDO_ADMIN_PATHS.franchise} />
    </McdoSendingShell>
  )
}
