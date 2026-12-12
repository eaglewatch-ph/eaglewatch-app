// lib/employees/reclassify-pure.ts
// Deliberately NOT types/master-lists.ts's EmployeeType, which also has
// 'office': an office record is not promotable or demotable. Named apart so the
// two unions can't be mistaken for each other.
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'

export type ReclassifiableType = 'guard' | 'supervisor' | 'sa'
export type ReclassifyDirection = 'promote' | 'demote' | 'lateral'

export const RECLASSIFIABLE_TYPES: readonly ReclassifiableType[] = ['guard', 'supervisor', 'sa']

export const RECLASSIFY_TYPE_LABEL: Record<ReclassifiableType, string> = {
  guard: 'Guard',
  supervisor: 'Supervisor',
  sa: 'Security Assistant',
}

/** The chain-of-command titles a supervisor slot may carry. Mirrors the SQL
 *  constant in reclassify_employee() (20261112100000): change one, change both. */
export const SUPERVISOR_SLOT_TITLES = [
  'Detachment Commander',
  'Assistant Detachment Commander',
  'Supervisor',
  'Supervisor Reliever',
] as const

export interface ReclassifyDecision {
  ok: boolean
  error?: string
  toType?: ReclassifiableType
  direction?: ReclassifyDirection
}

export function isReclassifiable(type: string | null | undefined): type is ReclassifiableType {
  return type === 'guard' || type === 'supervisor' || type === 'sa'
}

/** guard → anything is a promotion, anything → guard a demotion, sa ↔ supervisor
 *  is lateral. Same split as the history direction written by the RPC. */
export function directionFor(from: ReclassifiableType, to: ReclassifiableType): ReclassifyDirection {
  if (from === 'guard') return 'promote'
  if (to === 'guard') return 'demote'
  return 'lateral'
}

/** Every transition between guard, supervisor and sa; an office record (or any
 *  other type) is refused, and so is "no change". */
export function planReclassification(currentType: string, targetType: string): ReclassifyDecision {
  if (!isReclassifiable(currentType)) {
    return { ok: false, error: 'Only a guard, supervisor or Security Assistant record can change role.' }
  }
  if (!isReclassifiable(targetType)) return { ok: false, error: 'Invalid target role.' }
  if (currentType === targetType) {
    return { ok: false, error: `They are already a ${RECLASSIFY_TYPE_LABEL[currentType]}.` }
  }
  return { ok: true, toType: targetType, direction: directionFor(currentType, targetType) }
}

/** The roles a record of this type may move to (empty for office). */
export function validTargets(currentType: string): ReclassifiableType[] {
  if (!isReclassifiable(currentType)) return []
  return RECLASSIFIABLE_TYPES.filter((t) => t !== currentType)
}

/** Promote: guard → supervisor|sa. */
export function planPromotion(currentType: string, targetType: 'supervisor' | 'sa'): ReclassifyDecision {
  if (currentType !== 'guard') return { ok: false, error: 'Only a guard can be promoted.' }
  if (targetType !== 'supervisor' && targetType !== 'sa') return { ok: false, error: 'Invalid target role.' }
  return planReclassification(currentType, targetType)
}

/** Demote: supervisor|sa → guard. */
export function planDemotion(currentType: string): ReclassifyDecision {
  if (currentType !== 'supervisor' && currentType !== 'sa') {
    return { ok: false, error: 'Only a supervisor or SA can be demoted to guard.' }
  }
  return planReclassification(currentType, 'guard')
}

/** A reason is required for anything but a promotion. */
export function reasonRequired(direction: ReclassifyDirection): boolean {
  return direction !== 'promote'
}

/** History label (profile timeline, Promotions tab, export). Unknown values fall
 *  back to a neutral label so a future direction never renders blank. */
/** Short noun for table badges / the CSV export ('Promote', 'Demote', 'Role change'). */
export function reclassifyDirectionShortLabel(direction: string): string {
  return direction === 'promote' ? 'Promote' : direction === 'demote' ? 'Demote' : 'Role change'
}

export function reclassifyDirectionLabel(direction: string): string {
  switch (direction) {
    case 'promote': return 'Promoted'
    case 'demote': return 'Demoted'
    case 'lateral': return 'Changed role'
    default: return 'Changed role'
  }
}

/** The directions the history surfaces accept in a URL filter. */
export const RECLASSIFY_DIRECTION_FILTERS = ['promote', 'demote', 'lateral'] as const
export type ReclassifyDirectionFilter = (typeof RECLASSIFY_DIRECTION_FILTERS)[number]

export function parseDirectionFilter(value: string | null | undefined): ReclassifyDirectionFilter | undefined {
  return (RECLASSIFY_DIRECTION_FILTERS as readonly string[]).includes(value ?? '')
    ? (value as ReclassifyDirectionFilter)
    : undefined
}

// ---------------------------------------------------------------------------
// Fixed, actionable text for every refusal the RPC can raise (h34: never the
// exception text). The RPC's message starts with a fixed `reclassify_<token>`.
// ---------------------------------------------------------------------------

export const RECLASSIFY_RETRY_MESSAGE =
  'Another update to this employee was in progress, so nothing was changed. Try again in a moment.'
// A rejected action says nothing about whether the RPC committed (a lost response, a throw after the commit), so the UI must not claim
// "nothing was changed". Shared by the Change role dialog and the Promote guard modal.
export const RECLASSIFY_UNCONFIRMED_MESSAGE = 'Could not confirm the role change. Reload the page to see the current role.'
export const RECLASSIFY_FAILED_MESSAGE =
  'Could not change the role, and nothing was changed. Try again, and tell an administrator if it keeps failing.'

const RECLASSIFY_ERROR_TEXT: Record<string, string> = {
  not_found: 'Employee not found.',
  stale: 'This employee’s role changed since you opened this page. Reload and try again.',
  unsupported: 'That role change is not supported for this record.',
  terminal_status:
    'A separated employee (resigned, dismissed, AWOL, back-out or deceased) cannot be promoted or moved to a supervisory role.',
  detachment_not_found: 'That detachment no longer exists. Pick another one or leave it blank.',
  detachment_terminated: 'That store is terminated. Pick another detachment or leave it blank.',
  slot_title_required: 'Choose a chain-of-command title for the detachment slot.',
  slot_title_invalid: 'That title cannot be used for this role. Pick one of the supervisor titles.',
  slot_not_allowed: 'A guard does not hold a supervisor slot.',
  sa_conflict: 'That store already has a Security Assistant. Pick another detachment, or remove the current one first.',
  update_failed: RECLASSIFY_RETRY_MESSAGE,
  // The 10-arg RPC refused p_audit (20261113100000) before changing anything. The app builds p_audit and refuses a bad actor
  // itself, so this is a bug or a drifted deploy, not something the user can fix: the generic definite text, never uncertain.
  bad_audit: RECLASSIFY_FAILED_MESSAGE,
}

/** The ten argument names of the audit-writing reclassify_employee overload, in SQL order. reclassifyCore sends exactly
 *  these keys (null, never undefined: JSON drops undefined and PostgREST answers PGRST202 for a missing name), and a unit
 *  test checks the list against the migration so a rename cannot ship green. */
export const RECLASSIFY_RPC_ARG_KEYS = [
  'p_employee_id',
  'p_expected_type',
  'p_to_type',
  'p_reason',
  'p_changed_by',
  'p_update_login_account_ids',
  'p_detachment_id',
  'p_slot_position',
  'p_context_detachment_id',
  'p_audit',
] as const

/** The fixed `reclassify_<token>` the RPC raised, or null for anything else (a log field must be an enum, never free text). */
export function reclassifyErrorToken(err: { message?: string | null } | null | undefined): string | null {
  const token = /^reclassify_([a-z_]+)/.exec(err?.message ?? '')?.[1]
  return token && Object.hasOwn(RECLASSIFY_ERROR_TEXT, token) ? `reclassify_${token}` : null
}

/**
 * Is a returned RPC error one that may follow a COMMITTED change (house rule S)? postgrest-js does not throw when the
 * connection drops: it resolves { error: { code: '', message: 'TypeError: fetch failed' }, status: 0 }. Only a real SQLSTATE
 * on a real response (isDefiniteRefusal) proves the database refused, so nothing changed.
 */
export function isReclassifyUncertain(
  err: { code?: string | null } | null | undefined,
  status?: number,
): boolean {
  return !!err && !isDefiniteRefusal(err, status)
}

/** Map a PostgREST/Postgres error from the RPC to fixed user text. `status` is the response status, when known. */
export function mapReclassifyError(
  err: { code?: string | null; message?: string | null } | null | undefined,
  status?: number,
): string {
  if (isReclassifyUncertain(err, status)) return RECLASSIFY_UNCONFIRMED_MESSAGE
  const code = err?.code ?? ''
  // 40P01 deadlock (vs an offboarding), 40001 serialization, 55P03 lock timeout.
  if (code === '40P01' || code === '40001' || code === '55P03') return RECLASSIFY_RETRY_MESSAGE
  const message = err?.message ?? ''
  const token = /^reclassify_([a-z_]+)/.exec(message)?.[1]
  if (token && RECLASSIFY_ERROR_TEXT[token]) return RECLASSIFY_ERROR_TEXT[token]
  // The store-group renumber triggers can abort the transaction too.
  if (/renumber/i.test(message)) return RECLASSIFY_RETRY_MESSAGE
  return RECLASSIFY_FAILED_MESSAGE
}

/** Why a login account's roles were left alone. The first four come from the
 *  RPC; the last three are decided by the app before it calls the RPC. */
export type SkipReason =
  | 'not_linked_to_employee'
  | 'linked_to_other_employee'
  | 'no_profile'
  | 'account_deactivated'
  | 'protected_account'
  | 'system_account'
  | 'no_users_permission'

const SKIP_TEXT: Record<SkipReason, string> = {
  not_linked_to_employee: 'is no longer linked to this employee',
  linked_to_other_employee: 'is also linked to another employee',
  no_profile: 'has no profile',
  account_deactivated: 'is deactivated',
  protected_account: 'is an admin account, which only the Super Admin can change',
  system_account: 'is the built-in automation account',
  no_users_permission: 'needs edit access to Manage Users, which your access level does not have',
}

export function skipReasonText(reason: string): string {
  return SKIP_TEXT[reason as SkipReason] ?? 'was not changed'
}

/** A permanent-out employee (resigned, dismissed, AWOL, back-out, deceased) cannot
 *  be promoted or moved (F7); demote stays allowed. Mirrors the RPC's status guard. */
export function terminalBlocksTarget(
  status: string | null | undefined,
  direction: ReclassifyDirection,
): boolean {
  return direction !== 'demote' && isPermanentOutStatus(status)
}

export interface RoleTargetOption {
  type: ReclassifiableType
  label: string
  direction: ReclassifyDirection
  /** Set when the option is shown but cannot be chosen (F7 terminal status). */
  disabledReason?: string
}

export const TERMINAL_TARGET_REASON =
  'Not available: this employee has separated (resigned, dismissed, AWOL, back-out or deceased). They can only be demoted to Guard.'

/** The dialog's target list: only valid transitions, with the F7 terminal-status
 *  options disabled and explained rather than hidden. */
export function roleTargetOptions(currentType: string, status: string | null | undefined): RoleTargetOption[] {
  if (!isReclassifiable(currentType)) return []
  return validTargets(currentType).map((type) => {
    const direction = directionFor(currentType, type)
    return {
      type,
      label: RECLASSIFY_TYPE_LABEL[type],
      direction,
      ...(terminalBlocksTarget(status, direction) ? { disabledReason: TERMINAL_TARGET_REASON } : {}),
    }
  })
}

/** The warning both role-change surfaces (Change role, Promote from a Supervisors tab) show before any role change:
 *  the RPC deletes every slot the person holds, on every detachment. */
export const SLOT_REMOVAL_WARNING =
  'Every current detachment slot, including Safety Marshal and CCTV posts, is removed on any role change.'

/** "Currently: Store A (Supervisor); Store B." for the slots about to be removed, or '' when there are none. */
export function currentSlotsText(
  assignments: ReadonlyArray<{ detachment_name: string | null; position: string | null }>,
): string {
  if (assignments.length === 0) return ''
  return `Currently: ${assignments.map((a) => `${a.detachment_name ?? 'a detachment'}${a.position ? ` (${a.position})` : ''}`).join('; ')}.`
}

/** "Removed from 2 detachment slots." (result lists and the promote toast). */
export function slotsRemovedText(count: number): string {
  return `Removed from ${count} detachment slot${count === 1 ? '' : 's'}.`
}
