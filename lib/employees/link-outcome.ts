// lib/employees/link-outcome.ts
//
// The ONE decision "what happens if this account is linked to this employee",
// shared by linkEmployeeByGuardCode (which hands it to the link_account_to_employee
// database step) and previewLinkByGuardCode (which shows it to the admin before
// they confirm). Pure and server-free, so the preview can never describe
// something other than what the link does.
//
// Linking REPLACES the account's operational roles with the ones the employee's
// effective type implies and keeps RBAC-family roles (super_admin /
// department_manager / the admin bit). The admin never picks the role.
// employee_type itself is never written; a blank position is defaulted from
// the STORED type (storedType), so a head-office employee stays head office.
import type { UserRole } from '@/types/auth'
import type { EmployeeType } from '@/types/master-lists'
import { ROLES, computeRolesForEmployeeType, getRoleLabel, withPreservedRbacRoles } from '@/lib/roles'
import { employeeTypeFromPosition } from '@/lib/employees'
import { resolveLinkDefaults } from '@/lib/employees/link-defaults'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'

export interface LinkEmployeeFields {
  id: string
  user_id: string | null
  linked_user_ids: string[] | null
  status: string
  employee_type: string
  position: string | null
  employment_type: string | null
}

export interface LinkOutcomeInput {
  employee: LinkEmployeeFields
  /** Every detachment_supervisors.position the employee holds. */
  supervisorTitles: readonly (string | null | undefined)[]
  userId: string
  /** The target account's CURRENT roles. */
  currentRoles: readonly UserRole[]
  /** Other employees holding this account now; linking takes it off them. */
  otherHolders?: readonly LinkHolder[]
}

export interface LinkHolder {
  id: string
  fullName: string | null
}

export type LinkOutcome =
  | { kind: 'already_linked' }
  | { kind: 'blocked_inactive'; status: string }
  | {
      kind: 'link'
      /** 'primary' = the employee has no login yet; 'additional' = a second login (linked_user_ids). */
      slot: 'primary' | 'additional'
      linkDefaults: ReturnType<typeof resolveLinkDefaults>
      effectiveType: EmployeeType
      /** The roles the account holds after linking (operational + preserved RBAC). */
      newRoles: UserRole[]
      /** Roles the account has now and loses (e.g. a hand-set Supervisor). */
      removedRoles: UserRole[]
      /** Non-operational (admin-tier) roles carried through unchanged. */
      keptRoles: UserRole[]
      /** Roles the account does not have now and gains. */
      addedRoles: UserRole[]
      /** Employees this login is taken off (it can only belong to one). */
      movedFrom: LinkHolder[]
    }

const OPERATIONAL = new Set<string>(ROLES)

export function resolveLinkOutcome(input: LinkOutcomeInput): LinkOutcome {
  const { employee: emp, userId } = input

  // Already wired up (primary or alias) wins over the offboard guard so
  // re-confirming an existing link never errors.
  if (emp.user_id === userId || (emp.linked_user_ids ?? []).includes(userId)) {
    return { kind: 'already_linked' }
  }

  if (EMPLOYEE_INACTIVE_STATUSES.includes(emp.status as (typeof EMPLOYEE_INACTIVE_STATUSES)[number])) {
    return { kind: 'blocked_inactive', status: emp.status }
  }

  const linkDefaults = resolveLinkDefaults({
    position: emp.position,
    employmentType: emp.employment_type,
    supervisorTitles: input.supervisorTitles,
    storedType: emp.employee_type,
  })
  // When the link supplies the position, the roles follow the type that position
  // implies (the employee form's rule on save).
  const effectiveType = linkDefaults.position
    ? employeeTypeFromPosition(linkDefaults.position, emp.employee_type as EmployeeType)
    : (emp.employee_type as EmployeeType)

  const currentRoles = [...input.currentRoles]
  const newRoles = withPreservedRbacRoles(currentRoles, computeRolesForEmployeeType(effectiveType))
  return {
    kind: 'link',
    slot: emp.user_id ? 'additional' : 'primary',
    linkDefaults,
    effectiveType,
    newRoles,
    removedRoles: currentRoles.filter((r) => !newRoles.includes(r)),
    keptRoles: currentRoles.filter((r) => !OPERATIONAL.has(r)),
    addedRoles: newRoles.filter((r) => !currentRoles.includes(r)),
    movedFrom: (input.otherHolders ?? []).filter((h) => h.id !== emp.id),
  }
}

/** "Guard + Supervisor" for the operational part of a role set; null when it holds none (head office). */
export function operationalRolesLabel(roles: readonly UserRole[]): string | null {
  const ops = roles.filter((r) => OPERATIONAL.has(r))
  return ops.length > 0 ? ops.map((r) => getRoleLabel(r)).join(' + ') : null
}
