// The server half of the Address flags panel, shared by the Accessibility tab and /dashboard/admin/address-flags: it proves the viewer is an active
// admin (any admin: owner 2026-12-05, no section check), reads HR's two lists through the database functions (which re-check the actor in SQL) and
// hands the panel one page of rows. The database cuts the page and reports each view's total (the API caps one call at 1,000 rows); the other tab's
// count is a one-row read of that view.
import { canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadGuardCityOptions } from '@/app/(auth)/accessibility/new/load-cities'
import { loadHrAddressList, type HrView } from '@/lib/accessibility/address-check/hr-loader'
import type { FlagsView } from '@/lib/accessibility/config'
import AddressFlagsPanel from './AddressFlagsPanel'

const PER_PAGE = 25
// the function's p_offset is a PostgreSQL integer: a page number whose offset would pass it is the last page the offset can name (the past-the-end fallback below then opens the real last page)
const MAX_PAGE = Math.floor(2147483647 / PER_PAGE)

export default async function AddressFlagsView({ basePath, baseParams, view, pageRaw, canViewEmployees }: {
  basePath: string
  /** Params every link keeps (the tab page carries `tab=flags`). */
  baseParams: Record<string, string>
  view: FlagsView
  pageRaw: string | undefined
  /** The viewer may open HR profiles (the row menu links to them). */
  canViewEmployees?: boolean
}) {
  const access = await getAdminAccess()
  if (!access || !access.isAdmin || !access.isActive) {
    return <p className="text-sm text-muted-foreground">Only an admin can see address flags.</p>
  }
  const admin = createAdminClient()
  const activeKey: HrView = view === 'cases' ? 'cases' : 'needs_hr'
  const otherKey: HrView = view === 'cases' ? 'needs_hr' : 'cases'
  const asked = parseInt(pageRaw ?? '1', 10)
  const wanted = Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_PAGE) : 1
  const pageAt = (p: number) => ({ limit: PER_PAGE, offset: (p - 1) * PER_PAGE })
  const [first, other, cities] = await Promise.all([
    loadHrAddressList(admin, access.userId, activeKey, pageAt(wanted)),
    loadHrAddressList(admin, access.userId, otherKey, { limit: 1, offset: 0 }),
    loadGuardCityOptions(),
  ])
  // A page past the end comes back empty and without a total: read page 1 for the total, then the last page.
  let active = first
  let page = wanted
  if ('ok' in active && active.rows.length === 0 && wanted > 1) {
    const top = await loadHrAddressList(admin, access.userId, activeKey, pageAt(1))
    page = 1
    active = top
    if ('ok' in top && top.total !== null) {
      page = Math.max(1, Math.ceil(top.total / PER_PAGE))
      if (page > 1) active = await loadHrAddressList(admin, access.userId, activeKey, pageAt(page))
      else active = top
    }
  }
  const hrefFor = (v: FlagsView, page: number): string => {
    const p = new URLSearchParams(baseParams)
    if (v === 'needs-hr') p.set('view', 'needs-hr')
    if (page > 1) p.set('page', String(page))
    const q = p.toString()
    return q ? `${basePath}?${q}` : basePath
  }
  const total = 'ok' in active ? active.total ?? 0 : 0
  const maxPage = Math.max(1, Math.ceil(total / PER_PAGE))
  const countOf = (r: typeof first): number | null => ('ok' in r ? r.total ?? 0 : null)
  const activeCount = 'ok' in active ? total : null
  const otherCount = countOf(other)
  return (
    <AddressFlagsPanel
      view={view}
      rows={'ok' in active ? active.rows : []}
      total={total}
      page={page}
      perPage={PER_PAGE}
      prevHref={page > 1 ? hrefFor(view, page - 1) : null}
      nextHref={page < maxPage ? hrefFor(view, page + 1) : null}
      casesHref={hrefFor('cases', 1)}
      needsHrHref={hrefFor('needs-hr', 1)}
      casesCount={view === 'cases' ? activeCount : otherCount}
      needsHrCount={view === 'cases' ? otherCount : activeCount}
      loadFailed={!('ok' in active)}
      cityOptions={cities.options}
      cityDegraded={cities.degraded}
      canViewEmployees={canViewEmployees ?? canViewSection(access, 'human-resources')}
    />
  )
}
