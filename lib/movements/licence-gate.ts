// The client side of the expired-licence duty block (plan docs/superpowers/plans/2026-11-17-licence-duty-block.md, migrations
// 20261227100000 / 20261227100100). The database is the authority: every posting is judged under the guard's row lock by the writers
// and, behind them, by the BEFORE trigger on employees (SQLSTATE EWL01). This module only
//   - words the refusal (`licenceBlockMessage`, the fixed sentences),
//   - reads the writers' conflict replies (`licence_blocked`: a posting; `licence_unprovable`: a reversal the provenance ledger cannot
//     prove, which a Deployment editor may complete in place with a reason, owner decision O8),
//   - asks the friendly pre-check (`precheckLicencePosting`) so a screen can show the warning and the reason box before it files.
// Client-safe (no server imports): the Borrowed Guards view and the dialogs import it. The reason is only ever FORWARDED: whether a caller
// may override is decided in SQL (licence_override_actor_ok), never here.

export const LICENCE_BLOCK_CODE = 'EWL01'

export type LicenceVerdictState = 'valid' | 'expired' | 'missing' | 'pending_renewal'
export type LicenceBlockedState = 'expired' | 'missing'
export type LicenceMode = 'report' | 'enforce'

/** The override reason's bounds (O5): 1-500 characters after trim. The SQL issuer enforces them; the boxes use them for UX. */
export const LICENCE_REASON_MAX = 500

/** What a refused posting / reversal tells the screen. `canOverride` = licence_can_override() (a Deployment editor). */
export type LicenceBlockInfo = {
  state: LicenceBlockedState
  /** YYYY-MM-DD, or null for `missing`. */
  date: string | null
  canOverride: boolean
}

/** An action's refusal carrying the licence block: `unprovable` = a reversal the ledger cannot prove (O8), false = a posting. */
export type LicenceBlocked = LicenceBlockInfo & { unprovable: boolean }

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "2026-03-05" -> "5 Mar 2026" (the SQL's `FMDD Mon YYYY`). Pure string math on a date-only key. A malformed key is returned as-is. */
export function licenceDateText(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  if (!m) return iso
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}`
}

/** The fixed refusal text, exactly the trigger's: `Licence expired on <d Mon yyyy>` / `No licence expiry date on file`. */
export function licenceBlockMessage(state: LicenceBlockedState, date: string | null): string {
  return state === 'missing' || !date ? 'No licence expiry date on file' : `Licence expired on ${licenceDateText(date)}`
}

/** An undo / return / cancel of an expired or no-date person that the ledger cannot prove. Raised EWL01 (the safety net) maps to this;
 *  the call rolled back, nothing was changed. The sentence points at the reason box (O8). */
export const LICENCE_UNDO_REFUSED_MESSAGE =
  "This person's security licence is expired and this cannot be undone automatically. A Deployment editor can undo it by giving a reason."

/** The `licence_unprovable` reply for someone who may not override: the same sentence, never a box. */
export const LICENCE_UNPROVABLE_NO_BOX_MESSAGE = LICENCE_UNDO_REFUSED_MESSAGE

/** Shown by a screen when the pre-check RPC itself failed (never read a failed check as "not blocked"). */
export const LICENCE_CHECK_FAILED_MESSAGE = "Could not check the person's security licence — nothing was changed. Try again."

/** Bulk undo: the toast for rows left as they are because the undo cannot be proven (rev 5, F2). */
export function licenceBulkSkippedMessage(undone: number, skipped: number): string {
  const rows = skipped === 1 ? '1 left as it is' : `${skipped} left as they are`
  return `${undone} undone, ${rows}: the person's security licence is expired and the undo cannot be proven. A Deployment editor can undo them by giving a reason.`
}

/** True for the SQLSTATE the trigger raises (the safety net behind the friendly replies). */
export function isLicenceBlockError(error: { code?: unknown } | null | undefined): boolean {
  return error?.code === LICENCE_BLOCK_CODE
}

/** The text for a RAISED EWL01 (the trigger's safety net): its own fixed sentence when it has the known shape, else a generic one. Never other database text. */
export function licenceRaisedMessage(error: { message?: unknown } | null | undefined): string {
  const text = typeof error?.message === 'string' ? error.message.trim() : ''
  return /^(Licence expired on \d{1,2} [A-Z][a-z]{2} \d{4}|No licence expiry date on file)$/.test(text)
    ? text
    : "This person's security licence is expired or has no date, so this could not be applied."
}

/** A trimmed reason, or undefined when blank (a blank reason is never forwarded). Longer than the cap is kept so the SQL's check (and
 *  the box's own counter) decides, never a silent truncation. */
export function normalizeLicenceReason(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  return t.length > 0 ? t : undefined
}

/** Reads a writer's `licence_blocked` / `licence_unprovable` conflict reply into the screen's info, or null when the reply is neither. */
export function parseLicenceConflict(
  d: unknown,
): { kind: 'blocked' | 'unprovable'; info: LicenceBlockInfo } | null {
  if (d === null || typeof d !== 'object' || Array.isArray(d)) return null
  const r = d as Record<string, unknown>
  if (r.status !== 'conflict') return null
  const kind = r.reason === 'licence_blocked' ? 'blocked' : r.reason === 'licence_unprovable' ? 'unprovable' : null
  if (!kind) return null
  const state: LicenceBlockedState = r.licence_state === 'missing' ? 'missing' : 'expired'
  const date = typeof r.licence_expiry_date === 'string' && r.licence_expiry_date.length > 0 ? r.licence_expiry_date : null
  return { kind, info: { state, date, canOverride: r.can_override === true } }
}

export type LicencePrecheck = {
  mode: LicenceMode
  posting: boolean
  state: LicenceVerdictState
  date: string | null
  canOverride: boolean
  /** posting AND the person's verdict is expired / missing. */
  blocked: boolean
  /** blocked AND the mode is `enforce`: the filing will be refused without an override reason. */
  enforced: boolean
}

export type LicencePrecheckResult = { ok: true; check: LicencePrecheck } | { ok: false; message: typeof LICENCE_CHECK_FAILED_MESSAGE }

type PrecheckClient = {
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { code?: unknown } | null } | null | undefined>
}

/** Pure reading of the `licence_posting_precheck` reply; null when the body is not the documented shape (so the caller fails closed). */
export function readPrecheckReply(data: unknown): LicencePrecheck | null {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null
  const r = data as Record<string, unknown>
  const mode = r.mode === 'enforce' ? 'enforce' : r.mode === 'report' ? 'report' : null
  const state = r.state
  if (!mode || (state !== 'valid' && state !== 'expired' && state !== 'missing' && state !== 'pending_renewal')) return null
  if (typeof r.posting !== 'boolean') return null
  const posting = r.posting
  const blocked = posting && (state === 'expired' || state === 'missing')
  return {
    mode,
    posting,
    state,
    date: typeof r.licence_expiry_date === 'string' && r.licence_expiry_date.length > 0 ? r.licence_expiry_date : null,
    canOverride: r.can_override === true,
    blocked,
    enforced: blocked && mode === 'enforce',
  }
}

/**
 * Asks the database whether writing `patch` onto the person would be a posting and what their licence verdict is (the INVOKER RPC
 * `licence_posting_precheck`; `employeeId` null = an HR create, `patch` then carries the whole row). A failed call, a thrown call or an
 * unrecognisable body FAILS CLOSED (`ok: false`): a check that did not run must never read as "not blocked".
 */
export async function precheckLicencePosting(
  supabase: PrecheckClient,
  employeeId: string | null,
  patch: Record<string, unknown>,
): Promise<LicencePrecheckResult> {
  try {
    const reply = await supabase.rpc('licence_posting_precheck', { p_employee_id: employeeId, p_patch: patch })
    if (!reply || reply.error) return { ok: false, message: LICENCE_CHECK_FAILED_MESSAGE }
    const check = readPrecheckReply(reply.data)
    return check ? { ok: true, check } : { ok: false, message: LICENCE_CHECK_FAILED_MESSAGE }
  } catch {
    return { ok: false, message: LICENCE_CHECK_FAILED_MESSAGE }
  }
}
