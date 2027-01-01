// lib/nav/hubs.ts
//
// Admin "hubs": a group of related pages that share ONE sidebar entry and one
// tab strip (components/nav/HubTabBar.tsx). The pages keep their own routes —
// links, notifications and exports point at them — so a hub is only a shared
// strip mounted by the layout that already gates the pages, never a route move.
// Plain data (string ids/hrefs), safe to hand from a Server Component to a
// Client one. The sidebar rows in lib/nav/admin-nav.ts name their hub (`hub:`) and
// lib/nav/visibility.ts gates and targets them with hubTabOpenable, so the entry
// and its tabs cannot disagree about who sees what.
//
// The IDOF Command Center (app/dashboard/admin/clients/idof) and Report Tools
// (lib/nav/report-tools.ts) predate this and keep their own strips.

export type HubId = 'companies' | 'discipline' | 'training' | 'manhour-checks' | 'dmc-dar'

export type HubTab = {
  id: string
  label: string
  href: string
  /** Extra pathnames (exact) that also belong to this tab — a page that is a
   *  tab of the tab, e.g. Crosscheck Trends is the Trends view of Biometrics Audit. */
  also?: readonly string[]
  /** The page's old sidebar label, kept as its breadcrumb name. */
  crumb?: string
  /** Section keys the viewer must be able to VIEW to open this tab: the page's
   *  own section plus every layout gate above it (DMC sits under the manhour
   *  layout AND carries manhour-dmc). Mirrors the guards; never replaces them. */
  requires: readonly string[]
  /** Section the viewer must be able to EDIT (the page redirects a read-only viewer). */
  edit?: string
}

export type HubDef = {
  /** The sidebar entry's name, also the tab strip's accessible name. */
  label: string
  tabs: readonly HubTab[]
}

// Each tab's effective predicate is in its `requires` / `edit` below, next to the
// guard it mirrors. Page and action gates stay as they are; a viewer who opens a
// tab by URL anyway meets the page's own redirect, exactly as before.
const COMPANIES = '/dashboard/admin/clients/companies'
const DISCIPLINE = '/dashboard/admin/discipline-cases'
const TRAINING = '/dashboard/admin/training'
const MANHOUR = '/dashboard/admin/manhour'

export const HUBS: Record<HubId, HubDef> = {
  companies: {
    label: 'Companies',
    tabs: [
      // companies/layout.tsx: view clients. Logo Manager's page also needs requireSectionEdit('clients').
      { id: 'companies', label: 'Companies', href: COMPANIES, crumb: 'Companies', requires: ['clients'] },
      { id: 'client-requirements', label: 'Client requirements', href: `${COMPANIES}/requirements`, crumb: 'Client requirements', requires: ['clients'] },
      { id: 'client-groups', label: 'Client Groups', href: `${COMPANIES}/groups`, crumb: 'Client Groups', requires: ['clients'] },
      { id: 'logo-manager', label: 'Logo Manager', href: `${COMPANIES}/logos`, crumb: 'Logo Manager', requires: ['clients'], edit: 'clients' },
    ],
  },
  discipline: {
    label: 'Discipline',
    tabs: [
      // discipline-cases/layout.tsx: view discipline, for both tabs. The Overview page also calls
      // requireDisciplineViewer, but canViewDiscipline is true whenever the section is viewable, so the
      // two gates agree for every viewer who gets past the layout.
      { id: 'overview', label: 'Overview', href: `${DISCIPLINE}/overview`, crumb: 'Discipline Dashboard', requires: ['discipline'] },
      { id: 'cases', label: 'Cases', href: DISCIPLINE, crumb: 'Discipline Cases', requires: ['discipline'] },
    ],
  },
  // The sidebar listed only Overview and Compliance; the other lenses were
  // reached from the Overview page's "HR Dashboard" link through a second tab
  // row (TrainingLensTabs). One strip now carries all of them. "Curricula" is the
  // old Overview: that page edits curricula and their modules. training/layout.tsx:
  // view training, for every tab.
  training: {
    label: 'Training',
    tabs: [
      { id: 'curricula', label: 'Curricula', href: TRAINING, crumb: 'Curricula', requires: ['training'] },
      { id: 'onboarding', label: 'Onboarding', href: `${TRAINING}/dashboard`, requires: ['training'] },
      { id: 'refreshers', label: 'Refreshers', href: `${TRAINING}/refreshers`, requires: ['training'] },
      { id: 'compliance', label: 'Compliance', href: `${TRAINING}/compliance`, crumb: 'Compliance', requires: ['training'] },
      { id: 'analytics', label: 'Analytics', href: `${TRAINING}/analytics`, requires: ['training'] },
      // Head-office admins/managers, kept out of the guard-compliance lenses.
      { id: 'office-staff', label: 'Office staff', href: `${TRAINING}/office-staff`, requires: ['training'] },
    ],
  },
  'manhour-checks': {
    label: 'Manhour Checks',
    tabs: [
      // manhour/layout.tsx: view manhour, for every tab. Biometrics Audit keeps its Audit | Trends row
      // (BiometricsTabs) under this strip, so Crosscheck Trends is part of its tab. Manpower Deviation's
      // five streams are one path (StreamTabs switch by query string), so the strip is on all of them.
      { id: 'biometrics', label: 'Biometrics Audit', href: `${MANHOUR}/biometrics`, also: [`${MANHOUR}/crosscheck-trends`], crumb: 'Biometrics Audit', requires: ['manhour'] },
      { id: 'manpower-deviation', label: 'Manpower Deviation', href: `${MANHOUR}/manpower-deviation`, crumb: 'Manpower Deviation', requires: ['manhour'] },
      { id: 'single-post-recon', label: 'Single-Post Recon', href: `${MANHOUR}/single-post-recon`, crumb: 'Single-Post Recon', requires: ['manhour'] },
    ],
  },
  'dmc-dar': {
    label: 'DMC & DAR',
    tabs: [
      // manhour/layout.tsx: view manhour; the DMC page ALSO needs manhour-dmc (a viewer with DAR but not DMC lands on DAR).
      { id: 'dmc', label: 'DMC', href: `${MANHOUR}/dmc`, crumb: 'DMC', requires: ['manhour', 'manhour-dmc'] },
      { id: 'dmc-unsigned', label: 'Unsigned DMC', href: `${MANHOUR}/dmc/unsigned`, crumb: 'Unsigned DMC', requires: ['manhour', 'manhour-dmc'] },
      { id: 'dar', label: 'DAR', href: `${MANHOUR}/dar`, crumb: 'DAR', requires: ['manhour'] },
    ],
  },
}

export const HUB_IDS = Object.keys(HUBS) as HubId[]

/** Every pathname that belongs to a hub's tabs (hrefs plus `also`). */
export function hubPaths(id: HubId): string[] {
  return HUBS[id].tabs.flatMap((t) => [t.href, ...(t.also ?? [])])
}

/** The tab a pathname is the page of, or undefined. Exact: a detail page under
 *  a tab (a DMC sheet, a biometrics batch) is not a tab and shows no strip,
 *  like the IDOF hub's detail pages; the sidebar entry still lights there. */
export function hubTabForPath<T extends Pick<HubTab, 'href' | 'also'>>(tabs: readonly T[], pathname: string): T | undefined {
  return tabs.find((t) => pathname === t.href || (t.also ?? []).includes(pathname))
}

/** Whether this viewer can open the tab: every `requires` section viewable and,
 *  when the tab needs it, its `edit` section editable. `canView` is
 *  canSeeSectionLink(access, key) for admins; `canEdit` is optional (the sidebar
 *  has no edit axis and ignores it — a tab's edit section is always one whose
 *  view it already requires, so the entry never hides wrongly). */
export function hubTabOpenable(t: HubTab, can: { canView: (k: string) => boolean; canEdit?: (k: string) => boolean }): boolean {
  return t.requires.every((k) => can.canView(k)) && (!t.edit || !can.canEdit || can.canEdit(t.edit))
}

/** The tabs this viewer may open (see hubTabOpenable), in tab order. */
export function visibleHubTabs(tabs: readonly HubTab[], can: { canView: (k: string) => boolean; canEdit?: (k: string) => boolean }): HubTab[] {
  return tabs.filter((t) => hubTabOpenable(t, can))
}
