// lib/dashboard/launchpad/routes.ts
//
// Typed constants for every Launchpad destination. Consumers should
// import from here rather than hand-roll route strings — keeps a single
// audit point if any of these paths shift.

export const ROUTES = {
  // Quick Action destinations (existing pages, all verified to exist on main)
  demandChart: '/dashboard/admin/deployment/demand',
  guardMovement: '/dashboard/admin/deployment/guard-movement',
  guardRequest: '/dashboard/admin/deployment/guard-request',
  manpowerDeviation: '/dashboard/admin/manhour/manpower-deviation',
  ncTagNew: '/dashboard/admin/non-conforming-tags/new',
  employees: '/dashboard/admin/human-resources/employees',

  // Power-User destinations
  adminRbac: '/dashboard/admin/settings/admin-classifications',
  auditLog: '/dashboard/admin/audit-log',
  ownerAnnouncements: '/dashboard/admin/owner-announcements',

  // Section Tile destinations
  detachments: '/dashboard/admin/clients/detachments',
  augmentation: '/dashboard/admin/clients/idof/augmentation',
  dar: '/dashboard/admin/manhour/dar',
  saPayrollApproval: '/dashboard/reports/admin/sa-payroll',
  allowanceReview: '/dashboard/admin/human-resources/supervisors?view=allowance',
  supervisorsPortal: '/dashboard/supervisors-portal',
  manhourAudit: '/dashboard/admin/reports/manhour-audit',

  // Quick Action — IDOF Gaps
  idofUncovered: '/dashboard/admin/ops/idof-uncovered',

  // McDonald's Territories map (reports-sa section)
  mcdoTerritories: '/dashboard/reports/securityassistant/mcdonalds/territories',

  // Planet Sports Territories map (reports-sa section)
  psTerritories: '/dashboard/reports/securityassistant/planet-sports/territories',

  // DMC
  dmcList: '/dashboard/admin/manhour/dmc',

  // Post Proposals — cross-site review queue
  postProposals: '/dashboard/admin/clients/idof/post-proposals',
} as const

export type LaunchpadRoute = (typeof ROUTES)[keyof typeof ROUTES]
