import { parsePageParam } from '@/lib/mcdo-form/routes'
import McdoSendingShell from './McdoSendingShell'
import OverviewBody from './OverviewBody'
import { loadOverviewPage, loadTabCounts } from './load-page'
import { gateMcdoPage } from './page-gate'

export const dynamic = 'force-dynamic'

/** Overview tab: status chips, banners, the AI budget, today's figures and the lists that need a person (`?list=&page=&size=`). */
export default async function McdoSendingOverviewPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const gate = await gateMcdoPage()
  if (!gate.ok) return gate.unavailable
  const sp = await searchParams
  const [data, counts] = await Promise.all([
    loadOverviewPage({ canEdit: gate.canEditAttention, list: typeof sp.list === 'string' ? sp.list : undefined, page: parsePageParam(sp.page), size: sp.size }),
    loadTabCounts(),
  ])
  return (
    <McdoSendingShell active="overview" counts={counts}>
      <OverviewBody data={data} franchise={counts.franchise ?? 0} />
    </McdoSendingShell>
  )
}
