// app/dashboard/admin/notifications/settings/page.tsx
import { getAdminContext } from '@/lib/auth'
import SettingsSectionTabs from '../../settings/SettingsSectionTabs'
import { createAdminClient } from '@/lib/supabase/admin'
import { SettingRow } from './SettingRow'
import { EmailViewFilter } from './EmailViewFilter'
import { PriorityFilter } from './PriorityFilter'
import { DepartmentFilter } from './DepartmentFilter'
import { SettingsSearch } from './SettingsSearch'
import { NoMatchState, SettingsResultBar } from './SettingsResultBar'
import { filterRows, hasActiveFilters, parseSettingsFilters, groupByPriority, priorityCounts, type SettingsSearchParams } from './settings-filter'
import { Panel } from '@/components/ui/panel'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import type { NotificationMetaRow } from '@/lib/notifications/registry-types'
import { EMAIL_CONTROL_META } from '@/lib/notifications/email-controls-meta'
import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { MasterPauseCard } from './MasterPauseCard'
import { getEmailPauseState } from '@/lib/notifications/email-pause'
import { mostRecent } from '@/lib/notifications/most-recent'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { getFailedByKind, getLastSentByKindFromLog, getSentByKind, getSuppressedByKind } from '@/lib/notifications/email-log'
import { getRequestNow } from '@/lib/datetime/request-now'
import { loadEmailDailyUsage } from '@/lib/notifications/email-daily-usage'
import { EmailUsageMeter } from './EmailUsageMeter'
import { getStaffingCensus } from '@/lib/notifications/staffing-census'
import { staticAudienceReach } from '@/lib/notifications/audience-reach'

export const metadata = { title: 'Notification rules (organisation)' }


export const dynamic = 'force-dynamic'
const PRIORITY_HEADING = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' } as const
const SOURCE_LABEL = { admin: 'Admin', personal: 'My items', supervisor: 'Supervisor' } as const

export default async function NotificationSettingsPage({
  searchParams,
}: {
  searchParams: Promise<SettingsSearchParams>
}) {
  const filters = parseSettingsFilters(await searchParams)

  const [{ isSuperAdmin }, access, pauseState, failedByKind, logLastSent, suppressedByKind, sentByKind, dailyUsage, census] = await Promise.all([
    getAdminContext(),
    getAdminAccess(),
    getEmailPauseState(),
    getFailedByKind(24),
    getLastSentByKindFromLog(),
    getSuppressedByKind(24),
    getSentByKind(),
    loadEmailDailyUsage(new Date(getRequestNow())),
    getStaffingCensus(),
  ])
  // Master pause + batch-test are editor-only (mirrors requireRegistryEditor in actions.ts).
  const canEditPause = Boolean(access?.isSuperAdmin || access?.isDepartmentManager)
  const admin = createAdminClient()
  // Rows come back grouped by source and topic; groupByPriority lays them out priority first, then by source and topic.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error: registryError } = await (admin as any).from('notification_registry')
    .select('*').order('source').order('topic')
  const allRows = (data ?? []) as NotificationMetaRow[]

  // Fetch the one real last-sent timestamp cursor (website leads digest).
  const lastSentKeys = Object.values(EMAIL_CONTROL_META)
    .map((d) => d.lastSentKey).filter(Boolean) as string[]
  const lastSentByKey = new Map<string, string>()
  if (lastSentKeys.length) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: settings } = await (admin as any).from('app_settings')
      .select('key, value').in('key', lastSentKeys)
    for (const r of (settings ?? []) as { key: string; value: string }[]) {
      lastSentByKey.set(r.key, r.value)
    }
  }

  // Real last-sent per kind (MAX email_sent_at across the 3 notification tables).
  const rpcByKind = new Map<string, string>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: lsRows } = await (admin as any).rpc('get_email_last_sent_by_kind')
  for (const r of (lsRows ?? []) as { source: string; key: string; last_sent_at: string }[]) {
    if (r.last_sent_at) rpcByKind.set(`${r.source}:${r.key}`, r.last_sent_at)
  }

  const mutedCount = allRows.filter((r) => !r.enabled).length
  const counts = priorityCounts(allRows, filters)
  const filtersActive = hasActiveFilters(filters)

  const rows = filterRows(allRows, filters)

  const sections = groupByPriority(rows)

  return (
    <div className={cn(DOCUMENT_PAGE, 'py-6')}>
      <SettingsSectionTabs isSuperAdmin={isSuperAdmin} isDepartmentManager={!!access?.isDepartmentManager} />
      {/* SettingsSectionTabs renders the page's one h1 ("App Settings"), as on the sibling settings pages. */}
      <div className="mb-6">
        <h2 className="text-lg font-semibold text-foreground">Notification rules</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Turn notifications on or off, choose channels, and control who receives each one. Changes apply immediately.
        </p>
      </div>
      <EmailUsageMeter usage={dailyUsage} />
      <MasterPauseCard paused={pauseState.paused} until={pauseState.until} canEdit={canEditPause} />
      <Panel title="Find a notification" className="mb-4">
        <div className="space-y-4">
          <div className="flex flex-wrap gap-x-8 gap-y-4">
            <EmailViewFilter current={filters.view} />
            <PriorityFilter current={filters.priority} counts={counts} />
          </div>
          <DepartmentFilter current={filters.dept} />
          <SettingsSearch current={filters.q} />
          <SettingsResultBar shown={rows.length} total={allRows.length} mutedCount={mutedCount} mutedActive={filters.mutedOnly} filtersActive={filtersActive} />
        </div>
      </Panel>
      {sections.map(({ priority, panels }) => (
        <section key={priority} aria-labelledby={`priority-${priority}`} className="mb-2">
          <h2 id={`priority-${priority}`} className="mb-3 text-lg font-semibold text-foreground">{PRIORITY_HEADING[priority]}</h2>
          {panels.map(({ source, topic, rows: list }) => (
            <Panel key={`${source}|${topic}`} titleAs="h3" title={`${SOURCE_LABEL[source as keyof typeof SOURCE_LABEL]} · ${topic}`} className="mb-4">
              <div className="divide-y">
                {list.map((r) => {
                  const desc = EMAIL_CONTROL_META[`${r.source}:${r.key}`]
                  const cursorIso = desc?.lastSentKey ? lastSentByKey.get(desc.lastSentKey) ?? null : null
                  const lastSentIso = mostRecent(
                    logLastSent.get(`${r.source}:${r.key}`) ?? null,
                    mostRecent(rpcByKind.get(`${r.source}:${r.key}`) ?? null, cursorIso),
                  )
                  const failedCount = failedByKind.get(`${r.source}:${r.key}`) ?? 0
                  const suppressedCount = suppressedByKind.get(`${r.source}:${r.key}`) ?? 0
                  const sent7dCount = sentByKind ? sentByKind.get(`${r.source}:${r.key}`) ?? 0 : undefined
                  return <SettingRow key={`${r.source}:${r.key}`} row={r} lastSentIso={lastSentIso} paused={pauseState.paused} failedCount={failedCount} suppressedCount={suppressedCount} sent7dCount={sent7dCount} reachesNobody={staticAudienceReach(r.audience, census).reachesNobody} />
                })}
              </div>
            </Panel>
          ))}
        </section>
      ))}
      {registryError ? (
        <LoadFailedAlert what="the notification rules" />
      ) : rows.length === 0 && (
        <Panel>
          {filtersActive
            ? <NoMatchState message="No notification rules match these filters." />
            : <EmptyState kind="nothing-yet" message="There are no notification rules yet." />}
        </Panel>
      )}
    </div>
  )
}
