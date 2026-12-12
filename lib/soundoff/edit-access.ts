import { isAdminRole } from '@/lib/roles'
import type { SoundoffWriteRight } from '@/lib/soundoff/staff-write-access'

/**
 * Who may open / save the guard sound-off edit page
 * (app/dashboard/reports/guard/soundoff/[id]/edit).
 *
 * `canSave` (the guard form, updateGuardSoundoff) mirrors that action exactly: the admin tier (isAdminRole) or the caller's
 * OWN report (submitted by them and not filed on behalf of a guard). `canStaffEdit` is the reason form
 * (StaffSoundoffEditForm → editGuardSoundoffWithReason): an active SA / supervisor at the row's own site, or a supervisor
 * covering it inside the window (the write right 'own-site' | 'cover'). A supervisor with neither is admitted to VIEW only,
 * so the DMC cell card's "View →" link still opens the page and its edit history; every action would refuse them.
 */
export function guardSoundoffEditAccess(
  roles: readonly string[],
  isOwnReport: boolean,
  staffRight: SoundoffWriteRight = null,
): { canSave: boolean; canStaffEdit: boolean; canView: boolean } {
  const canSave = isAdminRole(roles) || isOwnReport
  const canStaffEdit = !canSave && (staffRight === 'own-site' || staffRight === 'cover')
  const canView = canSave || canStaffEdit || roles.includes('supervisor')
  return { canSave, canStaffEdit, canView }
}
