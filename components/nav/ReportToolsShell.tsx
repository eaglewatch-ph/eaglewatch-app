import { getAdminAccess } from '@/lib/admin-rbac/access'
import { visibleReportToolsTabs } from '@/lib/nav/report-tools'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import ReportToolsTabBar from './ReportToolsTabBar'

/** Server wrapper each Report Tools page's layout renders above its content.
 *  Gating stays with each layout/page (requireAdminSection, the super-admin
 *  check); this only decides which tabs to show. */
export default async function ReportToolsShell({ children }: { children: React.ReactNode }) {
  const access = await getAdminAccess()
  const tabs = visibleReportToolsTabs({ isSuperAdmin: !!access?.isSuperAdmin })

  return (
    <>
      <div className={cn(WIDE_PAGE, 'pt-4')}>
        <ReportToolsTabBar tabs={tabs} />
      </div>
      {children}
    </>
  )
}
