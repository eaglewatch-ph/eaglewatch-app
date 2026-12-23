// What the viewer of the 7th-Day Duty tab may DO, from the authorization matrix (plan Part 1). Pure, so the page and the tests agree.
// The buttons mirror it; the database enforces it (RLS + the write functions), so a wrong guess here can only hide a button, never grant a write.
//
// An admin-tier caller is judged ONLY by the admin row: their SA or supervisor role never adds access, so a restricted admin cannot slip
// through an operational role. `viewSA` = the reports-sa section is not view-restricted; `editSA` = it is not write-restricted.
// `active` = the 7th-Day Duty switch is on (seven_day_status().active): every write function refuses (42501) while it is off, so no write right is
// offered then; false also stands for "the switch could not be read" (fail closed). Pausing the reconcile does not refuse writes, so it is not read here.
import { isAdminRole } from '@/lib/roles'

export type SevenDayRights = {
  /** May open the tab at all. */
  canView: boolean
  /** May justify days and file / resubmit advance requests (an SA for their sites, an admin on behalf). */
  canSubmit: boolean
  /** May approve / return / reject / reopen (admin tier with view and edit on SA reports; never on their own submission). */
  canDecide: boolean
}

export function sevenDayRights(input: { roles: readonly string[]; viewSA: boolean; editSA: boolean; active: boolean }): SevenDayRights {
  if (isAdminRole(input.roles)) {
    const act = input.viewSA && input.editSA && input.active
    return { canView: input.viewSA, canSubmit: act, canDecide: act }
  }
  const sa = input.roles.includes('sa')
  return { canView: sa || input.roles.includes('supervisor'), canSubmit: sa && input.active, canDecide: false }
}
