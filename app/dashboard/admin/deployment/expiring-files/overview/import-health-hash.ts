// app/dashboard/admin/deployment/expiring-files/overview/import-health-hash.ts
//
// The collapsed "Import health" group's own anchor, kept apart from the client component so server components can import it. The hash matching
// itself is the shared hashTargetIn (hash-target.ts), used by useOpenOnHash.

/** The group's own anchor (the jump-nav chip targets it). */
export const IMPORT_HEALTH_ID = 'import-health'
