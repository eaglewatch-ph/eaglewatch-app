import type { LucideIcon } from 'lucide-react'
import {
  LayoutDashboard, Users, ClipboardList, Bell, MoreHorizontal,
  LayoutGrid, TrendingDown, ClipboardCheck, GraduationCap, FileText, ListChecks, ArrowRightLeft,
  BookOpen, FileWarning, AlertTriangle, ShieldCheck, MapPin,
} from 'lucide-react'

import { GUARD_GUIDE_PATH, SUPERVISOR_GUIDE_HREF } from '@/lib/guard-guide/paths'

export const PORTAL_BASE = '/dashboard/supervisors-portal'
const BASE = PORTAL_BASE

// Defined in lib/guard-guide/paths.ts (so lib/nav needs no component import); re-exported for existing importers.
export { GUARD_GUIDE_PATH, SUPERVISOR_GUIDE_HREF }

export type PortalNavKey = 'today' | 'guards' | 'time' | 'site' | 'inbox' | 'help'

/** The groups that open a second row, in order. Desktop row 1 and the More sheet's headings both read these names. */
export const PORTAL_GROUPS = [['guards', 'Guards'], ['time', 'Duty Hours'], ['site', 'Site Records']] as const

export type PortalTab = {
  label: string
  /** Desktop top-strip label when it differs from the compact mobile label. */
  desktopLabel?: string
  basePath: string
  /** Where the tab goes when that differs from `basePath` (a #fragment); `basePath` alone drives the highlight and the hide rule. */
  href?: string
  icon: LucideIcon
  /** 'primary' = always-visible bottom-bar slot; 'more' = inside the More sheet. */
  group: 'primary' | 'more'
  /** Which of the portal's groups the tab belongs to (desktop row 1, More-sheet headings). */
  nav: PortalNavKey
  isRequests?: boolean
  isNotifications?: boolean
  /** 201 Files tab — badge shows the scoped expiring-docs guard count. */
  isDoc201?: boolean
}

/**
 * Single source of truth for BOTH the desktop top strip and the mobile
 * bottom bar. Order here = render order. The Dashboard tab (the portal root)
 * leads both bars; the bottom bar renders the 5 primary slots and folds the
 * `more` tabs into the "More" sheet.
 */
export const PORTAL_TABS: PortalTab[] = [
  { label: 'Dashboard',         basePath: BASE,                       icon: LayoutDashboard, group: 'primary', nav: 'today' },
  { label: 'Roster',            desktopLabel: 'Manpower Roster',      basePath: `${BASE}/roster`,           icon: Users,          group: 'primary', nav: 'guards' },
  { label: 'Movements',         desktopLabel: 'Movements & Requests', basePath: `${BASE}/movements-requests`, icon: ArrowRightLeft, group: 'more', nav: 'guards', isRequests: true },
  { label: 'Daily Reports',     desktopLabel: 'Daily Reports (DAR)',  basePath: `${BASE}/daily-reports`,    icon: ClipboardList,  group: 'primary', nav: 'time' },
  { label: 'Inspections',       basePath: `${BASE}/inspections`,      icon: ListChecks,     group: 'more', nav: 'site' },
  { label: 'Inbox',             basePath: `${BASE}/notifications`,    icon: Bell,           group: 'primary', nav: 'inbox', isNotifications: true },
  { label: 'Manhour Chart (DMC)', basePath: `${BASE}/dmc`,              icon: LayoutGrid,     group: 'more', nav: 'time' },
  { label: 'Manhour Deviation', basePath: `${BASE}/manhour-deviation`,icon: TrendingDown,   group: 'more', nav: 'time' },
  { label: 'Manhour Audits',    basePath: `${BASE}/manhour-audits`,   icon: ClipboardCheck, group: 'more', nav: 'time' },
  { label: 'Training',          basePath: `${BASE}/training`,         icon: GraduationCap,  group: 'more', nav: 'guards' },
  { label: '201 Files',         basePath: `${BASE}/expiring-files`,   icon: FileWarning,    group: 'more', nav: 'guards', isDoc201: true },
  { label: 'Addresses',        desktopLabel: 'Addresses to confirm', basePath: `${BASE}/addresses`, icon: MapPin, group: 'more', nav: 'guards' },
  // The same list as the SA portal's Critical Incidents page, inside this frame. RLS and that page's own gate
  // scope a supervisor to cases they filed/own plus anything an admin shared at the widest tier (D15b), never
  // the full org list, hence "My Critical Incidents" rather than a bare "Critical Incidents".
  { label: 'My Critical Incidents', basePath: `${BASE}/critical-incidents`, icon: AlertTriangle, group: 'more', nav: 'site' },
  { label: 'Duty Detail Order', basePath: `${BASE}/ddo`,              icon: FileText,       group: 'more', nav: 'site' },
  // Mobile label says "Portal Guide" so it cannot be mistaken for the Supervisor Guide row right below it.
  { label: 'Portal Guide',      desktopLabel: 'Portal Guide',         basePath: `${BASE}/guide`,            icon: BookOpen,       group: 'more', nav: 'help' },
  // The same guide page, opened at the supervisors' group (the sidebar's Supervisor → Supervisor Guide). Hidden by
  // guideHiddenPaths. basePath stays the bare path so the active highlight and the hide rule match; href carries the anchor.
  { label: 'Supervisor Guide',  basePath: GUARD_GUIDE_PATH, href: SUPERVISOR_GUIDE_HREF, icon: ShieldCheck, group: 'more', nav: 'help' },
]

const BY_PATH = new Map(PORTAL_TABS.map((t) => [t.basePath, t]))
/** Desktop tabs in group order (row 2 shows one group at a time). The guides are not here: the desktop bar pins the
 *  Portal Guide (GUIDE_TAB) at the right edge, the Supervisor Guide lives in the sidebar, phones have both in More. */
export const TOP_STRIP_TABS: PortalTab[] = [
  `${BASE}`,
  `${BASE}/roster`,
  `${BASE}/movements-requests`,
  `${BASE}/expiring-files`,
  `${BASE}/addresses`,
  `${BASE}/training`,
  `${BASE}/daily-reports`,
  `${BASE}/dmc`,
  `${BASE}/manhour-deviation`,
  `${BASE}/manhour-audits`,
  `${BASE}/inspections`,
  `${BASE}/ddo`,
  `${BASE}/critical-incidents`,
  `${BASE}/notifications`,
].map((p) => BY_PATH.get(p)!)

/** The Guide tab, pinned at the right edge of the desktop strip so it never scrolls away. */
export const GUIDE_TAB: PortalTab = BY_PATH.get(`${BASE}/guide`)!

/**
 * Paths to hide for the Guard Guide row. Pure and separate from the layout's
 * inspection rule on purpose: that rule has fail-visible exits (admin, zero
 * detachments, query error) that must never decide whether a link to a page the
 * viewer cannot open is shown. `show` is canShowGuideLink(roles, access).
 */
export function guideHiddenPaths(show: boolean): string[] {
  return show ? [] : [GUARD_GUIDE_PATH]
}

/** The 5 primary slots for the mobile bottom bar (Home, Roster, Daily Reports, Inbox, then the "More" launcher is appended in the component). */
export const BOTTOM_PRIMARY_TABS = PORTAL_TABS.filter((t) => t.group === 'primary')

/** The destinations inside the "More" sheet. */
export const MORE_TABS = PORTAL_TABS.filter((t) => t.group === 'more')

/** Active-state test shared by both bars. Home is exact-match (it's the root); everything else is prefix-match.
 *  A guard's profile belongs to the Roster. */
export function isTabActive(tab: Pick<PortalTab, 'basePath'>, pathname: string): boolean {
  if (tab.basePath === BASE) return pathname === BASE
  if (tab.basePath === `${BASE}/roster` && pathname.startsWith(`${BASE}/guards/`)) return true
  return pathname.startsWith(tab.basePath)
}

/** True when the current route is one of the More-sheet destinations. */
export function isMoreActive(pathname: string): boolean {
  return MORE_TABS.some((t) => pathname.startsWith(t.basePath))
}

/** The More sheet's headings, in order; each lists the sheet's own rows of that group. */
export const MORE_SECTIONS: { label: string; tabs: PortalTab[] }[] = (
  [...PORTAL_GROUPS, ['help', 'Help']] as const
).map(([key, label]) => ({
  label,
  tabs: [...TOP_STRIP_TABS, ...PORTAL_TABS.filter((t) => t.nav === 'help')].filter((t) => t.nav === key && t.group === 'more'),
}))

/** Where a header pick leaves you: a tab's own page stays put; a page under a tab (a form, a dated DAR) goes to that
 *  tab's page with the new scope, so it never shows the old site's form. Trends is a view of its own and stays. */
export function portalPickPath(pathname: string): string {
  if (pathname === `${BASE}/manhour-audits/trends`) return pathname
  if (pathname.startsWith(`${BASE}/guards/`)) return `${BASE}/roster`
  const tab = TOP_STRIP_TABS.concat(GUIDE_TAB).find(
    (t) => t.basePath !== BASE && (pathname === t.basePath || pathname.startsWith(`${t.basePath}/`)),
  )
  return tab?.basePath ?? BASE
}

/**
 * Params that point at a row, a record or a page of the OLD site, so a new pick must not carry them (page filters such
 * as tab, q, period, status, month, window or sort stay). Read by: `req` roster, `guard` 201 Files and the DAR,
 * `row` Training, `detachment` 201 Files' site filter, `filed`/`start`/`end` Daily Reports' "just filed" banner,
 * `post` inspection filing, `case` the incident quick-look sheet. Page numbers are `page` or `<table>_page`.
 * `dets` (the Roster's several-sites selection) is dropped by every pick: the pick replaces it.
 */
const OLD_SITE_PARAMS = ['dets', 'page', 'req', 'guard', 'row', 'detachment', 'filed', 'start', 'end', 'post', 'case']

/** Apply one header pick to a query, in place. A null value removes the key. */
export function applyScopePick(query: URLSearchParams, change: Record<string, string | null>): void {
  for (const key of [...query.keys()]) {
    if (OLD_SITE_PARAMS.includes(key) || key.endsWith('_page')) query.delete(key)
  }
  for (const [key, value] of Object.entries(change)) {
    if (value) query.set(key, value)
    else query.delete(key)
  }
}

/**
 * The portal scope params. `det` is a single detachment, `dets` the
 * comma-joined multi-detachment selection written by DetachmentBubblePicker;
 * `sup` / `client` / `view` are the header's other three axes. Kept in one
 * place because every "carry the scope forward" site must agree on the list —
 * roster/page.tsx and expiring-files/page.tsx build the same set by hand.
 */
export const PORTAL_SCOPE_KEYS = ['det', 'dets', 'sup', 'client', 'view'] as const

/**
 * The scope querystring carried across tabs so the selected
 * supervisor/detachment/client persists as you move between sections (e.g.
 * pick a supervisor → land on the Dashboard → click Roster and still see that
 * supervisor).
 *
 * EVERY tab carries it, including the two global surfaces (Notifications,
 * Guide). Those pages take no searchParams at all, so the params are inert
 * there — but the URL is where the portal scope LIVES, so a tab that dropped
 * them wiped the header's filters and, worse, left every other tab's href
 * unscoped for the rest of the session. Notifications is a primary slot on
 * both bars, so that was one tap away at all times.
 */
export function portalScopeQuery(params: URLSearchParams): string {
  const next = new URLSearchParams()
  for (const key of PORTAL_SCOPE_KEYS) {
    const v = params.get(key)
    if (v) next.set(key, v)
  }
  const s = next.toString()
  return s ? `?${s}` : ''
}

/**
 * The href for one tab in either bar. Both bars call THIS rather than
 * concatenating themselves, so there is exactly one place a tab could ever
 * opt out of the scope again — and one place the regression test can pin.
 */
export function portalTabHref(tab: Pick<PortalTab, 'basePath' | 'href'>, params: URLSearchParams): string {
  // A tab's #fragment (the Supervisor Guide anchor) goes after the query, where the browser reads it.
  const hash = tab.href?.includes('#') ? `#${tab.href.split('#')[1]}` : ''
  return `${tab.basePath}${portalScopeQuery(params)}${hash}`
}

/**
 * Server-side twin of `portalScopeQuery` for pages that build their own
 * in-portal hrefs from an awaited `searchParams` object. Returns `''` (not
 * `'?'`) when nothing is scoped, and takes `extra` for the destination's own
 * params (`?det=…&post=…`), which win over a same-named scope key.
 *
 * Use it for ANY link or redirect that lands on another supervisors-portal
 * route: the scope lives in the URL, so a hand-built `?det=…` silently drops
 * the supervisor / client / view-as axes and the header goes blank on arrival.
 */
export function portalScopeHref(
  path: string,
  params: Record<string, string | undefined>,
  extra?: Record<string, string | undefined>,
): string {
  const next = new URLSearchParams()
  for (const key of PORTAL_SCOPE_KEYS) {
    const v = params[key]
    if (v) next.set(key, v)
  }
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (v) next.set(k, v); else next.delete(k)
  }
  const s = next.toString()
  return s ? `${path}?${s}` : path
}

/**
 * A form that POSTs to a server action loses the URL, so the portal scope has
 * to ride along in the body. These two are the round trip: the form renders
 * one hidden input per set key, the action reads them back into the shape
 * `portalScopeHref` takes.
 *
 * The prefix keeps them from ever colliding with a form's own field named
 * `det` / `view`.
 */
export const PORTAL_SCOPE_FORM_PREFIX = 'scope_'

/** `{ det: 'abc', view: 'x' }` → `[['scope_det','abc'], ['scope_view','x']]`.
 *  Unset keys are omitted so an empty scope adds no inputs at all. */
export function portalScopeFormEntries(
  params: Record<string, string | undefined>,
): [string, string][] {
  const out: [string, string][] = []
  for (const key of PORTAL_SCOPE_KEYS) {
    const v = params[key]
    if (v) out.push([`${PORTAL_SCOPE_FORM_PREFIX}${key}`, v])
  }
  return out
}

/** Inverse of portalScopeFormEntries — reads the scope back off a FormData. */
export function readPortalScope(formData: FormData): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const key of PORTAL_SCOPE_KEYS) {
    const v = formData.get(`${PORTAL_SCOPE_FORM_PREFIX}${key}`)
    if (typeof v === 'string' && v) out[key] = v
  }
  return out
}

/** Screen-reader wording for the two 201 Files badges — shared so both bars
 *  say the same thing (counts are GUARDS, not documents). */
export const DOC201_EXPIRED_BADGE_LABEL = 'guards with an expired 201 document'
export const DOC201_EXPIRING_BADGE_LABEL = 'guards with a 201 document expiring soon'

/** Screen-reader wording for the total below, the same on both bars. */
export const ATTENTION_BADGE_LABEL = 'pending requests and guards with an expired 201 document'

/**
 * The one total behind the closed Guards group (desktop) and the More button (phone): pending requests plus guards with
 * an EXPIRED 201 document, counted only for the tabs passed in. "Expiring soon" is left out of the sum (a guard with one
 * expired and one expiring paper would count twice); its amber badge stays on the 201 Files row itself.
 */
export function attentionCount(
  tabs: Pick<PortalTab, 'isRequests' | 'isDoc201'>[],
  counts: { pendingRequests: number; expiredDocs: number },
): number {
  return (tabs.some((t) => t.isRequests) ? counts.pendingRequests : 0) + (tabs.some((t) => t.isDoc201) ? counts.expiredDocs : 0)
}

/**
 * Small count pill used on both bars. Returns null when count is 0.
 *
 * `tone` mirrors the roster's Doc201PillGroup: rose = already expired (a
 * debt), amber = expiring inside the window (a deadline). Both are the 700
 * shade so the white 10px number reaches 4.5:1. `label` supplies
 * the screen-reader wording — two adjacent bare numbers on the 201 Files tab
 * are meaningless without it.
 */
export function TabBadge({
  count,
  tone = 'rose',
  label,
}: {
  count: number
  tone?: 'rose' | 'amber'
  label?: string
}) {
  if (count <= 0) return null
  const shown = count > 99 ? '99+' : String(count)
  return (
    // `relative` is load-bearing. The screen-reader copy below is `sr-only`
    // — position:absolute — and with no positioned ancestor it escaped the
    // desktop tab strip's own overflow-x scroller. The Inbox tab sits
    // past the strip's right edge, so whenever a supervisor had unread
    // notifications that invisible 1px span stretched the WHOLE page sideways
    // (+558px at 1280px wide; a supervisor with 41 unread, 2026-10-06). Anchoring it
    // to the badge keeps it inside whatever box the badge is in.
    <span
      className={`relative min-w-[18px] h-[18px] px-1 rounded-full text-white text-[10px] font-semibold leading-[18px] text-center ${
        tone === 'amber' ? 'bg-amber-700' : 'bg-rose-700'
      }`}
      title={label}
    >
      <span aria-hidden="true">{shown}</span>
      <span className="sr-only">{label ? `${shown} ${label}` : shown}</span>
    </span>
  )
}
