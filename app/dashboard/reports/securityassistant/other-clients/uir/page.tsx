import UirQueueSection from '../../uir/_section/QueueSection'
import { UIR_SECTIONS } from '@/lib/uir/sections'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { redirectSupervisorOnly } from '@/lib/uir/supervisor-only-redirect'

export const metadata = { title: 'Other Clients — UIR Review' }

export const revalidate = 30

/** The catch-all UIR queue: every client without a section of its own. These
 *  UIRs were previously unreachable — filed, but in nobody's queue. There is no
 *  client tab bar above it because it spans many clients. */
export default async function OtherClientsUirQueuePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireSectionViewPage('reports-sa')
  await redirectSupervisorOnly() // a supervisor-only account has no SA scope: its own portal, not requireSaOrAdmin's error screen
  return (
    <UirQueueSection
      searchParams={searchParams}
      section={UIR_SECTIONS.other}
      tabBar={null}
    />
  )
}
