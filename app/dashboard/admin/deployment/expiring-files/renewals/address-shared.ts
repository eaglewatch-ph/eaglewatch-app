// Server-only helpers for the renewal address check, shared by approveRenewal / bulkApproveRenewals (actions.ts), the Decide action and the
// detail loader (address-actions.ts) and the page loaders (queries.ts). Lives outside any 'use server' file on purpose: these take the
// service-role client as an argument and must never become remotely callable actions.
//
// LOGGING (plan F4): nothing here logs an error OBJECT or message from the address table or its functions (a CHECK / RLS error can echo the
// row, which is a home address). Failures log a constant message and the Postgres `code` only.
import 'server-only'
import { logAuditEvent } from '@/lib/audit-log'
import { gate as rateGate } from '@/lib/rate-limit/wrap'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { makeOptionCanon } from '@/lib/master-sheet/import-plan'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { geocodeEmployeeIfUnchanged } from '@/lib/geo/geocode-employee'
import { createAdminClientAs } from '@/lib/supabase/admin'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'
import { sameAddress, type AddressOutcome, type HomeAddress, type ParsedAddressDecision, type ParsedApproverCheck } from '@/lib/doc201/renewal-address'
import { loadAddressOnFile } from '@/lib/doc201/renewal-address-server'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Admin = any

export type AddressRowLabels = { address_check: 'same' | 'different'; address_decision: 'applied' | 'kept_old' | null; address_on_file_hash: string }

/** One submission's address row (labels only), or `null` when it has none. ANY failed read (a missing table included) is `ok: false`: the caller approves nothing. */
export async function readAddressRow(admin: Admin, submissionId: string): Promise<{ ok: true; row: AddressRowLabels | null } | { ok: false }> {
  try {
    const { data, error, status } = await admin.from('doc201_renewal_address')
      .select('address_check, address_decision, address_on_file_hash').eq('submission_id', submissionId).maybeSingle()
    if (error) { console.error('[doc201] address row read failed', { code: error.code }); return { ok: false } }
    // An error-less status 0 reply is a network failure, not "no address row" (same contract as fetchAllRows / selectAllInChunks).
    if (status === 0) { console.error('[doc201] address row read never reached the server'); return { ok: false } }
    return { ok: true, row: (data as AddressRowLabels | null) ?? null }
  } catch {
    console.error('[doc201] address row read threw')
    return { ok: false }
  }
}

/** Address rows (labels only) for many submissions, keyed by submission id; `null` when the read failed (the caller approves / shows nothing). */
export async function readAddressRows(admin: Admin, submissionIds: string[]): Promise<Map<string, AddressRowLabels> | null> {
  try {
    const rows = await selectAllInChunks<AddressRowLabels & { submission_id: string }>(
      [...new Set(submissionIds)],
      (chunk) => admin.from('doc201_renewal_address').select('submission_id, address_check, address_decision, address_on_file_hash').in('submission_id', chunk),
      { tiebreak: 'submission_id' },
    )
    return new Map(rows.map((r) => [r.submission_id, r]))
  } catch {
    console.error('[doc201] address rows read failed')
    return null
  }
}

const WAITING_PAGE = 500

/**
 * Every submission an address decision may be taken on now (doc201_renewal_address_waiting, the one rule). With a `limit` it returns that page of the
 * function's own (deterministic) order; WITHOUT one it pages the function to completion, because the membership checks that call it must not stop at
 * the API's 1,000-row cap. Any failed page fails the whole read (`null`).
 */
export async function loadWaitingAddressIds(
  admin: Admin, opts: { limit?: number | null; offset?: number } = {},
): Promise<{ ids: string[]; total: number } | null> {
  type WaitingRow = { submission_id: string; total_count: number | string }
  const page = async (limit: number | null, offset: number): Promise<WaitingRow[] | null> => {
    const { data, error, status } = await admin.rpc('doc201_renewal_address_waiting', { p_limit: limit, p_offset: offset })
    if (error) { console.error('[doc201] waiting addresses read failed', { code: error.code }); return null }
    // An error-less status 0 reply is a network failure, not an empty list.
    if (status === 0) { console.error('[doc201] waiting addresses read never reached the server'); return null }
    return (data ?? []) as WaitingRow[]
  }
  try {
    if (opts.limit != null) {
      const rows = await page(opts.limit, opts.offset ?? 0)
      if (!rows) return null
      return { ids: rows.map((r) => r.submission_id), total: rows.length > 0 ? Number(rows[0].total_count) : 0 }
    }
    const ids: string[] = []
    let total = 0
    for (let offset = opts.offset ?? 0; ; offset += WAITING_PAGE) {
      const rows = await page(WAITING_PAGE, offset)
      if (!rows) return null
      if (rows.length === 0) break
      if (offset === (opts.offset ?? 0)) total = Number(rows[0].total_count)
      ids.push(...rows.map((r) => r.submission_id))
      if (!(ids.length < total)) break
    }
    return { ids, total }
  } catch {
    console.error('[doc201] waiting addresses read threw')
    return null
  }
}

/**
 * Which of THESE submissions an address decision may be taken on now (doc201_renewal_address_waiting_among: the one rule of the waiting list, filtered
 * to the given ids, ONE atomic read; no paging through the whole list). Returns the waiting subset, or `null` when the read failed (the caller
 * approves / shows nothing). Chunked: a call never sends more than 100 ids.
 */
export async function waitingAmong(admin: Admin, ids: string[]): Promise<Set<string> | null> {
  const unique = [...new Set(ids)]
  const out = new Set<string>()
  try {
    for (let i = 0; i < unique.length; i += 100) {
      const { data, error, status } = await admin.rpc('doc201_renewal_address_waiting_among', { p_ids: unique.slice(i, i + 100) })
      if (error) { console.error('[doc201] waiting addresses membership read failed', { code: error.code }); return null }
      // An error-less status 0 reply is a network failure, not an empty answer.
      if (status === 0) { console.error('[doc201] waiting addresses membership read never reached the server'); return null }
      for (const r of (data ?? []) as { submission_id: string }[]) out.add(r.submission_id)
    }
    return out
  } catch {
    console.error('[doc201] waiting addresses membership read threw')
    return null
  }
}

// ---- the approver's check (F5): labels, the lost-response read, the checked transitions and the checked revert ------------------------------------

export type ApprovalLabels = {
  submission_id: string
  approver_check: 'matches' | 'corrected'
  via_bulk: boolean
  checked_at: string
  address_decision: 'applied' | 'kept_old' | null
}

/** The History labels of the OWNED approver checks among these submissions (doc201_renewal_address_approval_labels: kind, date, bulk flag, decision;
 *  never an address). Chunked at 100 ids. `null` when ANY chunk failed (an error, a status 0 reply, a missing function): the caller marks rows unavailable. */
export async function readApprovalLabels(admin: Admin, ids: string[]): Promise<Map<string, ApprovalLabels> | null> {
  const unique = [...new Set(ids)]
  const out = new Map<string, ApprovalLabels>()
  try {
    for (let i = 0; i < unique.length; i += 100) {
      const { data, error, status } = await admin.rpc('doc201_renewal_address_approval_labels', { p_ids: unique.slice(i, i + 100) })
      if (error) { console.error('[doc201] approval labels read failed', { code: error.code }); return null }
      if (status === 0) { console.error('[doc201] approval labels read never reached the server'); return null }
      for (const r of (data ?? []) as ApprovalLabels[]) out.set(r.submission_id, r)
    }
    return out
  } catch {
    console.error('[doc201] approval labels read threw')
    return null
  }
}

export type CorrectionRecovery = { owned: boolean; decision: 'applied' | 'kept_old' | null; decidedBy: string | null; op: string | null }

/** SERVER-ONLY lost-response read for a correction decision (doc201_renewal_address_approval_recovery): who decided, with which per-call op. Never
 *  put it in a list payload. `null` when the read failed (the decision then stays waiting). */
export async function readCorrectionRecovery(admin: Admin, submissionId: string): Promise<CorrectionRecovery | null> {
  try {
    const { data, error, status } = await admin.rpc('doc201_renewal_address_approval_recovery', { p_submission: submissionId })
    if (error) { console.error('[doc201] correction recovery read failed', { code: error.code }); return null }
    if (status === 0) { console.error('[doc201] correction recovery read never reached the server'); return null }
    const r = (Array.isArray(data) ? data[0] : data) as
      { owned?: boolean; address_decision?: string | null; address_decided_by?: string | null; address_decision_op?: string | null } | null | undefined
    if (!r) return null
    const decision = r.address_decision === 'applied' || r.address_decision === 'kept_old' ? r.address_decision : null
    return { owned: r.owned === true, decision, decidedBy: r.address_decided_by ?? null, op: r.address_decision_op ?? null }
  } catch {
    console.error('[doc201] correction recovery read threw')
    return null
  }
}

/** The `p_check` jsonb of the checked transitions, every key present (the database refuses a missing one). A "matches" carries no typed address. */
export function approverCheckPayload(plan: ParsedApproverCheck, viaBulk: boolean): Record<string, string | boolean | null> {
  const typed = plan.kind === 'corrected' ? plan.value : null
  return {
    check: plan.kind,
    via_bulk: viaBulk,
    expected_street: plan.expected.street, expected_barangay: plan.expected.barangay, expected_city: plan.expected.city, expected_province: plan.expected.province,
    street: typed?.street ?? null, barangay: typed?.barangay ?? null, city: typed?.city ?? null, province: typed?.province ?? null,
  }
}

export type CheckedTransition =
  | { kind: 'ok' }
  | { kind: 'already_decided' }
  | { kind: 'rev_changed' }       // claim and checked close: the row is still pending but its revision is no longer the one the approver loaded
  | { kind: 'already_applied' }   // claim only: a pending submission whose apply already committed (only the recovery may approve it)
  | { kind: 'no_event' }
  | { kind: 'cancelled' }
  | { kind: 'changed' }           // the on-file address is no longer the one the approver saw (also: it changed before the apply committed)
  | { kind: 'refused' }           // the database refused the check (has_proposal, none_on_file, same_as_on_file, already_published, not_address_document, ...)
  | { kind: 'unavailable' }       // DEFINITE refusal: nothing committed (incl. PGRST202 = the RPC does not exist yet)
  | { kind: 'uncertain' }         // transport failure / status 0 / throw / connection-class code: the call may have committed
  | { kind: 'other'; result: unknown }

/** Reads the answer of doc201_renewal_claim_approve_checked / _recover_approved_checked / doc201_close_already_current_checked. Logs a constant message
 *  and the Postgres `code` only (an error's DETAIL could carry the row, which is a home address). */
export function mapCheckedTransition(
  r: { data: unknown; error: { code?: string; message?: string; hint?: string } | null; status?: number } | null,
  thrown?: boolean,
): CheckedTransition {
  if (thrown || !r) { console.error('[doc201] checked address transition threw or never answered'); return { kind: 'uncertain' } }
  const { data, error, status } = r
  if (error) {
    if (error.message === 'doc201_address_changed' || error.message === 'doc201_address_changed_before_apply') return { kind: 'changed' }
    if (error.message === 'doc201_address_check_refused') {
      // app and SQL disagree on the document type: a bug to see, never a retry (the typed address is not in this message)
      if (error.hint === 'not_address_document') console.error('[doc201] address check refused: not an address document', { code: error.code })
      return { kind: 'refused' }
    }
    console.error('[doc201] checked address transition failed', { code: error.code })
    return isDefiniteRefusal(error, status) ? { kind: 'unavailable' } : { kind: 'uncertain' }
  }
  if (status === 0) { console.error('[doc201] checked address transition never reached the server'); return { kind: 'uncertain' } }
  const s = (data as { status?: string } | null)?.status
  if (s === 'ok') return { kind: 'ok' }
  if (s === 'already_decided') return { kind: 'already_decided' }
  if (s === 'rev_changed') return { kind: 'rev_changed' }
  if (s === 'already_applied') return { kind: 'already_applied' }
  if (s === 'no_event') return { kind: 'no_event' }
  if (s === 'cancelled') return { kind: 'cancelled' }
  return { kind: 'other', result: data }
}

/** Calls one of the checked transition functions and maps its answer; a throw is `uncertain` (the call may have committed). */
export async function callCheckedTransition(admin: Admin, fn: string, args: Record<string, unknown>): Promise<CheckedTransition> {
  try {
    return mapCheckedTransition(await admin.rpc(fn, args))
  } catch {
    return mapCheckedTransition(null, true)
  }
}

export type CheckedRevert = 'reverted' | 'cancelled' | 'applied' | 'unknown'

/** doc201_renewal_revert_claim_checked: undoes THIS attempt's claim AND its private check row in one transaction, under the submission lock, and
 *  tombstones the attempt. `reverted` (this call cleared the claim) / `cancelled` (it was already gone) both mean no claim of this attempt exists or can ever exist; `applied` means the apply consumed
 *  it (the approval stands). It never falls back to reading applied_claim_id: the answer is given under the lock. */
export async function revertClaimChecked(admin: Admin, submissionId: string, claimId: string): Promise<CheckedRevert> {
  try {
    const { data, error, status } = await admin.rpc('doc201_renewal_revert_claim_checked', { p_submission: submissionId, p_claim_id: claimId })
    if (error) { console.error('[doc201] checked revert failed', { code: error.code }); return 'unknown' }
    if (status === 0) { console.error('[doc201] checked revert never reached the server'); return 'unknown' }
    const s = (data as { status?: string } | null)?.status
    if (s === 'reverted') return 'reverted'
    if (s === 'cancelled') return 'cancelled'
    if (s === 'applied') return 'applied'
    return 'unknown'
  } catch {
    console.error('[doc201] checked revert threw')
    return 'unknown'
  }
}

/** Fast pre-write staleness check (the RPC repeats it atomically): does the employee still hold exactly what the reviewer saw? */
export async function checkOnFileUnchanged(employeeId: string, expected: HomeAddress, gate: string): Promise<'ok' | 'changed' | 'unavailable'> {
  try {
    const cur = await loadAddressOnFile(employeeId, gate)
    if (!cur) return 'unavailable'
    return sameAddress(cur, expected) ? 'ok' : 'changed'
  } catch {
    console.error('[doc201] address on file read failed')
    return 'unavailable'
  }
}

/** The managed city list (labels + old spellings) as the RPC resolves a typed city; `null` when it cannot be read (the caller then keeps its conservative answer). */
async function loadCityCanon(admin: Admin): Promise<((v: string) => string) | null> {
  try {
    const values = await fetchAllRows<{ id: string; label: string }>(() => admin.from('option_list_values').select('id, label').eq('list_key', 'city'))
    const aliases = await fetchAllRows<{ option_id: string; alias_norm: string }>(() => admin.from('option_list_aliases').select('option_id, alias_norm').eq('list_key', 'city'), 1000, { tiebreak: 'alias_norm' })
    return makeOptionCanon(values, aliases)
  } catch {
    console.error('[doc201] city list read failed')
    return null
  }
}

/**
 * The address step that runs AFTER an approval committed (all three success exits of approveRenewal) and for a Decide on a waiting row: one call
 * to doc201_renewal_decide_address, then a best-effort re-geocode of the SAVED canonical address behind the paid-call rate gate, then the audit
 * event (decision + scan-check flag, never address text). It NEVER throws and never fails the approval: anything that is not a recorded decision
 * comes back as `waiting` (or `changed` / `city_not_listed`), and the row stays decidable from the Decided list. When the RPC errors or its response
 * is lost the stamp is RE-READ before reporting `waiting`: the decision may have committed.
 */
export async function finishAddress(
  admin: Admin,
  args: { submissionId: string; employeeId: string; userId: string; plan: ParsedAddressDecision; source?: 'proposal' | 'correction' },
): Promise<AddressOutcome> {
  const { submissionId, employeeId, userId, plan } = args
  const correction = args.source === 'correction'
  // One id per CALL: the correction's decision row stores it, so a lost response is attributed to THIS call and no other (R-P2-6).
  const op = crypto.randomUUID()
  const applied = plan.decision === 'applied'
  let outcome: AddressOutcome = 'waiting'
  let alreadyAudited = false
  let saved = null as { street: string | null; barangay: string | null; city: string | null; province: string | null } | null
  try {
    // As the approver: the RPC writes the employee's address, and the edit history names who changed it.
    const { data, error } = await createAdminClientAs(userId).rpc(correction ? 'doc201_renewal_decide_correction' : 'doc201_renewal_decide_address', {
      p_submission: submissionId, p_actor: userId, ...(correction ? { p_op: op } : {}), p_decision: plan.decision,
      p_street: applied ? plan.value.street : null, p_barangay: applied ? plan.value.barangay : null,
      p_city: applied ? plan.value.city : null, p_province: applied ? plan.value.province : null,
      p_expected_street: applied ? plan.expected.street : null, p_expected_barangay: applied ? plan.expected.barangay : null,
      p_expected_city: applied ? plan.expected.city : null, p_expected_province: applied ? plan.expected.province : null,
    })
    if (error) throw Object.assign(new Error('address rpc'), { pgCode: error.code })
    const r = (data ?? {}) as { status?: string; decision?: string; saved?: typeof saved }
    if (r.status === 'applied' || r.status === 'kept_old') {
      outcome = r.status
      saved = r.saved ?? null
    } else if (r.status === 'already_decided' || r.status === 'already_decided_other') {
      outcome = 'already_decided' // the RPC wrote nothing: an earlier stamp, never reported or audited as this call's decision
    } else if (r.status === 'changed') outcome = 'changed'
    else if (r.status === 'city_not_listed') outcome = 'city_not_listed'
    else if (r.status === 'not_decidable' || r.status === 'no_address_row' || r.status === 'no_approval_row' || r.status === 'nothing_to_decide') outcome = 'not_decidable'
  } catch (e) {
    console.error('[doc201] address decision failed', { code: (e as { pgCode?: string }).pgCode })
    if (correction) {
      // The call's own op decides: only a decision stamped with THIS op, by THIS actor, with THIS decision is this call's. Another reviewer's, this
      // user's other tab (a different op) or a different decision is already_decided, and is never audited here. An unreadable answer stays waiting.
      const rec = await readCorrectionRecovery(admin, submissionId)
      if (rec && rec.owned && rec.decision) {
        outcome = rec.decidedBy === userId && rec.op === op && rec.decision === plan.decision ? rec.decision : 'already_decided'
      }
    } else try {
      const { data } = await admin.from('doc201_renewal_address').select('address_decision, address_decided_by').eq('submission_id', submissionId).maybeSingle()
      if (data?.address_decision === 'applied' || data?.address_decision === 'kept_old') {
        // Only a stamp by THIS actor with THIS call's decision is this call's (a lost response); anything else (another reviewer, or this user's other tab) is not.
        const own = data.address_decided_by === userId && data.address_decision === plan.decision
        if (!own) outcome = 'already_decided'
        else if (plan.decision === 'kept_old') outcome = 'kept_old'
        else {
          // The same reviewer can Apply DIFFERENT text from two tabs: the stamp alone cannot tell which one committed. It is this call's only when
          // the address now on file is what THIS call sent (cleaned like sameAddress; the city case-insensitively). Only when that misses is the
          // sent city resolved through the list: the database saves the canonical label for an old spelling. Anything else, or an unreadable
          // address on file or (for that second look) city list, is not reported or audited as this call's.
          const cur = await loadAddressOnFile(employeeId, 'finishAddress: requireAdminSectionEdit(deployment)')
          const lower = (v: HomeAddress): HomeAddress => ({ ...v, city: v.city?.toLowerCase() ?? null })
          let same = !!cur && sameAddress(lower(cur), lower(plan.value))
          if (cur && !same && plan.value.city) {
            const canon = await loadCityCanon(admin)
            same = !!canon && sameAddress(lower(cur), lower({ ...plan.value, city: canon(plan.value.city) }))
          }
          outcome = same ? 'applied' : 'already_decided'
        }
      }
      // Recovery only: the same reviewer sending the same Apply from two tabs leaves the same stamp and address for either call, so the other
      // call may already have logged this decision. One decision, one audit row: skip when the submission already has one (this avoids a refused
      // insert in the sequential case). The database is what guarantees it: the unique index audit_log_one_address_decision_uq refuses a second row
      // (23505) when two calls pass this check together. An unreadable check logs anyway (a missing audit row is worse than a refused duplicate).
      if (outcome === 'applied' || outcome === 'kept_old') {
        const { data: prior, error: priorErr } = await admin.from('audit_log').select('id')
          .eq('action', 'doc201_renewal.address_decision').eq('resource_id', submissionId).limit(1).maybeSingle()
        alreadyAudited = !priorErr && !!prior
      }
    } catch { /* stays waiting */ }
  }
  if (outcome === 'applied' && saved) {
    try {
      const rl = await rateGate('geocode_single', `user:${userId}`, { userId, resourceType: 'geocode_single' })
      // As the approver (x-ew-actor): the pin refresh is part of their decision, so the employee edit history names them (#2746).
      if (rl.allowed) await geocodeEmployeeIfUnchanged(createAdminClientAs(userId) as unknown as Parameters<typeof geocodeEmployeeIfUnchanged>[0], { id: employeeId, ...saved })
    } catch { /* the pin is refreshed by the next geocode run; never fatal */ }
  }
  if ((outcome === 'applied' || outcome === 'kept_old') && !alreadyAudited) {
    // One row per submission is enforced by audit_log_one_address_decision_uq: a concurrent second insert is refused (23505) and swallowed here.
    await logAuditEvent({
      action: 'doc201_renewal.address_decision', resourceType: 'doc201_renewal_submissions', resourceId: submissionId,
      metadata: { submissionId, employeeId, decision: outcome, scanChecked: plan.decision === 'applied' },
    }).catch(() => {})
  }
  return outcome
}
