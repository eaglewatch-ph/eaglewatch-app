// lib/deployment-soundoff/record-auth.ts
//
// Pure, security-critical decision for the Arrival Sound-off capture path:
// given server-derived facts about the caller, what role/method do they record
// under (or are they unauthorized)? Kept in a plain module (NOT 'use server')
// so it's unit-testable and importable without dragging server-action semantics.

import { isAdminRole } from '@/lib/roles'

export type RecordedByRole = 'guard' | 'supervisor' | 'admin'
export type ArrivalMethod = 'verified' | 'relayed'

/**
 * Server-derived inputs only — NEVER trust a role/method from the client payload.
 * Returns null when the caller is not authorized to record this arrival.
 *
 * Precedence (intentional): the guard's own self-file wins even if they also
 * hold admin/supervisor roles, so it's recorded as `verified` rather than `relayed`.
 */
export function resolveRoleAndMethod(args: {
  callerEmployeeId: string | null
  guardId: string
  roles: string[]
  supervisesDetachment: boolean
}): { role: RecordedByRole; method: ArrivalMethod } | null {
  if (args.callerEmployeeId && args.callerEmployeeId === args.guardId) {
    return { role: 'guard', method: 'verified' }
  }
  // Admin tier records under role 'admin' — the DB CHECK allows only guard/supervisor/admin.
  if (isAdminRole(args.roles)) {
    return { role: 'admin', method: 'relayed' }
  }
  if (args.roles.includes('supervisor') && args.supervisesDetachment) {
    return { role: 'supervisor', method: 'relayed' }
  }
  return null
}
