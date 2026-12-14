// The server half of the Address flags panel, shared by the Accessibility tab and /dashboard/admin/address-flags: it proves the viewer is an active
// admin (any admin: owner 2026-12-05, no section check), reads HR's two lists through the database functions (which re-check the actor in SQL) and
// hands the panel one page of rows. The database cuts the page and reports each view's total (the API caps one call at 1,000 rows); the other tab's
// count is a one-row read of that view.
import { canEditSection, canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadGuardCityOptions } from '@/app/(auth)/accessibility/new/load-cities'
import { loadHrAddressList, type HrView } from '@/lib/accessibility/address-check/hr-loader'
import { loadContactDiffList } from '@/lib/accessibility/contact-differs/loader'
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
  // The address views ('cases' | 'needs_hr') read the address list; the contacts view reads its own list. Each view's count is a one-row read of it.
  const activeKey: HrView = view === 'needs-hr' ? 'needs_hr' : 'cases'
  const addressView = view !== 'contacts'
  const asked = parseInt(pageRaw ?? '1', 10)
  const wanted = Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_PAGE) : 1
  const pageAt = (p: number) => ({ limit: PER_PAGE, offset: (p - 1) * PER_PAGE })
  const one = { limit: 1, offset: 0 }
  // `first` = the active address page, or (contacts view) the one-row cases read that gives the cases count.
  const [first, casesOne, needsOne, contactsPage, cities] = await Promise.all([
    addressView ? loadHrAddressList(admin, access.userId, activeKey, pageAt(wanted)) : loadHrAddressList(admin, access.userId, 'cases', one),
    view === 'needs-hr' ? loadHrAddressList(admin, access.userId, 'cases', one) : null,
    view === 'needs-hr' ? null : loadHrAddressList(admin, access.userId, 'needs_hr', one),
    loadContactDiffList(admin, access.userId, view === 'contacts' ? pageAt(wanted) : one),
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
  const hrefFor = (v: FlagsView, page: number): string => {
    const p = new URLSearchParams(baseParams)
    if (v === 'needs-hr' || v === 'contacts') p.set('view', v)
    if (page > 1) p.set('page', String(page))
    const q = p.toString()
    return q ? `${basePath}?${q}` : basePath
  }
  // The contacts view: a page past the end is read again from page 1 for the total, then the last page (as the address views above).
  let contacts = contactsPage
  let contactsPageNo = wanted
  if (view === 'contacts' && 'ok' in contacts && contacts.rows.length === 0 && wanted > 1) {
    const top = await loadContactDiffList(admin, access.userId, pageAt(1))
    contactsPageNo = 1
    contacts = top
    if ('ok' in top && top.total !== null) {
      contactsPageNo = Math.max(1, Math.ceil(top.total / PER_PAGE))
      if (contactsPageNo > 1) contacts = await loadContactDiffList(admin, access.userId, pageAt(contactsPageNo))
    }
  }
  const countOf = (r: { total: number | null } | { error: string } | null): number | null => (r === null || 'error' in r ? null : r.total ?? 0)
  const shownPage = addressView ? page : contactsPageNo
  const loadOk = addressView ? 'ok' in active : 'ok' in contacts
  const total = countOf(addressView ? active : contacts) ?? 0
  const maxPage = Math.max(1, Math.ceil(total / PER_PAGE))
  const casesCount = view === 'needs-hr' ? countOf(casesOne) : view === 'cases' ? countOf(active) : countOf(first)
  const needsHrCount = view === 'needs-hr' ? countOf(active) : countOf(needsOne)
  const contactsCount = countOf(contacts)
  return (
    <AddressFlagsPanel
      view={view}
      rows={addressView && 'ok' in active ? active.rows : []}
      contactRows={view === 'contacts' && 'ok' in contacts ? contacts.rows : []}
      total={total}
      page={shownPage}
      perPage={PER_PAGE}
      prevHref={shownPage > 1 ? hrefFor(view, shownPage - 1) : null}
      nextHref={shownPage < maxPage ? hrefFor(view, shownPage + 1) : null}
      casesHref={hrefFor('cases', 1)}
      needsHrHref={hrefFor('needs-hr', 1)}
      contactsHref={hrefFor('contacts', 1)}
      casesCount={casesCount}
      needsHrCount={needsHrCount}
      contactsCount={contactsCount}
      canEditContacts={canEditSection(access, 'human-resources')}
      loadFailed={!loadOk}
      cityOptions={cities.options}
      cityDegraded={cities.degraded}
      canViewEmployees={canViewEmployees ?? canViewSection(access, 'human-resources')}
    />
  )
}
