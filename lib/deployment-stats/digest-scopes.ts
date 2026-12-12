// lib/deployment-stats/digest-scopes.ts
//
// The weekly digest's scopes as plain constants: no imports, so a client bundle (Settings) can use them without pulling in the
// whole digest model. weekly-digest.ts re-exports these.

export type DigestScope = 'owner' | 'deployment' | 'discipline' | 'hr' | 'accounting' | 'operations'

/** scope → the KPI sheet's department label, in the sheet's order ("Management" rows stay in the owner email). */
export const DEPARTMENT_SCOPES: Record<Exclude<DigestScope, 'owner'>, string> = {
  hr: 'HR',
  deployment: 'Deployment',
  discipline: 'Discipline',
  accounting: 'Accounting',
  operations: 'Operations',
}

/** The department scopes a manager classification can match (a manager is emailed the scopes their classifications include). */
export const DEPARTMENT_SCOPE_KEYS = Object.keys(DEPARTMENT_SCOPES) as Exclude<DigestScope, 'owner'>[]
