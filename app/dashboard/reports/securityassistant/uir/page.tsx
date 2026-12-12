import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import UirQueueSection from './_section/QueueSection'
import { UIR_SECTIONS } from '@/lib/uir/sections'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { redirectSupervisorOnly } from '@/lib/uir/supervisor-only-redirect'

export const metadata = { title: 'UIR Review' }

export const revalidate = 30

/** McDonald's UIR approval queue. Kept at the bare `/uir` path because every
 *  existing UIR deep link (share links, emails, `/uir/<id>`) points here. */
export default async function McDonaldsUirQueuePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireSectionViewPage('reports-sa')
  await redirectSupervisorOnly() // a supervisor-only account has no SA scope: its own portal, not requireSaOrAdmin's error screen
  return (
    <UirQueueSection
      searchParams={searchParams}
      section={UIR_SECTIONS.mcdonalds}
      tabBar={<McDonaldsTabBar />}
    />
  )
}
