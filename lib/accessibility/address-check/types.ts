// lib/accessibility/address-check/types.ts
//
// Shapes and wording of the F6 address check. Pure: no server imports, so the HR panel (client), the loaders (server) and vitest all use it.
// The check itself lives in SQL (accessibility_address_* functions); these are the typed views of what those functions return, and the plain-English
// labels for their codes. A code is never shown to a user: always go through a label map here.

export type CheckStatus = 'waiting' | 'carried' | 'confirmed' | 'flagged' | 'superseded' | 'case_open' | 'hr_ruled'
export type CaseStatus = 'open' | 'withdrawn' | 'ruled'
export type FlagReason = 'wrong_address' | 'looks_fake' | 'could_not_explain' | 'other'
export type HowChecked = 'knows_area' | 'interviewed' | 'hr'
export type RestoreOutcome = 'restored' | 'changed_since' | 'disputed'
export type HrWhy = 'no_detachment' | 'no_checker' | 'overdue'
export type ClearanceResult = 'match' | 'differs' | 'unknown'

/** The stored rulings. `confirm` is only HR's direct decision on a waiting check; `address_correct` only on a disputed case. */
export type Ruling = 'keep_old' | 'accept_flagged' | 'typed' | 'address_correct' | 'confirm'

export const FLAG_REASON_LABELS: Record<FlagReason, string> = {
  wrong_address: 'Wrong address',
  looks_fake: 'Looks fake',
  could_not_explain: "Guard couldn't explain",
  other: 'Other',
}

export const HOW_CHECKED_LABELS: Record<HowChecked, string> = {
  knows_area: 'Knows where they live',
  interviewed: 'Interviewed the guard',
  hr: 'HR',
}

export const RESTORE_OUTCOME_LABELS: Record<RestoreOutcome, string> = {
  restored: 'Restored at flag time',
  changed_since: 'Address had changed since, so it was not restored',
  disputed: 'Same address as before, so the flag is disputed',
}

export const HR_WHY_LABELS: Record<HrWhy, string> = {
  no_detachment: 'The guard has no detachment',
  no_checker: 'No supervisor can check this guard',
  overdue: 'Not confirmed after 7 days',
}

export const RULING_LABELS: Record<Ruling, string> = {
  keep_old: 'Kept the old address',
  accept_flagged: 'Accepted the flagged address',
  typed: 'Typed the correct address',
  address_correct: 'Said the address is correct',
  confirm: 'Confirmed the address',
}

export type AddressLines = { street: string | null; barangay: string | null; city: string | null }
export type DetachmentAddress = { line1: string | null; line2: string | null; city: string | null }

/** One line, blanks left out; "No address on file" when nothing is there. */
export function addressText(a: AddressLines | null | undefined): string {
  const parts = [a?.street, a?.barangay, a?.city].map((p) => (p ?? '').trim()).filter(Boolean)
  return parts.length ? parts.join(', ') : 'No address on file'
}

export function hasAddressText(a: AddressLines | null | undefined): boolean {
  return !!a && [a.street, a.barangay, a.city].some((p) => (p ?? '').trim() !== '')
}

/** Lower-case, trim and collapse spaces; blank = ''. The comparison the database makes field by field (never a joined string). */
export function cleanPart(v: string | null | undefined): string {
  return (v ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** The same address, field by field, ignoring case and repeated spaces (a blank equals a missing value). */
export function sameAddress(a: AddressLines, b: AddressLines): boolean {
  return cleanPart(a.street) === cleanPart(b.street) && cleanPart(a.barangay) === cleanPart(b.barangay) && cleanPart(a.city) === cleanPart(b.city)
}

/** What HR's list functions return for one check (snake_case, as the database names it). `code` other than 'ok' is a refusal row. */
export type HrListRowRaw = {
  code: string
  live_since: string | null
  why: string | null
  /** The size of the whole view (every row carries it); only the HR list returns it. */
  total_count: number | null
  report_id: string | null
  employee_id: string | null
  guard_code: string | null
  guard_name: string | null
  detachment_id: string | null
  detachment_name: string | null
  seq: number | null
  submitted_at: string | null
  check_status: string | null
  decision_version: number | null
  is_overdue: boolean | null
  case_id: string | null
  opened_at: string | null
  flag_reason: string | null
  how_checked: string | null
  flag_note: string | null
  flagged_by_name: string | null
  restore_outcome: string | null
  restore_never_checked: boolean | null
  before_street: string | null; before_barangay: string | null; before_city: string | null
  sent_street: string | null; sent_barangay: string | null; sent_city: string | null
  current_street: string | null; current_barangay: string | null; current_city: string | null
  restore_street: string | null; restore_barangay: string | null; restore_city: string | null
  shared_count: number | null
  detachment_address_1: string | null; detachment_address_2: string | null; detachment_city: string | null
  clearance_kind: string | null
  clearance: string | null
  clearance_at: string | null
}

/** One row of HR's two views, camel-cased and typed. `current` is the address on file right now: what a ruling must send back as `expected`. */
export type HrAddressRow = {
  /** The check id (also the row id). */
  id: string
  employeeId: string
  guardCode: string | null
  guardName: string | null
  detachmentName: string | null
  submittedAt: string
  checkStatus: CheckStatus
  /** The check's decision version: what `hrDecideAddress` must send back. */
  version: number
  isOverdue: boolean
  /** Set for an open flag (the Open flags view). */
  caseId: string | null
  openedAt: string | null
  /** Set for the Needs HR check view: why no supervisor handled it. */
  why: HrWhy | null
  flagReason: FlagReason | null
  howChecked: HowChecked | null
  /** The supervisor's private note: HR's list is the only place it is returned. */
  flagNote: string | null
  flaggedByName: string | null
  restoreOutcome: RestoreOutcome | null
  restoreNeverChecked: boolean
  before: AddressLines
  /** The address the guard sent (for a flag: the flagged address). */
  sent: AddressLines
  current: AddressLines
  /** The address a flag put back, or would put back (the address before the guard's unchecked changes). */
  restore: AddressLines
  sharedCount: number
  detachmentAddress: DetachmentAddress
  clearance: { kind: 'matches' | 'corrected'; result: ClearanceResult; at: string | null } | null
}

const CHECK_STATUSES: readonly string[] = ['waiting', 'carried', 'confirmed', 'flagged', 'superseded', 'case_open', 'hr_ruled']
const REASONS: readonly string[] = ['wrong_address', 'looks_fake', 'could_not_explain', 'other']
const HOWS: readonly string[] = ['knows_area', 'interviewed', 'hr']
const OUTCOMES: readonly string[] = ['restored', 'changed_since', 'disputed']
const WHYS: readonly string[] = ['no_detachment', 'no_checker', 'overdue']
const CLEARANCES: readonly string[] = ['match', 'differs', 'unknown']

function oneOf<T extends string>(allowed: readonly string[], v: string | null): T | null {
  return v !== null && allowed.includes(v) ? (v as T) : null
}

/** A row that carries data (code 'ok' with a check). Anything else is skipped by the loader. */
export function mapHrRow(r: HrListRowRaw): HrAddressRow | null {
  if (r.code !== 'ok' || !r.report_id || !r.employee_id || !r.submitted_at) return null
  const kind = r.clearance_kind === 'matches' || r.clearance_kind === 'corrected' ? r.clearance_kind : null
  const result = oneOf<ClearanceResult>(CLEARANCES, r.clearance)
  return {
    id: r.report_id,
    employeeId: r.employee_id,
    guardCode: r.guard_code,
    guardName: r.guard_name,
    detachmentName: r.detachment_name,
    submittedAt: r.submitted_at,
    checkStatus: oneOf<CheckStatus>(CHECK_STATUSES, r.check_status) ?? 'waiting',
    version: r.decision_version ?? 0,
    isOverdue: r.is_overdue === true,
    caseId: r.case_id,
    openedAt: r.opened_at,
    why: oneOf<HrWhy>(WHYS, r.why),
    flagReason: oneOf<FlagReason>(REASONS, r.flag_reason),
    howChecked: oneOf<HowChecked>(HOWS, r.how_checked),
    flagNote: r.flag_note,
    flaggedByName: r.flagged_by_name,
    restoreOutcome: oneOf<RestoreOutcome>(OUTCOMES, r.restore_outcome),
    restoreNeverChecked: r.restore_never_checked === true,
    before: { street: r.before_street, barangay: r.before_barangay, city: r.before_city },
    sent: { street: r.sent_street, barangay: r.sent_barangay, city: r.sent_city },
    current: { street: r.current_street, barangay: r.current_barangay, city: r.current_city },
    restore: { street: r.restore_street, barangay: r.restore_barangay, city: r.restore_city },
    sharedCount: r.shared_count ?? 0,
    detachmentAddress: { line1: r.detachment_address_1, line2: r.detachment_address_2, city: r.detachment_city },
    clearance: kind && result ? { kind, result, at: r.clearance_at } : null,
  }
}

/** What the supervisor list returns (snake_case). Same refusal convention as HrListRowRaw; it carries no note and no HR-only columns. */
export type SupervisorListRowRaw = Omit<HrListRowRaw, 'why' | 'opened_at' | 'flag_note' | 'flagged_by_name'> & {
  /** Only the 'count' view's row. */
  waiting_count: number | null
  /** Which reports are in the whole narrowed list and whether each is in scope now (an order-independent hash, same on every row and page); a pass is steady only while it holds. */
  scope_fingerprint?: number | string | null
  decided_at: string | null
  case_status: string | null
  case_open: boolean | null
  in_scope: boolean | null
  can_act: boolean | null
}

export type SupervisorAddressRow = Omit<HrAddressRow, 'why' | 'flagNote' | 'flaggedByName' | 'openedAt'> & {
  caseStatus: CaseStatus | null
  decidedAt: string | null
  /** The guard has an open case right now. */
  caseOpen: boolean
  /** The guard is still in the actor's scope: false = the address columns are blank. */
  inScope: boolean
  /** False for an admin previewing a supervisor. */
  canAct: boolean
}
