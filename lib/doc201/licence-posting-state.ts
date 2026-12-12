// TS mirror of the SQL licence duty-block verdict and posting predicate (migration 20261227100000_licence_posting_foundation.sql):
//   public.licence_posting_verdict(...) and public.licence_is_posting(...).
// The chips and the pre-checks read the database's own answer (licence_posting_flags / licence_posting_precheck); this twin exists so
// a screen that already holds the row can word it without a round trip, and so ONE truth table
// (lib/doc201/__fixtures__/licence-posting-state-cases.json) pins the screen and the database to the same rule: the Vitest file
// runs it against this module, supabase/tests/licence_posting_foundation.test.sql runs the SAME table against the SQL functions.
// Pure string math on date-only keys (invariant #5): no Date, no clock.
import { EMPLOYEE_II_ACTIVE_STATUSES } from '@/lib/employee-statuses'

export type LicenceVerdict = 'valid' | 'expired' | 'missing' | 'pending_renewal'
/** The two states a posting can be refused for. */
export type LicenceBlockState = 'expired' | 'missing'

/** O1: guards AND supervisors / SAs count; `office` (and anything else) is out of scope. */
export const LICENCE_SCOPE_TYPES: readonly string[] = ['guard', 'supervisor', 'sa']
/** Posted = the statuses a person physically holds a post in (lib/employee-statuses.ts). */
export const LICENCE_POSTED_STATUSES: readonly string[] = EMPLOYEE_II_ACTIVE_STATUSES

/** Chip wording (plan Global Constraints). `valid` has no chip. */
export const LICENCE_CHIP_LABELS: Record<LicenceBlockState | 'pending_renewal', string> = {
  expired: 'Licence expired — on duty',
  missing: 'No licence date — on duty',
  pending_renewal: 'Renewal awaiting check',
}
export const LICENCE_MISSING_TOOLTIP = 'No licence expiry date on file. HR must enter one.'

export function isLicencePostedStatus(status: string | null | undefined): boolean {
  return typeof status === 'string' && LICENCE_POSTED_STATUSES.includes(status)
}

/** Mirror of licence_posting_verdict. `renewalPending` is the licence_renewal_pending(...) answer (a pending renewal submitted within
 *  the last 14 PHT days); expiring ON `today` is valid that day. */
export function licencePostingVerdict(input: {
  employeeType: string | null | undefined
  isPlaceholder: boolean | null | undefined
  expiry: string | null | undefined
  today: string
  renewalPending?: boolean
}): LicenceVerdict {
  const type = input.employeeType
  if (!type || !LICENCE_SCOPE_TYPES.includes(type) || input.isPlaceholder === true) return 'valid'
  if (input.renewalPending === true) return 'pending_renewal'
  if (!input.expiry) return 'missing'
  return input.expiry < input.today ? 'expired' : 'valid'
}

/** Mirror of licence_is_posting: the new status is posted AND (an insert, or the old status was not posted, or the store is a new one).
 *  Un-assigning (a NULL new store) and staying put are never a posting. */
export function isLicencePosting(input: {
  oldStatus: string | null | undefined
  oldDetachmentId: string | null | undefined
  newStatus: string | null | undefined
  newDetachmentId: string | null | undefined
  isInsert?: boolean
}): boolean {
  if (!isLicencePostedStatus(input.newStatus)) return false
  if (input.isInsert === true) return true
  if (input.oldStatus == null || !isLicencePostedStatus(input.oldStatus)) return true
  const nd = input.newDetachmentId ?? null
  return nd !== null && nd !== (input.oldDetachmentId ?? null)
}

/** True for the two states that block a posting. */
export function isLicenceBlockState(v: unknown): v is LicenceBlockState {
  return v === 'expired' || v === 'missing'
}
