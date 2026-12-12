// lib/dashboard/launchpad/items.ts
//
// Static config for the three Launchpad surfaces. Consumed by
// QuickActionRow / PowerUserRow / SectionTileGrid (Section C of the
// Phase 2 plan). `filterByAccess()` from ./access.ts is the only sanctioned
// way to narrow these arrays per admin.
//
// Note: the original Phase 2 spec referenced `'human_resources'` and
// `'clients'` as `requires` values, but Phase 1's
// `ADMIN_CLASSIFICATIONS` union (`deployment | discipline | manhour |
// accounting | materials | operations | sa | supervisor`) doesn't
// include either. Items that the spec gated on those classifications
// are widened to `requires: null` (visible to all admins) until/unless
// Phase 1's classification list is extended — the destination pages
// still enforce their own RBAC.

import type { LaunchpadItem } from './types'
import { ROUTES } from './routes'

export const QUICK_ACTIONS: LaunchpadItem[] = [
  { key: 'demand-chart',        label: 'Demand Chart',        icon: '📊', href: ROUTES.demandChart,       borderClass: 'border-indigo-500', kind: 'view', requires: 'deployment' },
  { key: 'guard-movement',      label: 'Guard Movement',      icon: '🚚', href: ROUTES.guardMovement,     borderClass: 'border-blue-500',   kind: 'file', requires: 'deployment' },
  { key: 'guard-request',       label: 'Guard Request',       icon: '📝', href: ROUTES.guardRequest,      borderClass: 'border-blue-500',   kind: 'file', requires: 'deployment' },
  { key: 'manpower-deviation',  label: 'Manpower Deviation',  icon: '⚖',  href: ROUTES.manpowerDeviation, borderClass: 'border-blue-500',   kind: 'view', requires: 'deployment' },
  { key: 'nc-tag',              label: 'NC Tag',              icon: '⚠',  href: ROUTES.ncTagNew,          borderClass: 'border-rose-500',   kind: 'file', requires: 'discipline' },
  { key: 'employees',           label: 'Employees',           icon: '👥', href: ROUTES.employees,         borderClass: 'border-purple-500', kind: 'jump', requires: null },
  { key: 'idof',                label: 'IDOF Gaps',           icon: '📐', href: ROUTES.idofUncovered,     borderClass: 'border-blue-500',   kind: 'view', requires: 'deployment' },
]

export const POWER_USER: LaunchpadItem[] = [
  { key: 'broadcast-announcement', label: 'Broadcast Announcement', icon: '📣', href: null,                       borderClass: 'border-slate-500', kind: 'modal', requires: 'super_admin' },
  { key: 'announcement-history',   label: 'Announcement History',   icon: '🗂',  href: ROUTES.ownerAnnouncements, borderClass: 'border-slate-500', kind: 'jump',  requires: 'super_admin' },
  { key: 'admin-rbac',             label: 'Admin RBAC',             icon: '🔐', href: ROUTES.adminRbac,           borderClass: 'border-slate-500', kind: 'jump',  requires: 'super_admin' },
  { key: 'audit-log',              label: 'Audit Log',              icon: '📜', href: ROUTES.auditLog,            borderClass: 'border-slate-500', kind: 'jump',  requires: null },
]

export const SECTION_TILES: LaunchpadItem[] = [
  { key: 'tile-employees',          label: 'Employees',           icon: '👥', href: ROUTES.employees,           borderClass: 'border-purple-500', kind: 'jump', requires: null,         countKey: 'employees' },
  { key: 'tile-detachments',        label: 'Detachments',         icon: '🏢', href: ROUTES.detachments,         borderClass: 'border-amber-500',  kind: 'jump', requires: null,         countKey: 'detachments' },
  { key: 'tile-daily-reports',      label: 'Daily Reports',       icon: '📰', href: ROUTES.augmentation,        borderClass: 'border-indigo-500', kind: 'jump', requires: null,         countKey: 'dailyReportsToday' },
  { key: 'tile-manpower-deviation', label: 'Manpower Deviation',  icon: '⚖',  href: ROUTES.manpowerDeviation,   borderClass: 'border-blue-500',   kind: 'jump', requires: 'deployment', countKey: 'deviationPendingToday' },
  { key: 'tile-dar',                label: 'DAR Flexible Pool',   icon: '📋', href: ROUTES.dar,                 borderClass: 'border-blue-500',   kind: 'jump', requires: 'deployment', countKey: 'darTotalToday' },
  { key: 'tile-sa-payroll',         label: 'SA Payroll Approval', icon: '💵', href: ROUTES.saPayrollApproval,   borderClass: 'border-green-500',  kind: 'jump', requires: 'accounting', countKey: 'saPayroll' },
  { key: 'tile-allowance-review',   label: 'Allowance Review',    icon: '💰', href: ROUTES.allowanceReview,     borderClass: 'border-green-500',  kind: 'jump', requires: 'accounting', countKey: 'allowanceReview' },
  { key: 'tile-supervisors-portal', label: 'Supervisors Portal',  icon: '🧭', href: ROUTES.supervisorsPortal,   borderClass: 'border-teal-500',   kind: 'jump', requires: 'supervisor', countKey: 'supervisorsActive' },
  { key: 'tile-manhour-audit',      label: 'Manhour Audit',       icon: '⏱',  href: ROUTES.manhourAudit,        borderClass: 'border-indigo-500', kind: 'jump', requires: 'manhour',    subtitle: 'hour-level investigation' },
  { key: 'tile-dmc-pending',        label: 'Pending DMCs',        icon: '📝', href: ROUTES.dmcList,             borderClass: 'border-orange-500', kind: 'jump', requires: 'deployment', countKey: 'pendingDmcsThisPeriod' },
  // `section` mirrors the map page's own gate (requireSectionViewPage('reports-sa')), which restrictions decide, not classifications.
  { key: 'tile-mcdo-territories',   label: 'McDo Territories',    icon: '🗺', href: ROUTES.mcdoTerritories,     borderClass: 'border-teal-500',   kind: 'jump', requires: null,         section: 'reports-sa', subtitle: 'who covers which stores' },
  { key: 'tile-ps-territories',     label: 'PS Territories',      icon: '🗺', href: ROUTES.psTerritories,       borderClass: 'border-teal-500',   kind: 'jump', requires: null,         section: 'reports-sa', subtitle: 'who covers which stores' },
  // requires: null — same widening as tile-detachments above: the spec's
  // 'clients' classification doesn't exist in Phase 1's AdminClassification
  // union (see the file-header note), so this is visible to all admins;
  // the destination page still enforces its own RBAC.
  { key: 'tile-post-proposals',     label: 'Post Proposals',      icon: '🧱', href: ROUTES.postProposals,       borderClass: 'border-sky-500',    kind: 'jump', requires: null,         countKey: 'pendingPostProposals' },
]
