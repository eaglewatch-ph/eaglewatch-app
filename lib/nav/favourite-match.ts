// Which palette page the current URL IS (the breadcrumb star, the Cmd-K
// "this page" commands) and when a favourite row lights (sidebar). One file
// so the two cannot drift.

import { isNavLinkActive } from './active'
import { allNavLinks, type NavLink } from './admin-nav'
import { HUBS, type HubTab } from './hubs'

// A #fragment never reaches the server or usePathname(), so it is not part of which page the URL is
// (the Supervisor / SA Guide pages are the guide path plus an anchor).
function split(href: string): { path: string; query: URLSearchParams | null } {
  const h = href.indexOf('#')
  const bare = h < 0 ? href : href.slice(0, h)
  const i = bare.indexOf('?')
  return i < 0 ? { path: bare, query: null } : { path: bare.slice(0, i), query: new URLSearchParams(bare.slice(i + 1)) }
}
function params(search: string): URLSearchParams {
  return new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
}
function sameParams(a: URLSearchParams, b: URLSearchParams): boolean {
  const norm = (p: URLSearchParams) => [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('&')
  return norm(a) === norm(b)
}

export function pageFor<P extends { href: string }>(pathname: string, search: string, pages: readonly P[]): P | null {
  const cur = params(search)
  for (const p of pages) {
    const { path, query } = split(p.href)
    if (query && path === pathname && sameParams(query, cur)) return p
  }
  for (const p of pages) {
    const { path, query } = split(p.href)
    if (!query && path === pathname) return p
  }
  return null
}

// Pages a viewer holds ONLY with a #anchor (a supervisor's Supervisor Guide), keyed by their bare path: a pin saved
// as the bare path (when the page was one shared row for everybody) carries over to that anchored page. A viewer who
// still has the bare page keeps it: the caller tries the bare href first.
export function anchoredPageByBareHref(pages: readonly { href: string }[]): Map<string, string> {
  const have = new Set(pages.map((p) => p.href))
  const out = new Map<string, string>()
  for (const { href } of pages) {
    const h = href.indexOf('#')
    if (h < 0) continue
    const bare = href.slice(0, h)
    if (!have.has(bare) && !out.has(bare)) out.set(bare, href)
  }
  return out
}

// A plain favourite lights exactly when its sidebar row would: the nav link
// that carries the href decides (exactMatch / matchPrefixes / excludePrefixes
// — e.g. Dashboard is exactMatch, or it would light on every admin page).
// First link wins; duplicates of an href (Biometrics Audit) share rules.
const NAV_LINK_BY_HREF = new Map<string, NavLink>()
for (const link of allNavLinks()) if (!NAV_LINK_BY_HREF.has(link.href)) NAV_LINK_BY_HREF.set(link.href, link)

// A favourite of a hub TAB (a Cmd-K page such as Discipline Cases, DAR or Training Curricula) is that
// tab, not the hub: the hub's sidebar row lights on every tab, a favourite only on its own. The deepest
// tab whose path the URL is under decides; the link's exactMatch still keeps sub-pages (a Companies
// import) from lighting it.
const HUB_TABS_BY_HREF = new Map<string, readonly HubTab[]>()
for (const hub of Object.values(HUBS)) for (const t of hub.tabs) HUB_TABS_BY_HREF.set(t.href, hub.tabs)

function hubTabFavouriteActive(href: string, tabs: readonly HubTab[], pathname: string): boolean {
  const under = (p: string) => pathname === p || pathname.startsWith(p + '/')
  let best: { tab: (typeof tabs)[number]; len: number; exact: boolean } | null = null
  for (const t of tabs) {
    for (const p of [t.href, ...(t.also ?? [])]) {
      if (under(p) && (!best || p.length > best.len)) best = { tab: t, len: p.length, exact: pathname === p }
    }
  }
  if (!best || best.tab.href !== href) return false
  return best.exact || !NAV_LINK_BY_HREF.get(href)?.exactMatch
}

// Favourite-only exclusions: an explicit list of PARENT -> NESTED pairs where pinning both must light only
// the nested one. The Supervisors Portal SIDEBAR ROW lights on its Guide (a pinned tab of the portal's own
// strip), Guard Movement's row lights on Out Guards, and the IDOF Command Center row lights on its four
// child pages (owner OK'd these pairs in #1802). A general "deeper nav link wins" rule was tried and
// rejected: it also changed the Guard Movement / IDOF / Sound-off favourites on their other sub-pages
// (Guard Movement `/[id]/print`, IDOF History Log), which must keep lighting the parent.
const FAVOURITE_YIELDS_TO: Readonly<Record<string, readonly string[]>> = {
  '/dashboard/supervisors-portal': ['/dashboard/supervisors-portal/guide'],
  '/dashboard/admin/deployment/guard-movement': ['/dashboard/admin/deployment/guard-movement/tracker'],
  '/dashboard/admin/clients/idof': [
    '/dashboard/admin/clients/idof/augmentation',
    '/dashboard/admin/clients/idof/post-proposals',
    '/dashboard/admin/clients/idof/waiting-on-accounting',
    '/dashboard/admin/clients/idof/shift-changes',
  ],
}

export function isFavouriteActive(href: string, pathname: string, search: string): boolean {
  const { path, query } = split(href)
  if (query) return path === pathname && sameParams(query, params(search))
  const tabs = HUB_TABS_BY_HREF.get(href)
  if (tabs) return hubTabFavouriteActive(href, tabs, pathname)
  const link = NAV_LINK_BY_HREF.get(href)
  if (link) {
    const yields = FAVOURITE_YIELDS_TO[href]?.some((p) => pathname === p || pathname.startsWith(p + '/'))
    return !yields && isNavLinkActive(pathname, link)
  }
  // Not a sidebar page: plain prefix rule.
  return pathname === href || pathname.startsWith(href + '/')
}
