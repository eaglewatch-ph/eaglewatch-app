// lib/admin-rbac/sections.ts
//
// Section registry — admin classification gates 8 sidebar NavGroups, not
// raw URL prefixes. The 4 standalone admin NavItems (Manage Users, App
// Settings, Audit Log, Cron Health) are always visible to anyone with the
// admin role — no classification check applies.
//
// One section maps to multiple URL prefixes (a NavGroup contains many
// sub-paths). sectionKeyForPath() returns the key when any prefix matches.
//
// Adding a new admin NavGroup = add an entry to ADMIN_SECTIONS. No DB
// migration required.

export type AdminSection = {
  key: string
  urlPrefixes: readonly string[]
  label: string
}

export const ADMIN_SECTIONS: readonly AdminSection[] = [
  {
    key: 'human-resources',
    urlPrefixes: [
      '/dashboard/admin/human-resources',
      '/dashboard/admin/non-conforming-tags',
    ],
    label: 'Human Resources',
  },
  {
    key: 'clients',
    urlPrefixes: [
      '/dashboard/admin/clients',
      // Showcase map lives at its own chrome-free route group but is gated on
      // clients (matches the gate in its layout) so sidebar + CmdK resolve it.
      '/dashboard/admin/showcase',
    ],
    label: 'Clients',
  },
  {
    // The Headquarters / Master Lists reference-data surface: McDonald's
    // Manpower (admin twin of the SA manpower page), store CRUD, store types,
    // guard slots, duty windows and temp-out guards.
    key: 'master-lists',
    urlPrefixes: ['/dashboard/admin/master-lists'],
    label: 'Master Lists',
  },
  {
    key: 'website-leads',
    urlPrefixes: ['/dashboard/admin/website-leads'],
    label: 'Website Leads',
  },
  {
    key: 'deployment',
    urlPrefixes: ['/dashboard/admin/deployment'],
    label: 'Deployment',
  },
  {
    key: 'materials',
    urlPrefixes: ['/dashboard/admin/materials'],
    label: 'Materials',
  },
  {
    // Discipline Cases lives at its own route root (relocated out of
    // /deployment/ on 2026-06-10) so it can be gated independently of the
    // Deployment section — a discipline-only admin shouldn't have to carry
    // Deployment access. Pairs with the existing `discipline` classification.
    key: 'discipline',
    urlPrefixes: ['/dashboard/admin/discipline-cases'],
    label: 'Discipline',
  },
  {
    key: 'manhour-dmc',
    urlPrefixes: ['/dashboard/admin/manhour/dmc'],
    label: 'DMC',
  },
  {
    key: 'manhour',
    urlPrefixes: ['/dashboard/admin/manhour'],
    label: 'Manhour',
  },
  {
    key: 'reports-sa',
    urlPrefixes: ['/dashboard/reports/securityassistant'],
    label: 'Security Assistant Reports',
  },
  {
    key: 'reports-guard',
    urlPrefixes: ['/dashboard/reports/guard'],
    label: 'Guard Reports',
  },
  {
    key: 'reports-supervisor',
    urlPrefixes: ['/dashboard/supervisors-portal'],
    label: 'Supervisor Reports',
  },
  {
    key: 'reports-admin',
    urlPrefixes: [
      '/dashboard/reports/admin',
      '/dashboard/admin/clients/idof/augmentation',
      '/dashboard/admin/reports',
      '/dashboard/admin/soundoff-duplicates',
      '/dashboard/admin/reports-trash',
      '/dashboard/admin/mcdo-uir-stats',
      '/dashboard/reports/securityassistant/uir/approved',
      '/dashboard/reports/securityassistant/uir/compliance',
      '/dashboard/reports/securityassistant/uir/stats',
      // The Planet Sports and catch-all copies of the same two boards — same
      // key, so an admin's Admin Reports classification applies to every
      // client section alike.
      '/dashboard/reports/securityassistant/planet-sports/uir/approved',
      '/dashboard/reports/securityassistant/planet-sports/uir/compliance',
      '/dashboard/reports/securityassistant/other-clients/uir/approved',
      '/dashboard/reports/securityassistant/other-clients/uir/compliance',
    ],
    label: 'Admin Reports',
  },
  {
    // Post Inspections (supervisor rounds audit). Lives under the Admin
    // Reports URL space but carries its own key so access can be granted /
    // denied independently — nested-gate semantics like manhour-dmc: viewing
    // requires BOTH reports-admin (parent layout) and this key (own layout).
    key: 'post-inspections',
    urlPrefixes: ['/dashboard/admin/reports/post-inspections'],
    label: 'Post Inspections',
  },
  {
    key: 'training',
    urlPrefixes: ['/dashboard/admin/training', '/kiosk'],
    label: 'Onboarding & Training',
  },
] as const

// Full classification taxonomy. Beyond RBAC, these values also TAG dashboard
// cards / anomalies / activity (see canSeeClassification), so the set is wider
// than what's assignable as a "department" in the admin pickers — don't remove
// a value here without checking lib/dashboard usage.
export const ADMIN_CLASSIFICATIONS = [
  'deployment', 'discipline', 'manhour', 'accounting',
  'materials', 'operations', 'medical', 'sa', 'supervisor', 'website-leads', 'hr',
] as const

export type AdminClassification = (typeof ADMIN_CLASSIFICATIONS)[number]

// The departments an admin can be ASSIGNED in the RBAC pickers (Manage Users →
// Admin access, and the Admin Classifications matrix). A curated subset of the
// taxonomy above: SA & Supervisor are roles and website-leads is a section —
// not departments — so they're excluded here even though they still tag
// dashboard content. HR is a real admin department.
export const ASSIGNABLE_DEPARTMENTS: readonly AdminClassification[] = [
  'deployment', 'discipline', 'manhour', 'accounting',
  'materials', 'operations', 'medical', 'hr',
]

// Display labels for classifications. Most are a plain capitalize of the key,
// but a few need a proper name (HR → Human Resources, website-leads → Website
// Leads). Single source of truth for every department/classification label in
// the UI + notification audience labels.
const CLASSIFICATION_LABELS: Record<AdminClassification, string> = {
  deployment: 'Deployment',
  discipline: 'Discipline',
  manhour: 'Manhour',
  accounting: 'Accounting',
  materials: 'Materials',
  operations: 'Operations',
  medical: 'Medical',
  sa: 'SA',
  supervisor: 'Supervisor',
  'website-leads': 'Website Leads',
  hr: 'Human Resources',
}

export function classificationLabel(c: AdminClassification | string): string {
  return CLASSIFICATION_LABELS[c as AdminClassification] ?? c
}

/** Match a URL pathname to a section_key (or null if not under any admin
 *  section). For each section, matches exactly OR `${prefix}/...`. Does NOT
 *  match a path like `${prefix}-suffix`.
 *
 *  When a path could match multiple sections (e.g. /reports/securityassistant
 *  /uir/approved matches both reports-sa and reports-admin), the more
 *  specific prefix wins — we return the section whose matching prefix is
 *  longest. */
export function sectionKeyForPath(pathname: string): string | null {
  let bestKey: string | null = null
  let bestLen = -1
  for (const s of ADMIN_SECTIONS) {
    for (const prefix of s.urlPrefixes) {
      if (pathname === prefix || pathname.startsWith(prefix + '/')) {
        if (prefix.length > bestLen) {
          bestLen = prefix.length
          bestKey = s.key
        }
      }
    }
  }
  return bestKey
}
