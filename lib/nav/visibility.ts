// lib/nav/visibility.ts
//
// The sidebar's visibility rules as pure predicates, so the sidebar and the
// Cmd-K page list (lib/cmdk/pages.ts pagesForNav) cannot drift.
// Lifted verbatim from Sidebar.renderLink / renderGroup / renderSection and
// GatedNavItem. `canView` is canSeeSectionLink(access, key) for admins
// (canViewSection plus the one reports-sa exception for an admin holding the
// `sa` role) and () => false for everyone else (the sidebar passes
// access = null for non-admins, and canSeeSectionLink(null, …) is false).
import { sectionKeyForPath } from '@/lib/admin-rbac/sections'
import { hasRole } from '@/lib/roles'
import { HUBS, hubTabOpenable } from '@/lib/nav/hubs'
import { GUARD_GUIDE_PATH } from '@/lib/guard-guide/paths'
import { guideAudience } from '@/lib/guard-guide/audience'
import { NAV_SECTIONS, isGroup, type NavGroupDef, type NavLink, type NavSection } from '@/lib/nav/admin-nav'
import type { UserRole } from '@/types/auth'

export type NavViewer = {
  roles: UserRole[]
  isAdmin: boolean
  isSuperAdmin: boolean
  arrivalEnabled: boolean
  /** The Guard Guide is reachable: GUARD_GUIDE_ENABLED is on, or the viewer is the admin tier. */
  guideVisible: boolean
  /** May open 7th-Day Approvals; absent = the row stays hidden. */
  sevenDayDecider?: boolean
  canView: (sectionKey: string) => boolean
}

function hrefViewable(href: string, v: NavViewer): boolean {
  const k = sectionKeyForPath(href.split(/[?#]/)[0])
  return !k || v.canView(k)
}

export function isLinkVisible(l: NavLink, v: NavViewer, opts: { palette?: boolean } = {}): boolean {
  if (opts.palette ? l.palette === false : l.paletteOnly) return false
  if (l.adminOnly && !v.isAdmin) return false
  if (l.superAdminOnly && !v.isSuperAdmin) return false
  if (l.guardOnly && !hasRole(v.roles, 'guard')) return false
  if (l.requiresArrival && !v.arrivalEnabled) return false
  if (l.requiresGuide && !v.guideVisible) return false
  if (l.requiresSevenDayDecide && !v.sevenDayDecider) return false
  if (l.alsoNeedsAnyView && !l.alsoNeedsAnyView.some((k) => v.canView(k))) return false
  // The sidebar row is for viewers without the other home (e.g. Old Scans: HR-only admins; the rest use the 201 Files Audit tab).
  if (!opts.palette && l.hiddenWhenViewable && hrefViewable(l.hiddenWhenViewable, v)) return false
  if (l.gated) {
    // A hub entry shows in the sidebar when ANY of its tabs is openable (effective predicate: every layout
    // gate above the page too); other gated links by the section of their href(s). The palette lists the
    // row under its own href, so there it needs THAT tab openable (the other tabs have their own jumps).
    let open: boolean
    if (l.hub) {
      const tabs = HUBS[l.hub].tabs
      const own = opts.palette ? tabs.find((t) => t.href === l.href) : undefined
      open = own ? hubTabOpenable(own, v) : tabs.some((t) => hubTabOpenable(t, v))
    } else {
      // A palette jump to a hub tab (Unsigned DMC) opens that tab's page, so it needs the tab's full effective gate (manhour layout
      // AND the tab's own section), not just the section of its href: Clients access shows the Manhour group but not the page.
      const jump = opts.palette ? Object.values(HUBS).flatMap((h) => h.tabs).find((t) => t.href === l.href) : undefined
      open = jump ? hubTabOpenable(jump, v) : (l.gateHrefs ?? [l.href]).some((h) => hrefViewable(h, v))
    }
    if (!open) return false
  } else if (v.isAdmin && !hrefViewable(l.href, v)) {
    // An ungated link under a section key (SA Payroll Approval in the ungated Management group) must
    // still honour a restricted admin: the group-level gate alone left it in the sidebar.
    // Non-admins are authorised by role and carry canView = () => false, so they never reach this.
    return false
  }
  return true
}

/** Where a gated link goes for this viewer: its own href, or — for a hub entry whose
 *  tabs sit in different sections (`gateHrefs`) — the first tab they can open, so the
 *  entry never lands on a page that bounces them. Highlighting still keys off `href`. */
export function linkTarget(l: NavLink, v: NavViewer): string {
  if (l.gated && l.hub) return HUBS[l.hub].tabs.find((t) => hubTabOpenable(t, v))?.href ?? l.href
  if (!l.gated || !l.gateHrefs) return l.href
  return l.gateHrefs.find((h) => hrefViewable(h, v)) ?? l.href
}

/** The group's paths minus Arrival / Guard Guide paths while their switches are off. */
function switchedPaths(g: NavGroupDef, v: NavViewer): string[] {
  const arrival = new Set(g.items.filter((i) => i.requiresArrival).map((i) => i.href))
  const guide = new Set(g.items.filter((i) => i.requiresGuide).map((i) => i.href.split('#')[0]))
  return g.paths.filter((p) => (v.arrivalEnabled || !arrival.has(p)) && (v.guideVisible || !guide.has(p)))
}

/** The label of the group whose guide row lights on the guide pages, or null when the viewer sees no guide row. The guide
 *  is ONE page that several groups link to (Guard Guide, Supervisor Guide, SA Guide); exactly one row and its header light
 *  on it (issue #2018). The row matches the viewer's guide audience, so the sidebar agrees with the page heading
 *  (guideTitle): the supervisor audience (supervisor, sa, admin tier) gets the first visible group, in sidebar order, held
 *  by the supervisor or sa role (so a guard + supervisor lights Supervisor, not Guard); the guard audience, and a supervisor
 *  audience with no such group, gets the first visible group with a guide row. Two known label-only mismatches, no access
 *  effect, accepted by the owner 2026-11-14 (issue #2107): the nav has no supervisorPosition, so a guard-role SIC keeps the
 *  Guard row; and an admin previewing the guide with ?audience=guard still lights the Supervisor row, because the sidebar is
 *  a server component that does not read the page's search params. */
export function guideOwnerLabel(v: NavViewer): string | null {
  const supervisorView = guideAudience(v.roles) === 'supervisor'
  let first: string | null = null
  for (const s of NAV_SECTIONS) {
    if (!isSectionVisible(s, v)) continue
    for (const e of s.entries) {
      if (!isGroup(e) || !isGroupVisible(e, v) || !e.items.some((i) => i.requiresGuide && isLinkVisible(i, v))) continue
      if (supervisorView && e.roles?.some((r) => r === 'supervisor' || r === 'sa')) return e.label
      first ??= e.label
    }
  }
  return first
}

/** A guide row's excludePrefixes for this viewer: on every group but the guide owner's, the guide page is "not here"
 *  (isNavLinkActive honours excludePrefixes). Other links come back unchanged. */
export function linkExcludePrefixes(l: NavLink, groupLabel: string | undefined, v: NavViewer): string[] | undefined {
  if (!l.requiresGuide || groupLabel === undefined || guideOwnerLabel(v) === groupLabel) return l.excludePrefixes
  return [...(l.excludePrefixes ?? []), GUARD_GUIDE_PATH]
}

/** The group's paths minus Arrival / Guard Guide paths while their switches are off, and minus the guide page on every
 *  group that is not the viewer's guide owner (so the header neither lights nor force-opens there). */
export function groupPaths(g: NavGroupDef, v: NavViewer): string[] {
  const paths = switchedPaths(g, v)
  return g.items.some((i) => i.requiresGuide) && guideOwnerLabel(v) !== g.label ? paths.filter((p) => p !== GUARD_GUIDE_PATH) : paths
}

/** The group's excludePaths for this viewer: its own, plus the guide page on a guide-linking group that is not the viewer's
 *  guide owner. The Guard group's prefix path (/dashboard/reports/guard) covers the guide page, so dropping the exact guide
 *  path (groupPaths) is not enough there: it must be excluded too, or Guard lights beside the owner. */
export function groupExcludePaths(g: NavGroupDef, v: NavViewer): string[] | undefined {
  const own = g.excludePaths
  if (!g.items.some((i) => i.requiresGuide) || guideOwnerLabel(v) === g.label) return own
  return [...(own ?? []), GUARD_GUIDE_PATH]
}

export function isGroupVisible(g: NavGroupDef, v: NavViewer): boolean {
  if (g.roles && !(v.isAdmin || g.roles.some((r) => hasRole(v.roles, r)))) return false
  if (g.ungated) return true
  // A non-admin role holder is authorised by the role, not a classification: the sidebar gives
  // them no access snapshot, so canView is always false for them.
  if (g.roles && !v.isAdmin) return true
  return (g.gatePaths ?? switchedPaths(g, v)).some((p) => hrefViewable(p, v))
}

export function isSectionVisible(s: NavSection, v: NavViewer): boolean {
  if (s.audience === 'admin') return v.isAdmin
  if (s.audience === 'field') {
    const fieldRoles = s.entries.flatMap((e) => (isGroup(e) ? e.roles ?? [] : []))
    return v.isAdmin || fieldRoles.some((r) => hasRole(v.roles, r))
  }
  return true
}

/** Every link this viewer sees, in sidebar order, with its group label. */
export function visibleNavLinks(v: NavViewer, opts: { palette?: boolean } = {}): Array<{ link: NavLink; group?: string }> {
  const out: Array<{ link: NavLink; group?: string }> = []
  for (const s of NAV_SECTIONS) {
    if (!isSectionVisible(s, v)) continue
    for (const e of s.entries) {
      if (isGroup(e)) {
        if (!isGroupVisible(e, v)) continue
        for (const l of e.items) if (isLinkVisible(l, v, opts)) out.push({ link: l, group: e.label })
      } else if (isLinkVisible(e, v, opts)) {
        out.push({ link: e, ...(s.heading ? { group: s.heading } : {}) })
      }
    }
  }
  return out
}

/** Every badge key shown by a link this viewer sees (`badgeSource` / `liveBadgeSource`), by the SAME predicate the sidebar
 *  renders with, so a badge count is only ever sent to someone who can see its link (issue #2637). The Guard Movement tab bar
 *  also shows outGuards / outGuardsNeedAction, and it is that link's page, so they follow its visibility. */
export function visibleBadgeSources(v: NavViewer): Set<string> {
  const out = new Set<string>()
  for (const { link } of visibleNavLinks(v)) {
    if (link.badgeSource) out.add(link.badgeSource)
    if (link.liveBadgeSource) out.add(link.liveBadgeSource)
  }
  if (out.has('pendingMovements')) {
    out.add('outGuards')
    out.add('outGuardsNeedAction')
  }
  return out
}

export type NavGroupDescriptor = { label: string; paths: string[]; excludePaths?: string[] }

/** The groups this viewer's sidebar renders, in order, with the paths that
 *  light each one (Sidebar.renderSection + renderGroup). Plain data, so the
 *  dashboard layout can hand it to the client-side group memory. */
export function visibleGroupDescriptors(v: NavViewer): NavGroupDescriptor[] {
  const out: NavGroupDescriptor[] = []
  for (const s of NAV_SECTIONS) {
    if (!isSectionVisible(s, v)) continue
    for (const e of s.entries) {
      if (isGroup(e) && isGroupVisible(e, v)) out.push({ label: e.label, paths: groupPaths(e, v), ...(groupExcludePaths(e, v) ? { excludePaths: groupExcludePaths(e, v) } : {}) })
    }
  }
  return out
}
