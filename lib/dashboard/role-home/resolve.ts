// lib/dashboard/role-home/resolve.ts
import { ROLE_HOME_CARDS } from './registry'
import type { RoleHomeCardDef, RoleHomeRole } from './types'

/** Cards for a role, in registry declaration order. */
export function cardsForRole(role: RoleHomeRole): RoleHomeCardDef[] {
  return ROLE_HOME_CARDS.filter((c) => c.roles.includes(role))
}
