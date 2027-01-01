// lib/nav/admin-nav.ts
//
// Single source of truth for the dashboard sidebar AND the admin Cmd-K page
// list. Order here = render order. Pure data (icons are string keys that
// components/nav/Sidebar.tsx maps to elements), so the palette can derive its
// pages without pulling any JSX in.
//
// Adding a page: add a NavLink to the right section/group. It appears in the
// sidebar and in Cmd-K; use `paletteOnly` for a Cmd-K jump that has no
// sidebar item, and `palette` to rename or add search keywords there.

import type { NavBadgeCappedKey, NavBadgeCountKey } from './nav-badges'
import type { LiveCountKey } from './nav-count'
import type { HubId } from './hubs'
import { GUARD_GUIDE_PATH, SUPERVISOR_GUIDE_HREF } from '@/lib/guard-guide/paths'
import { SOUNDOFF_PATH, INSPECTION_LIST_PATH, INSPECTION_DETAIL_BASE } from '@/lib/soundoff/soundoff-inspection-routes'

export type NavIconKey =
  | 'list'
  | 'dashboard'
  | 'bell'
  | 'graduation'
  | 'users'
  | 'gear'
  | 'account-gear'
  | 'file-text'
  | 'wifi'
  | 'inbox'
  | 'map-pin'
  | 'target'
  | 'monitor-play'
  | 'monitor-smartphone'
  | 'clipboard-list'
  | 'book-open'

/** Stable handles for links other surfaces copy (the Launchpad tiles and the
 *  quick-create FAB in lib/dashboard/launchpad). Those are client components,
 *  so they keep literal URLs/labels rather than importing this config into the
 *  browser bundle; lib/dashboard/launchpad/__tests__/nav-parity.test.ts holds
 *  them equal to the link carrying each id. Each id is on exactly one link. */
export type NavId =
  | 'employees'
  | 'allowance-review'
  | 'detachments'
  | 'guard-movement'
  | 'guard-requests'
  | 'demand-chart'
  | 'audit-log'
  | 'manpower-deviation'
  | 'dar'
  | 'dmc-unsigned'
  | 'dmc'
  | 'sa-payroll-approval'
  | 'augmentation'
  | 'post-proposals'
  | 'supervisors-portal'

export type NavLink = {
  /** See NavId. */
  id?: NavId
  label: string
  href: string
  /** Default 'list'. */
  icon?: NavIconKey
  /** Hidden when the viewer cannot view the href's admin section
   *  (GatedNavItem). Plain items render for everyone who sees their group. */
  gated?: boolean
  /** Section keys: the page behind the link also needs view of ONE of these, so the link does too. */
  alsoNeedsAnyView?: string[]
  /** Gated links only: visible when ANY of these hrefs' sections is viewable
   *  (default: just `href`). For a hub whose tabs sit in different
   *  sections — a one-section admin still gets the entry point. */
  gateHrefs?: string[]
  /** A hub entry (lib/nav/hubs.ts): visible when any of the hub's tabs is openable by the viewer's
   *  effective permissions, and opening the first tab they can. Replaces `gateHrefs` for hubs. */
  hub?: HubId
  exactMatch?: boolean
  matchPrefixes?: string[]
  /** Path prefixes that must NOT light this item even though `href` /
   *  `matchPrefixes` cover them — a sub-tree another item owns. */
  excludePrefixes?: string[]
  badgeSource?: NavBadgeCountKey
  badgeNoun?: string
  /** A 0/1 count key: when 1 the pill reads "N+" (the count is a lower bound, e.g. a capped scan). */
  badgeCappedSource?: NavBadgeCappedKey
  badgeTone?: 'red' | 'gray'
  liveBadgeSource?: LiveCountKey
  /** Rendered only for admins (the sidebar's `isAdmin &&`). */
  adminOnly?: boolean
  superAdminOnly?: boolean
  /** Hidden while the Arrival Sound-Off kill-switch is off. */
  requiresArrival?: boolean
  /** Only a viewer holding the guard role (admins are kept out of the sidebar and Cmd-K: they reach the page through the guard home preview, ?as=): hidden from the sidebar and Cmd-K otherwise. */
  guardOnly?: boolean
  /** Hidden for guards, supervisors and SAs while GUARD_GUIDE_ENABLED is off (the admin tier always sees it). */
  requiresGuide?: boolean
  /** Hidden unless the viewer may open 7th-Day Approvals (view alone is not enough). */
  requiresSevenDayDecide?: boolean
  /** Sidebar only: hidden when the viewer can open this href's section (its other home). The row stays in Cmd-K, so the
   *  palette lists the page once; that page sends the viewer on. */
  hiddenWhenViewable?: string
  /** Cmd-K only — no sidebar item. */
  paletteOnly?: boolean
  /** Cmd-K overrides: a clearer label where sidebar labels collide, and extra
   *  lowercase search terms. `false` keeps the link out of Cmd-K. */
  palette?: { label?: string; keywords?: string[] } | false
}

export type NavGroupDef = {
  kind: 'group'
  label: string
  dotColor: string
  /** NavGroup's active-highlight paths. Also the visibility gate — the group
   *  hides when none of them is viewable — unless `gatePaths` says otherwise.
   *  A path equal to a `requiresArrival` or `requiresGuide` link's href drops out with it. */
  paths: string[]
  /** Pages another group owns: they do not light or open this group even though a `paths` prefix
   *  covers them (the group-level twin of a link's excludePrefixes). Visibility gating ignores it. */
  excludePaths?: string[]
  gatePaths?: string[]
  /** Always rendered (no section gate), like the Management group. */
  ungated?: boolean
  /** Field-ops groups: visible to admins OR any of these roles. */
  roles?: Array<'guard' | 'supervisor' | 'sa'>
  items: NavLink[]
}

export type NavEntry = NavLink | NavGroupDef

export type NavSection = {
  /** Uppercase section label ("Admin", "Headquarters"…). */
  heading?: string
  /** Who sees the section: everyone, admins only, or admins + field roles. */
  audience: 'everyone' | 'admin' | 'field'
  entries: NavEntry[]
}

export function isGroup(e: NavEntry): e is NavGroupDef {
  return (e as NavGroupDef).kind === 'group'
}

/** Admin pages opened only from the dashboard (anomaly drill-downs, ops pills,
 *  the activity feed…). They have no sidebar item, so Dashboard stays lit. */
export const DASHBOARD_DRILLDOWN_PREFIXES = [
  '/dashboard/admin/anomalies',
  '/dashboard/admin/ops',
  '/dashboard/admin/activity',
  '/dashboard/admin/health',
  '/dashboard/admin/owner-announcements',
  '/dashboard/admin/security',
]

export const NAV_SECTIONS: NavSection[] = [
  {
    audience: 'everyone',
    entries: [
      // exactMatch: every admin page sits under /dashboard/admin, so a prefix
      // match lit Dashboard up everywhere. It still owns the drill-downs that are
      // only reached from the dashboard itself (no sidebar item of their own).
      {
        label: 'Dashboard',
        href: '/dashboard/admin',
        icon: 'dashboard',
        gated: true,
        adminOnly: true,
        exactMatch: true,
        matchPrefixes: DASHBOARD_DRILLDOWN_PREFIXES,
        palette: { label: 'Admin dashboard' },
      },
      { label: 'Inbox', href: '/dashboard/notifications', icon: 'bell', badgeSource: 'unreadInbox' },
      { label: 'My Training', href: '/dashboard/training', icon: 'graduation' },
      { label: 'My Documents', href: '/dashboard/documents', icon: 'file-text' },
    ],
  },
  {
    heading: 'Admin',
    audience: 'admin',
    entries: [
      { label: 'Manage Users', href: '/dashboard/admin/users', icon: 'users', gated: true, badgeSource: 'pendingUsers', liveBadgeSource: 'pendingUsers' },
      {
        label: 'App Settings',
        href: '/dashboard/admin/settings',
        icon: 'gear',
        gated: true,
        // Promotion Order has its own row in the Materials group (owner 2026-11-11); only that one lights there.
        excludePrefixes: ['/dashboard/admin/settings/promotion-order'],
        matchPrefixes: [
          '/dashboard/admin/notifications/settings',
          '/dashboard/admin/audit-log',
          '/dashboard/admin/cron-health',
        ],
      },
      { id: 'audit-log', label: 'Audit Log', href: '/dashboard/admin/audit-log', paletteOnly: true },
      { label: 'Cron Health', href: '/dashboard/admin/cron-health', paletteOnly: true },
      { label: 'Promotion Order Signatories', href: '/dashboard/admin/settings/promotion-order', paletteOnly: true, palette: { keywords: ['signatories'] } },
    ],
  },
  {
    heading: 'Headquarters',
    audience: 'admin',
    entries: [
      {
        kind: 'group',
        label: 'Clients',
        dotColor: 'bg-orange-500',
        paths: [
          '/dashboard/admin/clients/detachments',
          '/dashboard/admin/clients/companies',
          '/dashboard/admin/clients/batches',
          '/dashboard/admin/clients/payroll-periods',
        ],
        items: [
          { id: 'detachments', label: 'Detachments', href: '/dashboard/admin/clients/detachments', gated: true },
          // Companies hub (lib/nav/hubs.ts): Companies | Client Groups | Logo Manager are tabs of this one
          // entry. exactMatch keeps /companies/import from lighting it, as before; the tabs' own paths
          // light it through matchPrefixes. Client Groups / Logo Manager stay Cmd-K jumps below.
          { label: 'Companies', href: '/dashboard/admin/clients/companies', gated: true, hub: 'companies', exactMatch: true, matchPrefixes: ['/dashboard/admin/clients/companies/requirements', '/dashboard/admin/clients/companies/groups', '/dashboard/admin/clients/companies/logos'] },
          { label: 'Client requirements', href: '/dashboard/admin/clients/companies/requirements', gated: true, paletteOnly: true, palette: { keywords: ['guard requirements', 'uniform', 'ojt'] } },
          { label: 'Client Groups', href: '/dashboard/admin/clients/companies/groups', gated: true, paletteOnly: true, palette: { keywords: ['client group', 'ayala', 'company group'] } },
          { label: 'Logo Manager', href: '/dashboard/admin/clients/companies/logos', gated: true, paletteOnly: true, palette: { keywords: ['client logos'] } },
          { label: 'Batches', href: '/dashboard/admin/clients/batches', gated: true },
          { label: 'Payroll Periods', href: '/dashboard/admin/clients/payroll-periods', gated: true },
        ],
      },
      {
        kind: 'group',
        label: 'Human Resources',
        dotColor: 'bg-purple-500',
        paths: [
          '/dashboard/admin/human-resources/employees',
          '/dashboard/admin/human-resources/security-assistants',
          '/dashboard/admin/human-resources/supervisors',
          '/dashboard/admin/human-resources/experience',
          '/dashboard/admin/human-resources/wifi-qr',
          '/dashboard/admin/human-resources/scan-retention',
        ],
        // The page now lives in the Discipline group: it must not light or open this one.
        excludePaths: ['/dashboard/admin/human-resources/experience/awol-90d'],
        items: [
          { id: 'employees', label: 'Employees', href: '/dashboard/admin/human-resources/employees', gated: true },
          { label: 'Security Assistants', href: '/dashboard/admin/human-resources/security-assistants', gated: true },
          { label: 'Supervisors', href: '/dashboard/admin/human-resources/supervisors', gated: true },
          { id: 'allowance-review', label: 'Allowance Review', href: '/dashboard/admin/human-resources/supervisors?view=allowance', paletteOnly: true },
          // AWOL 90-Day List lives under /experience but has its own row in the Discipline group (owner 2026-11-11), so it must not light this one too.
          { label: 'Experience', href: '/dashboard/admin/human-resources/experience', gated: true, excludePrefixes: ['/dashboard/admin/human-resources/experience/awol-90d'] },
          { label: 'Wi-Fi QR code', href: '/dashboard/admin/human-resources/wifi-qr', icon: 'wifi', gated: true, palette: { keywords: ['wifi qr code'] } },
          // Admins who also see Deployment use the Old Scans tab of 201 Files Audit instead: the sidebar row is for HR-only viewers (Cmd-K keeps this one entry, whose page redirects the others to the tab).
          { label: 'Old Scans', href: '/dashboard/admin/human-resources/scan-retention', gated: true, hiddenWhenViewable: '/dashboard/admin/deployment/expiring-files', palette: { label: 'Old Scans', keywords: ['201 scans', 'retention', 'old files', 'old scans'] } },
        ],
      },
      {
        kind: 'group',
        label: 'Recruitment',
        dotColor: 'bg-cyan-500',
        // Lives under the Human Resources URL, so the human-resources section gates it.
        paths: ['/dashboard/admin/human-resources/applicants'],
        items: [
          { label: 'Applicants', href: '/dashboard/admin/human-resources/applicants', icon: 'users', gated: true, palette: { keywords: ['recruitment', 'applicant line', 'walk-in', 'interview'] } },
        ],
      },
      {
        kind: 'group',
        label: 'Deployment',
        dotColor: 'bg-teal-500',
        paths: [
          '/dashboard/admin/deployment/guard-movement',
          '/dashboard/admin/deployment/guard-request',
          '/dashboard/admin/deployment/guard-request-calendar',
          '/dashboard/admin/deployment/arrival-soundoffs',
          // Non-Conforming Tags is RBAC-gated under the human-resources
          // section key (see sections.ts) but lives here visually.
          '/dashboard/admin/non-conforming-tags',
          '/dashboard/admin/deployment/demand',
          '/dashboard/admin/deployment/awol-notices',
          '/dashboard/admin/deployment/expiring-files',
          '/dashboard/admin/deployment/accessibility',
          '/dashboard/admin/deployment/statistics',
        ],
        // The page now lives in the Discipline group: it must not light or open this one.
        excludePaths: ['/dashboard/admin/deployment/statistics/discipline'],
        items: [
          { id: 'guard-movement', label: 'Guard Movement', href: '/dashboard/admin/deployment/guard-movement', gated: true, badgeSource: 'pendingMovements', liveBadgeSource: 'pendingMovements' },
          // No longer a sidebar item (it is a tab inside Guard Movement) —
          // kept in Cmd-K as a direct jump to that tab.
          { label: 'Out Guards', href: '/dashboard/admin/deployment/guard-movement/tracker', paletteOnly: true, palette: { keywords: ['out-guards', 'on leave', 'awol'] } },
          { id: 'guard-requests', label: 'Guard Requests', href: '/dashboard/admin/deployment/guard-request', gated: true, badgeSource: 'pendingRequests' },
          { label: 'Arrival Sound-Off', href: '/dashboard/admin/deployment/arrival-soundoffs', gated: true, requiresArrival: true },
          { label: 'Non-Conforming Tags', href: '/dashboard/admin/non-conforming-tags', gated: true, badgeSource: 'openNcTags', badgeNoun: 'open', liveBadgeSource: 'openNcTags', palette: { keywords: ['non conforming', 'nc tags'] } },
          { id: 'demand-chart', label: 'Demand Chart', href: '/dashboard/admin/deployment/demand', gated: true },
          { label: 'AWOL Notices', href: '/dashboard/admin/deployment/awol-notices', gated: true },
          { label: '201 Files Audit', href: '/dashboard/admin/deployment/expiring-files', gated: true, palette: { keywords: ['expiring files'] } },
          { label: 'Resigning Guards', href: '/dashboard/admin/deployment/resigning-guards', gated: true, palette: { keywords: ['resignation letters', 'last working day', 'resigning'] } },
          { label: 'Accessibility', href: '/dashboard/admin/deployment/accessibility', gated: true, badgeSource: 'overdueAccessibility', badgeNoun: 'overdue', palette: { keywords: ['15-day profile updates', 'profile updates', 'guard profile'] } },
          // Discipline Statistics has its own row in the Discipline group (owner 2026-11-11); only that one lights there.
          { label: 'Deployment Statistics', href: '/dashboard/admin/deployment/statistics', gated: true, excludePrefixes: ['/dashboard/admin/deployment/statistics/discipline'], palette: { keywords: ['statistics'] } },
        ],
      },
      {
        kind: 'group',
        label: 'Discipline',
        dotColor: 'bg-red-500',
        paths: ['/dashboard/admin/discipline-cases/overview', '/dashboard/admin/discipline-cases', '/dashboard/admin/deployment/statistics/discipline', '/dashboard/admin/human-resources/experience/awol-90d'],
        // Each row is gated by its own page's section, so the group shows when the viewer can open any of them.
        gatePaths: ['/dashboard/admin/discipline-cases', '/dashboard/admin/deployment/statistics/discipline', '/dashboard/admin/human-resources/experience/awol-90d'],
        items: [
          // Discipline hub (lib/nav/hubs.ts): Overview | Cases are tabs of this one entry, which lights on both.
          { label: 'Discipline', href: '/dashboard/admin/discipline-cases/overview', gated: true, hub: 'discipline', matchPrefixes: ['/dashboard/admin/discipline-cases'], palette: { label: 'Discipline Dashboard', keywords: ['discipline overview'] } },
          { label: 'Discipline Cases', href: '/dashboard/admin/discipline-cases', gated: true, exactMatch: true, paletteOnly: true },
          // Owner 2026-11-11: the page stays reachable from its old parent (Deployment Statistics tabs); the sidebar highlight moves here.
          { label: 'Discipline Statistics', href: '/dashboard/admin/deployment/statistics/discipline', gated: true, palette: { keywords: ['discipline charts', 'awol statistics'] } },
          // Owner 2026-11-11: the page stays reachable from its old parent (Experience); the sidebar highlight moves here.
          { label: 'AWOL 90-Day List', href: '/dashboard/admin/human-resources/experience/awol-90d', gated: true, palette: { keywords: ['awol', '90 days', 'experience'] } },
        ],
      },
      {
        kind: 'group',
        label: 'Materials',
        dotColor: 'bg-amber-500',
        paths: ['/dashboard/admin/materials/duty-detail-order', '/dashboard/admin/materials/promotion-order', '/dashboard/admin/settings/promotion-order'],
        gatePaths: ['/dashboard/admin/materials/duty-detail-order', '/dashboard/admin/materials/promotion-order'],
        items: [
          { label: 'Duty Detail Order', href: '/dashboard/admin/materials/duty-detail-order', gated: true, palette: { keywords: ['ddo'] } },
          // Also lit on the signatories page (owner 2026-11-11), which is reached from the list and from App Settings.
          { label: 'Promotion Order', href: '/dashboard/admin/materials/promotion-order', gated: true, alsoNeedsAnyView: ['clients', 'human-resources'], matchPrefixes: ['/dashboard/admin/settings/promotion-order'], palette: { keywords: ['promotion order'] } },
        ],
      },
      {
        kind: 'group',
        label: 'Manhour',
        dotColor: 'bg-indigo-500',
        paths: [
          '/dashboard/admin/manhour',
          '/dashboard/admin/manhour/biometrics',
          '/dashboard/admin/manhour/manpower-deviation',
          '/dashboard/admin/manhour/dmc',
          '/dashboard/admin/manhour/dmc/unsigned',
          '/dashboard/admin/manhour/archive',
          '/dashboard/admin/manhour/dar',
          '/dashboard/admin/manhour/crosscheck-trends',
          '/dashboard/admin/manhour/single-post-recon',
          '/dashboard/admin/clients/idof',
          // Only for the group gate (reports-admin): a hub tab a Reports-only
          // admin can open. Highlighting is already covered by the prefix above.
          '/dashboard/admin/clients/idof/augmentation',
        ],
        // Every manhour page sits under the manhour layout gate, so manhour-dmc alone opens nothing
        // here: the group shows for manhour, or for a hub tab a Clients / Reports-only admin can open.
        gatePaths: ['/dashboard/admin/manhour', '/dashboard/admin/clients/idof', '/dashboard/admin/clients/idof/augmentation'],
        items: [
          { label: 'Overview', href: '/dashboard/admin/manhour', gated: true, exactMatch: true, palette: { label: 'Manhour Overview' } },
          // Owner request 2026-09-28: the IDOF hub's one sidebar entry (moved
          // from Management). Augmentation and Post Proposals are hub tabs, so
          // their own links were dropped as redundant — they stay in Cmd-K
          // (paletteOnly, below). Visible if the viewer can open ANY hub tab;
          // the badge sums the Augmentation, Post Proposals and Shift-Time Changes counts (N+ when the shift scan was capped).
          { label: 'IDOF Command Center', href: '/dashboard/admin/clients/idof', gated: true, gateHrefs: ['/dashboard/admin/clients/idof', '/dashboard/admin/clients/idof/augmentation'], badgeSource: 'pendingIdofHub', badgeCappedSource: 'pendingIdofHubCapped', badgeNoun: 'waiting' },
          { id: 'augmentation', label: 'Augmentation', href: '/dashboard/admin/clients/idof/augmentation', gated: true, paletteOnly: true, palette: { keywords: ['daily reports', 'idof'] } },
          { id: 'post-proposals', label: 'Post Proposals', href: '/dashboard/admin/clients/idof/post-proposals', gated: true, paletteOnly: true, palette: { keywords: ['idof'] } },
          // Hub tabs too (each with its own count pill on the tab strip, not in the sidebar).
          { label: 'Waiting on Accounting', href: '/dashboard/admin/clients/idof/waiting-on-accounting', gated: true, paletteOnly: true, palette: { keywords: ['idof', 'accounting', 'history log'] } },
          { label: 'Shift-Time Changes', href: '/dashboard/admin/clients/idof/shift-changes', gated: true, paletteOnly: true, palette: { keywords: ['shift times', 'duty hours', 'audit', 'sa changes', 'idof'] } },
          // DMC & DAR hub (lib/nav/hubs.ts): DMC | DAR are tabs of this one entry. The row keeps the DMC id and
          // the DMC Cmd-K label; DAR stays a Cmd-K jump. Document Archive below is its own row.
          { id: 'dmc', label: 'DMC & DAR', href: '/dashboard/admin/manhour/dmc', gated: true, hub: 'dmc-dar', matchPrefixes: ['/dashboard/admin/manhour/dar'], palette: { label: 'DMC', keywords: ['dmc and dar', 'manhour charts', 'daily activity report'] } },
          { id: 'dar', label: 'DAR', href: '/dashboard/admin/manhour/dar', gated: true, paletteOnly: true },
          { id: 'dmc-unsigned', label: 'Unsigned DMC', href: '/dashboard/admin/manhour/dmc/unsigned', gated: true, paletteOnly: true, palette: { keywords: ['dmc', 'signed copy', 'not signed', 'overdue'] } },
          // Manhour Checks hub: Biometrics Audit | Manpower Deviation | Single-Post Recon are tabs of this one
          // entry (Biometrics Audit keeps its own Audit | Trends row). Lights on every tab, Trends included.
          { label: 'Manhour Checks', href: '/dashboard/admin/manhour/biometrics', gated: true, hub: 'manhour-checks', matchPrefixes: ['/dashboard/admin/manhour/crosscheck-trends', '/dashboard/admin/manhour/manpower-deviation', '/dashboard/admin/manhour/single-post-recon'], palette: { label: 'Biometrics Audit', keywords: ['biometric reconciliation', 'manhour checks'] } },
          // Crosscheck Trends is the Trends tab of Biometrics Audit (BiometricsTabs), so
          // it has no sidebar row of its own; the item above lights up on it.
          { label: 'Crosscheck Trends', href: '/dashboard/admin/manhour/crosscheck-trends', paletteOnly: true, palette: { keywords: ['biometric trends', 'violation trends'] } },
          { id: 'manpower-deviation', label: 'Manpower Deviation', href: '/dashboard/admin/manhour/manpower-deviation', gated: true, paletteOnly: true, palette: { keywords: ['manhour checks'] } },
          { label: 'Single-Post Recon', href: '/dashboard/admin/manhour/single-post-recon', gated: true, paletteOnly: true, palette: { keywords: ['manhour checks'] } },
          { label: 'Document Archive', href: '/dashboard/admin/manhour/archive', gated: true },
        ],
      },
      {
        kind: 'group',
        label: 'Training',
        dotColor: 'bg-rose-500',
        paths: ['/dashboard/admin/training', '/kiosk'],
        items: [
          // Training hub (lib/nav/hubs.ts): Overview, the lenses and Compliance are tabs of this one entry,
          // which lights on every training page. Compliance stays a Cmd-K jump.
          { label: 'Training', href: '/dashboard/admin/training', gated: true, hub: 'training', palette: { label: 'Training Curricula', keywords: ['overview', 'onboarding', 'refreshers'] } },
          { label: 'Compliance', href: '/dashboard/admin/training/compliance', icon: 'clipboard-list', gated: true, paletteOnly: true, palette: { label: 'Training Compliance' } },
          { label: 'Kiosk station', href: '/kiosk', icon: 'monitor-smartphone', gated: true },
        ],
      },
      {
        // Relocated from the old "Reports → Admin" group (renamed). Always
        // rendered for admins; the plain items preserve the prior visibility
        // (no per-section RBAC was applied before).
        kind: 'group',
        label: 'Management',
        dotColor: 'bg-slate-500',
        ungated: true,
        paths: [
          '/dashboard/reports/admin/sa-payroll',
          '/dashboard/reports/securityassistant/seven-day-approvals',
          '/dashboard/admin/soundoff-duplicates',
          '/dashboard/admin/mcdo-uir-stats',
          '/dashboard/admin/reports/share-links',
          '/dashboard/admin/reports/post-inspections',
          '/dashboard/admin/reports/ci-email-coverage',
        ],
        items: [
          { id: 'sa-payroll-approval', label: 'SA Payroll Approval', href: '/dashboard/reports/admin/sa-payroll', badgeSource: 'pendingSaPayroll', badgeNoun: 'pending' },
          // Both clients' 7th-day cases waiting for a decision (issue #393). Live badge only, so no count joins every page load's badge wave.
          { label: '7th-Day Approvals', href: '/dashboard/reports/securityassistant/seven-day-approvals', gated: true, requiresSevenDayDecide: true, liveBadgeSource: 'sevenDayPending', badgeNoun: 'waiting', palette: { keywords: ['7th day', 'seventh day', 'approval', 'duty'] } },
          { label: 'McDo UIR Stats', href: '/dashboard/admin/mcdo-uir-stats', gated: true, palette: { keywords: ['mcdonalds', 'uir', 'form', 'auto-send'] } },
          { label: 'Trash', href: '/dashboard/admin/reports-trash', superAdminOnly: true, badgeSource: 'trashed', badgeTone: 'gray', badgeNoun: 'in trash' },
          // UIR left the sidebar here (reached via Security Assistant → McDonald's →
          // UIR); kept as a Cmd-K jump so the search entry still works.
          { label: 'UIR — Approved', href: '/dashboard/reports/securityassistant/uir/approved', paletteOnly: true, palette: { keywords: ['unusual incident'] } },
          // Report Tools hub: one item, three tabs (lib/nav/report-tools.ts).
          // The pages keep their routes; the other two stay Cmd-K jumps below.
          {
            label: 'Report Tools',
            href: '/dashboard/admin/reports/share-links',
            gated: true,
            matchPrefixes: ['/dashboard/admin/reports/ci-email-coverage', '/dashboard/admin/soundoff-duplicates'],
            // Only ever non-zero for super admins (the one tab they alone see).
            badgeSource: 'likelySoundoffDuplicates',
            badgeNoun: 'likely duplicate sound-offs',
            palette: { label: 'Share Links', keywords: ['report tools'] },
          },
          { label: 'CI Email Coverage', href: '/dashboard/admin/reports/ci-email-coverage', paletteOnly: true, gated: true, palette: { keywords: ['critical incident', 'report tools'] } },
          { label: 'Sound-off Duplicates', href: '/dashboard/admin/soundoff-duplicates', paletteOnly: true, superAdminOnly: true, palette: { keywords: ['report tools'] } },
          { label: 'Post Inspections', href: '/dashboard/admin/reports/post-inspections', gated: true },
          { label: 'Post Inspections — Detachment settings', href: '/dashboard/admin/reports/post-inspections?tab=detachments', paletteOnly: true },
          { label: 'Post Inspections — Guide', href: '/dashboard/admin/reports/post-inspections?tab=guide', paletteOnly: true },
          // Retired feature (2026-11): a read-only archive of the old Supervisor Accessibility reports, Cmd-K only (owner 2026-11-11).
          { label: 'Supervisor Accessibility (archive)', href: '/dashboard/admin/reports/supervisor-accessibility', gated: true, paletteOnly: true, palette: { keywords: ['accessibility', 'retired', 'sa accessibility', 'ramp'] } },
        ],
      },
      {
        // The spatial/visualization tools. Items keep their own section gating
        // (placement-finder/fit → human-resources, showcase → clients,
        // roster-builder → deployment); routes are unchanged.
        kind: 'group',
        label: 'Map Tools',
        dotColor: 'bg-sky-500',
        paths: [
          '/dashboard/admin/human-resources/placement-finder',
          '/dashboard/admin/human-resources/fit',
          '/dashboard/admin/showcase',
          '/dashboard/admin/deployment/roster-builder',
        ],
        items: [
          { label: 'Placement Finder', href: '/dashboard/admin/human-resources/placement-finder', icon: 'map-pin', gated: true },
          { label: 'Guard Fit', href: '/dashboard/admin/human-resources/fit', icon: 'target', gated: true },
          { label: 'Showcase', href: '/dashboard/admin/showcase', icon: 'monitor-play', gated: true },
          { label: 'Roster Builder', href: '/dashboard/admin/deployment/roster-builder', icon: 'clipboard-list', gated: true },
        ],
      },
      { label: 'Website Leads', href: '/dashboard/admin/website-leads', icon: 'inbox', gated: true, badgeSource: 'newWebsiteLeads', badgeNoun: 'new', liveBadgeSource: 'newWebsiteLeads' },
    ],
  },
  {
    heading: 'Field Operations',
    audience: 'field',
    entries: [
      {
        kind: 'group',
        label: 'Guard',
        dotColor: 'bg-green-500',
        roles: ['guard'],
        ungated: true,
        paths: [
          '/dashboard/reports/guard',
          '/dashboard/reports/guard/soundoff',
          '/dashboard/reports/guard/uir',
          '/dashboard/reports/guard/arrival',
          '/dashboard/reports/guard/manpower',
          '/dashboard/reports/guard/guide',
        ],
        items: [
          { label: 'Home', href: '/dashboard/reports/guard', exactMatch: true, palette: { label: 'Guard Home' } },
          { label: 'Confirm Arrival', href: '/dashboard/reports/guard/arrival', requiresArrival: true },
          { label: 'Sound-off History', href: '/dashboard/reports/guard/soundoff', palette: { label: 'Guard Sound-off History' } },
          { label: 'Unusual Incident Report', href: '/dashboard/reports/guard/uir', palette: { keywords: ['uir'] } },
          { label: 'SA Manpower', href: '/dashboard/reports/guard/manpower', guardOnly: true },
          { label: 'Guard Guide', href: '/dashboard/reports/guard/guide', requiresGuide: true, palette: { keywords: ['guide', 'help', 'templates', 'awol', 'how to'] } },
        ],
      },
      {
        kind: 'group',
        label: 'Supervisor',
        dotColor: 'bg-purple-500',
        roles: ['supervisor'],
        ungated: true,
        paths: [
          '/dashboard/supervisors-portal',
          // The guide entry below lights this group on the guide pages ONLY when it is the viewer's guide owner group (groupPaths / guideOwnerLabel in visibility.ts drop the path otherwise, issue #2018).
          GUARD_GUIDE_PATH,
        ],
        items: [
          // The guide is a tab of the portal's own strip, so this one entry lights on it too.
          { id: 'supervisors-portal', label: 'Supervisors Portal', href: '/dashboard/supervisors-portal' },
          // Same page as the Guard group's Guard Guide, opened at the supervisors' group; hidden with the switch (requiresGuide).
          { label: 'Supervisor Guide', href: SUPERVISOR_GUIDE_HREF, requiresGuide: true, palette: { label: 'Supervisor Guide', keywords: ['guide', 'help', 'templates', 'how to', 'supervisor'] } },
          // Back in the portal's tab strip (portal-nav-config); kept as a Cmd-K jump.
          { label: 'Portal Guide', href: '/dashboard/supervisors-portal/guide', icon: 'book-open', paletteOnly: true, palette: { label: 'Supervisors Portal Guide', keywords: ['help', 'how to'] } },
        ],
      },
      {
        kind: 'group',
        label: 'Security Assistant',
        dotColor: 'bg-blue-500',
        roles: ['sa'],
        // Section-gated like the page gate (requireSectionViewPage('reports-sa')): an admin sees
        // the group only if canSeeSectionLink(reports-sa) — a classification that can view it, or
        // the 'sa' role. A non-admin sa is authorised by the role (see isGroupVisible).
        gatePaths: ['/dashboard/reports/securityassistant'],
        // The approvals list lives under this URL but has its own row in the Management group: it must not light or open this one.
        excludePaths: ['/dashboard/reports/securityassistant/seven-day-approvals'],
        paths: [
          '/dashboard/reports/securityassistant',
          '/dashboard/reports/securityassistant/soundoff',
          '/dashboard/reports/securityassistant/inspection',
          '/dashboard/reports/securityassistant/critical-incident',
          '/dashboard/reports/securityassistant/uir',
          '/dashboard/reports/securityassistant/mcdonalds',
          '/dashboard/reports/securityassistant/planet-sports',
          '/dashboard/reports/securityassistant/other-clients',
          '/dashboard/reports/securityassistant/payroll',
          // gatePaths above decides who sees the group, so this only lights it on the guide pages, and only for a viewer whose guide owner group it is (groupPaths drops it otherwise).
          GUARD_GUIDE_PATH,
        ],
        items: [
          { label: "McDonald's", href: '/dashboard/reports/securityassistant/mcdonalds/dashboard', matchPrefixes: ['/dashboard/reports/securityassistant/mcdonalds'], excludePrefixes: [INSPECTION_DETAIL_BASE.mcdo], palette: { keywords: ['mcdo', 'mcdonalds'] } },
          { label: 'Planet Sports', href: '/dashboard/reports/securityassistant/planet-sports/dashboard', matchPrefixes: ['/dashboard/reports/securityassistant/planet-sports'], excludePrefixes: [INSPECTION_DETAIL_BASE.planet_sports] },
          { label: 'UIR (Other Clients)', href: '/dashboard/reports/securityassistant/other-clients/uir', matchPrefixes: ['/dashboard/reports/securityassistant/other-clients'] },
          { label: 'Sound-off & Inspection', href: SOUNDOFF_PATH, matchPrefixes: [INSPECTION_DETAIL_BASE.mcdo, INSPECTION_DETAIL_BASE.planet_sports, INSPECTION_LIST_PATH.other_det], palette: { label: 'SA Sound-off & Inspection', keywords: ['inspection', 'mcdo', 'mcdonalds', 'planet sports', 'other detachments'] } },
          { label: "McDonald's Inspection", href: INSPECTION_LIST_PATH.mcdo, paletteOnly: true, palette: { label: "SA McDonald's Inspection", keywords: ['mcdo', 'inspection'] } },
          { label: 'Planet Sports Inspection', href: INSPECTION_LIST_PATH.planet_sports, paletteOnly: true, palette: { label: 'SA Planet Sports Inspection', keywords: ['inspection'] } },
          { label: 'Other Detachments Inspection', href: INSPECTION_LIST_PATH.other_det, paletteOnly: true, palette: { label: 'SA Other Detachments Inspection', keywords: ['inspection (other detachments)', 'other detachments', 'detachment inspection', 'inspection'] } },
          { label: 'Other Activities', href: '/dashboard/reports/securityassistant/inspection/other' },
          { label: 'Critical Incident', href: '/dashboard/reports/securityassistant/critical-incident' },
          { label: 'Payroll', href: '/dashboard/reports/securityassistant/payroll', palette: { label: 'SA Payroll' } },
          // Same page as the Supervisor group's entry (Cmd-K lists one row per viewer: the first group's label wins).
          { label: 'SA Guide', href: SUPERVISOR_GUIDE_HREF, requiresGuide: true, palette: { label: 'SA Guide', keywords: ['guide', 'help', 'templates', 'how to', 'sa', 'security assistant'] } },
        ],
      },
    ],
  },
]

// No longer rendered by the sidebar: Settings is reached from the account menu
// (components/nav/AccountMenu.tsx). Kept as data because allNavLinks() feeds
// the Cmd-K page list, breadcrumb labels and nav-parity.test.ts from it.
export const NAV_FOOTER: NavLink[] = [
  { label: 'Settings', href: '/dashboard/settings', icon: 'account-gear', palette: { keywords: ['account', 'profile', 'keyboard', 'shortcuts', 'sign out', 'logout'] } },
]

/** Every link in render order (groups flattened), footer last. */
export function allNavLinks(): NavLink[] {
  const out: NavLink[] = []
  for (const s of NAV_SECTIONS) {
    for (const e of s.entries) {
      if (isGroup(e)) out.push(...e.items)
      else out.push(e)
    }
  }
  return [...out, ...NAV_FOOTER]
}

const BY_ID = new Map<NavId, NavLink>()
for (const link of allNavLinks()) if (link.id) BY_ID.set(link.id, link)

/** The link carrying this id (every NavId is assigned — pinned by test). */
export function navLink(id: NavId): NavLink {
  return BY_ID.get(id)!
}
