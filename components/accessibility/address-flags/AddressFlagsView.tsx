// The server half of the Address flags panel, shared by the Accessibility tab and /dashboard/admin/address-flags: it proves the viewer is an active
// admin (any admin: owner 2026-12-05, no section check), reads HR's two lists through the database functions (which re-check the actor in SQL) and
// hands the panel one page of rows. The database cuts the page and reports each view's total (the API caps one call at 1,000 rows); the other tab's
// count is a one-row read of that view.
import { canEditSection, canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadGuardCityOptions } from '@/app/(auth)/accessibility/new/load-cities'
import { loadHrAddressList, type HrView } from '@/lib/accessibility/address-check/hr-loader'
import { loadOldSiteDiffList } from '@/lib/accessibility/old-site-differences/loader'
import { OLD_SITE_FIELD_PARAMS, parseOldSiteField, type FlagsView } from '@/lib/accessibility/config'
import type { OldSiteField, OldSiteFieldCounts } from '@/lib/accessibility/old-site-differences/types'
import AddressFlagsPanel from './AddressFlagsPanel'

const PER_PAGE = 25
// the function's p_offset is a PostgreSQL integer: a page number whose offset would pass it is the last page the offset can name (the past-the-end fallback below then opens the real last page)
const MAX_PAGE = Math.floor(2147483647 / PER_PAGE)

export default async function AddressFlagsView({ basePath, baseParams, view, pageRaw, fieldRaw, canViewEmployees }: {
  basePath: string
  /** Params every link keeps (the tab page carries `tab=flags`). */
  baseParams: Record<string, string>
  view: FlagsView
  pageRaw: string | undefined
  /** Raw ?field=: which field the Old site differences list is cut to (anything unknown = every field). */
  fieldRaw?: string | string[] | undefined
  /** The viewer may open HR profiles (the row menu links to them). */
  canViewEmployees?: boolean
}) {
  const access = await getAdminAccess()
  if (!access || !access.isAdmin || !access.isActive) {
    return <p className="text-sm text-muted-foreground">Only an admin can see address flags.</p>
  }
  const admin = createAdminClient()
  // The address views ('cases' | 'needs_hr') read the address list; the old-site view reads its own list. Each view's count is a one-row read of it.
  const activeKey: HrView = view === 'needs-hr' ? 'needs_hr' : 'cases'
  const addressView = view !== 'old-site'
  const asked = parseInt(pageRaw ?? '1', 10)
  const wanted = Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_PAGE) : 1
  const pageAt = (p: number) => ({ limit: PER_PAGE, offset: (p - 1) * PER_PAGE })
  const one = { limit: 1, offset: 0 }
  // the Field filter belongs to the old-site view only; the other views read the old-site list unfiltered, for the view tab's count
  const field = view === 'old-site' ? parseOldSiteField(fieldRaw) : null
  // `first` = the active address page, or (old-site view) the one-row cases read that gives the cases count.
  const [first, casesOne, needsOne, oldSitePage, cities] = await Promise.all([
    addressView ? loadHrAddressList(admin, access.userId, activeKey, pageAt(wanted)) : loadHrAddressList(admin, access.userId, 'cases', one),
    view === 'needs-hr' ? loadHrAddressList(admin, access.userId, 'cases', one) : null,
    view === 'needs-hr' ? null : loadHrAddressList(admin, access.userId, 'needs_hr', one),
    loadOldSiteDiffList(admin, access.userId, view === 'old-site' ? pageAt(wanted) : one, field),
    loadGuardCityOptions(),
  ])
  // A page past the end comes back empty and without a total: read page 1 for the total, then the last page.
  let active = first
  let page = wanted
  if (addressView && 'ok' in active && active.rows.length === 0 && wanted > 1) {
    const top = await loadHrAddressList(admin, access.userId, activeKey, pageAt(1))
    page = 1
    active = top
    if ('ok' in top && top.total !== null) {
      page = Math.max(1, Math.ceil(top.total / PER_PAGE))
      if (page > 1) active = await loadHrAddressList(admin, access.userId, activeKey, pageAt(page))
      else active = top
    }
  }
  // `f` (the Field filter) is kept only on old-site links that ask for it: the pager and the filter's own tabs; the three view tabs reset it
  const hrefFor = (v: FlagsView, page: number, f: OldSiteField | null = null): string => {
    const p = new URLSearchParams(baseParams)
    if (v === 'needs-hr' || v === 'old-site') p.set('view', v)
    if (v === 'old-site' && f) p.set('field', OLD_SITE_FIELD_PARAMS[f])
    if (page > 1) p.set('page', String(page))
    const q = p.toString()
    return q ? `${basePath}?${q}` : basePath
  }
  // The old-site view: a page past the end already carries the filtered total, so the last page is read straight away (nothing to read when the field is empty);
  // only a response without a total is read again from page 1 first.
  let oldSite = oldSitePage
  let oldSitePageNo = wanted
  if (view === 'old-site' && 'ok' in oldSite && oldSite.rows.length === 0 && wanted > 1) {
    let known = oldSite.total
    let haveTop = false
    if (known === null) {
      const top = await loadOldSiteDiffList(admin, access.userId, pageAt(1), field)
      oldSite = top
      haveTop = true
      known = 'ok' in top ? top.total : null
    }
    oldSitePageNo = known === null ? 1 : Math.max(1, Math.ceil(known / PER_PAGE))
    // page 1 already read by the fallback is not read a second time
    if (known !== null && known > 0 && !(haveTop && oldSitePageNo === 1)) oldSite = await loadOldSiteDiffList(admin, access.userId, pageAt(oldSitePageNo), field)
  }
  const countOf = (r: { total: number | null } | { error: string } | null): number | null => (r === null || 'error' in r ? null : r.total ?? 0)
  const shownPage = addressView ? page : oldSitePageNo
  const loadOk = addressView ? 'ok' in active : 'ok' in oldSite
  const total = countOf(addressView ? active : oldSite) ?? 0
  const maxPage = Math.max(1, Math.ceil(total / PER_PAGE))
  const casesCount = view === 'needs-hr' ? countOf(casesOne) : view === 'cases' ? countOf(active) : countOf(first)
  const needsHrCount = view === 'needs-hr' ? countOf(active) : countOf(needsOne)
  // the view tab counts the whole old-site list whatever the filter (the sum of the three field counts); the panel's own count is the filtered total
  const oldSiteCounts: OldSiteFieldCounts | null = 'ok' in oldSite ? oldSite.counts : null
  const oldSiteCount = oldSiteCounts ? oldSiteCounts.contact + oldSiteCounts.civilStatus + oldSiteCounts.address : countOf(oldSite)
  return (
    <AddressFlagsPanel
      view={view}
      rows={addressView && 'ok' in active ? active.rows : []}
      oldSiteRows={view === 'old-site' && 'ok' in oldSite ? oldSite.rows : []}
      total={total}
      page={shownPage}
      perPage={PER_PAGE}
      prevHref={shownPage > 1 ? hrefFor(view, shownPage - 1, field) : null}
      nextHref={shownPage < maxPage ? hrefFor(view, shownPage + 1, field) : null}
      casesHref={hrefFor('cases', 1)}
      needsHrHref={hrefFor('needs-hr', 1)}
      oldSiteHref={hrefFor('old-site', 1)}
      casesCount={casesCount}
      needsHrCount={needsHrCount}
      oldSiteCount={oldSiteCount}
      oldSiteCounts={oldSiteCounts}
      oldSiteField={field}
      oldSiteFieldHrefs={{ all: hrefFor('old-site', 1), contact: hrefFor('old-site', 1, 'contact'), civil_status: hrefFor('old-site', 1, 'civil_status'), address: hrefFor('old-site', 1, 'address') }}
      canEditOldSite={canEditSection(access, 'human-resources')}
      loadFailed={!loadOk}
      cityOptions={cities.options}
      cityDegraded={cities.degraded}
      canViewEmployees={canViewEmployees ?? canViewSection(access, 'human-resources')}
    />
  )
}
