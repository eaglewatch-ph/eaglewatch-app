import McdoSendingShell from '../McdoSendingShell'
import McdoSettingsClient from '../McdoSettingsClient'
import { loadSettingsPage, loadTabCounts } from '../load-page'
import { gateMcdoPage } from '../page-gate'

export const dynamic = 'force-dynamic'
// The Test send action runs under this page's route settings: AI tidy-up plus up to 20 posts, one at a time.
export const maxDuration = 300

/** Settings tab: switches and pauses, pace, the form definitions, the type mapping, the test send and the workbook import. */
export default async function McdoSendingSettingsTab() {
  const gate = await gateMcdoPage()
  if (!gate.ok) return gate.unavailable
  const [data, counts] = await Promise.all([loadSettingsPage({ canEdit: gate.canEdit }), loadTabCounts()])
  return (
    <McdoSendingShell active="settings" counts={counts}>
      <McdoSettingsClient data={data} />
    </McdoSendingShell>
  )
}
