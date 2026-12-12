import { requireAdminSection } from '@/lib/admin-rbac/require'
import { Suspense } from 'react'
import DeploymentStatisticsTabBar from '@/components/nav/DeploymentStatisticsTabBar'
import { sectionTitle } from '@/lib/tab-title'
import LastImportStrip from '@/components/admin/deployment-stats/LastImportStrip'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { PageHeading } from '@/components/ui/page-heading'

export const metadata = { title: sectionTitle('Deployment Statistics') }


export default async function Layout({ children }: { children: React.ReactNode }) {
  await requireAdminSection('deployment')
  return (
    <div className={cn(WIDE_PAGE, 'py-4 sm:py-6 space-y-4')}>
      <PageHeading title="Deployment statistics" caption="Daily and monthly numbers for guards, posts and demand." />
      <DeploymentStatisticsTabBar />
      {/* P14: which roster import the numbers rest on; streams in after the tab, never blocks it. */}
      <Suspense fallback={null}>
        <LastImportStrip today={getRequestTodayPHT()} />
      </Suspense>
      {/* U17: below md the floating QuickCreateFab (fixed, right-4, h-14 w-14, bottom max(1rem, safe-area);
          md:hidden) covers whatever sits at the bottom of the page. Padding = its offset + its 3.5rem
          height + 1rem of air, so the last row scrolls clear of it. Desktop has no FAB: no padding. */}
      <div className="space-y-4 pb-[calc(max(1rem,env(safe-area-inset-bottom))+4.5rem)] md:pb-0">{children}</div>
    </div>
  )
}
