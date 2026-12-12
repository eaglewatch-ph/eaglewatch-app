// lib/accessibility/address-check/guard-case.ts  (SERVER-ONLY)
//
// The guard's own notice: the open address case of the employee whose Accessibility form is shown, with the address on file now. A thin caller of the SQL
// function accessibility_address_own_case(p_user_id, p_employee_id), which proves in the SAME statement that the login holds that employee (user_id or an
// alias, the rule the submit RPC applies) and returns the case: a login that moved to another guard never reads the former guard's case or address.
// The mapper picks its fields one by one and the function selects no note column, so the supervisor's private note cannot reach the guard.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { FLAG_REASON_LABELS, type AddressLines, type RestoreOutcome } from './types'

export type OwnOpenCase = {
  /** When the supervisor flagged it (an instant; shown as a PHT date). */
  flaggedOn: string
  /** When the guard sent the flagged update (an instant; shown as a PHT date). */
  submittedOn: string
  /** The reason the supervisor picked, as a label. Never the private note. */
  reasonLabel: string
  outcome: RestoreOutcome
  /** The address on file right now. */
  addressOnFile: AddressLines
}

type Raw = {
  opened_at: string | null
  submitted_at: string | null
  flag_reason: string | null
  restore_outcome: string | null
  street: string | null
  barangay: string | null
  city: string | null
}

const OUTCOMES: readonly string[] = ['restored', 'changed_since', 'disputed']

export function mapOwnCase(r: Raw | null | undefined): OwnOpenCase | null {
  if (!r || !r.opened_at || !r.submitted_at || !r.restore_outcome || !OUTCOMES.includes(r.restore_outcome)) return null
  const reasonLabel = r.flag_reason && r.flag_reason in FLAG_REASON_LABELS ? FLAG_REASON_LABELS[r.flag_reason as keyof typeof FLAG_REASON_LABELS] : 'Other'
  return {
    flaggedOn: r.opened_at,
    submittedOn: r.submitted_at,
    reasonLabel,
    outcome: r.restore_outcome as RestoreOutcome,
    addressOnFile: { street: r.street, barangay: r.barangay, city: r.city },
  }
}

/** The open case for this login on this employee's form, or null (none, or not this login's employee), and whether the read failed (then the case is null too). The submit action fails closed on a failed read when the guard typed an address. */
export async function readOwnOpenCase(userId: string, employeeId: string): Promise<{ openCase: OwnOpenCase | null; failed: boolean }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any).rpc('accessibility_address_own_case', { p_user_id: userId, p_employee_id: employeeId })
  if (error) {
    console.error('[accessibility/address-check] own case read failed', { code: error.code })
    return { openCase: null, failed: true }
  }
  return { openCase: mapOwnCase((Array.isArray(data) ? data[0] : data) as Raw | undefined), failed: false }
}

/** The open case for this login on this employee's form, or null (none, not this login's employee, or the read failed: the page still shows the form, and the submit action checks again). */
export async function loadOwnOpenCase(userId: string, employeeId: string): Promise<OwnOpenCase | null> {
  return (await readOwnOpenCase(userId, employeeId)).openCase
}
