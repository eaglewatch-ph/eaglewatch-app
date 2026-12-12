import { requireAdminSection } from '@/lib/admin-rbac/require'
import { getAdminAccess, canEditSection, canEditSettings } from '@/lib/admin-rbac/access'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import { normalizeShareTab, isShareKind, SHARE_KIND_UI } from './config'
import { loadShareLinkRows } from './load'
import ShareLinksTabBar from './ShareLinksTabBar'
import ShareLinksTable from './ShareLinksTable'
import SettingsTab from './SettingsTab'

export const metadata = { title: 'Share Links' }


export const revalidate = 0

export default async function ShareLinksHubPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireAdminSection('reports-admin')
  const access = await getAdminAccess()
  const canWrite = !!access && canEditSection(access, 'reports-admin')

  const sp = await searchParams
  const tab = normalizeShareTab(sp.tab)
  const showAll = sp.show === 'all'

  const heading = tab === 'settings'
    ? { title: 'Share Links — Settings', description: 'Control who can create public client-facing report links.' }
    : SHARE_KIND_UI[tab]

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
      <div>
        <h1 className="text-2xl font-bold text-gray-900">{heading.title}</h1>
        <p className="text-sm text-gray-500 mt-0.5">{heading.description}</p>
      </div>

      <ShareLinksTabBar active={tab} />

      {isShareKind(tab) ? (
        <ShareLinksTable
          kind={tab}
          rows={await loadShareLinkRows(tab, showAll)}
          canWrite={canWrite}
          showAll={showAll}
        />
      ) : (
        <SettingsTab canEdit={canEditSettings(access)} />
      )}
    </div>
  )
}
