'use server'

// Row actions for the UIR -> McDo form auto-send (plan Task 11). Every write goes through the `mcdo_transition` RPC with the
// expected state and input_rev (a miss is a fixed "changed while you were deciding" error); the service role is used only
// after the caller's UIR scope is proven. Authorization denials THROW (h13); everything else is `{ ok, data } | { error }`.
import { revalidatePath } from 'next/cache'
import { unstable_rethrow } from 'next/navigation'
import { requireSaOrAdmin, assertSaUirAccess, type SaAccess } from '@/lib/auth'
import { isUirInOwnRowScope } from '@/lib/uir/row-scope'
import { requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { gate } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { isUuid } from '@/lib/uuid'
import { savePicksCore } from '@/lib/mcdo-form/roving-pick'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { UIR_SECTIONS } from '@/lib/uir/sections'
import { findLiveChoice, resolveQuestions, typeQuestion } from '@/lib/mcdo-form/definition'
import { MCDO_COLOURS, type FormDefinition, type HoldReason, type SendState } from '@/lib/mcdo-form/types'
import type { McdoPanelData } from '@/components/reports/McdoSendPanel'

const HELD_PATH = '/dashboard/reports/securityassistant/uir/mcdo/held'
const PROGRESS_PATH = '/dashboard/reports/securityassistant/uir/mcdo'
const ADMIN_PATH = '/dashboard/admin/mcdo-uir-stats'

/** Cap on one `confirmHeldTypes` call. */
const CONFIRM_HELD_CAP = 200

const STALE = 'This report changed while you were deciding. Reload and try again.'
const FAILED = "Couldn't save that. Try again."
const NO_DEFINITION = "McDo's form details are not loaded yet. Ask an admin to check the form on the McDo UIR Stats page."
const BAD_TYPE = "One of the chosen types is not on McDo's form. Reload the list and pick again."
const NOT_FOUND = 'This report is not in the McDo sending list.'
const NEEDS_REASON = 'Say why (a few words is enough).'

type Result<T> = { ok: true; data: T } | { error: string }
type UirResult = Result<{ uirId: string }>

/** The `uir_mcdo_sends` columns the actions read. */
type SendRow = {
  uir_id: string
  state: SendState
  input_rev: number
  hold_reasons: HoldReason[] | null
  chain_group: string | null
  repeat_of_uir_id: string | null
  ai_failures: number | null
}
const SEND_COLUMNS = 'uir_id, state, input_rev, hold_reasons, chain_group, repeat_of_uir_id, ai_failures'

/** Source recorded on the event row. */
type Source = 'sa' | 'admin'

/** One revalidation batch at the end of a write (h21). */
function revalidateMcdoViews(): void {
  for (const section of Object.values(UIR_SECTIONS)) {
    revalidatePath(section.basePath)
    revalidatePath(`${section.basePath}/approved`)
  }
  revalidatePath(HELD_PATH)
  revalidatePath(PROGRESS_PATH)
  revalidatePath(ADMIN_PATH, 'layout')   // every admin tab: Overview lists, Progress, Held
}

const TOO_FAST = 'You are doing that too quickly. Wait a moment and try again.'

/** Role + classification gate shared by every write action, then the rate limit. Throws on a denial; `{ error }` when rate limited. */
async function gateRole(adminOnly: boolean): Promise<SaAccess | { error: string }> {
  const access = await requireSaOrAdmin()
  if (adminOnly && !access.isAdmin) throw new Error('Forbidden: admin role required')
  const edit = await requireSectionEdit('reports-sa')
  if (!edit.ok) throw new Error(`Forbidden: ${edit.error}`)
  const limit = await gate('default_server_action', `user:${access.userId}`, { userId: access.userId, resourceType: 'mcdo_send' })
  if (!limit.allowed) return { error: TOO_FAST }
  return access
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any

/**
 * The UIR must be visible and inside the caller's scope; throws when out of scope. Every action behind it is a service-role write, so
 * the gate is the OWN row scope (a covered-site row filed from an own store is refused: R1-F1); only the read-only panel
 * (`write: false`) keeps assertSaUirAccess.
 */
async function uirInScope(access: SaAccess, uirId: string, withDeleted = false, write = true): Promise<'found' | 'missing' | 'error'> {
  const supabase: Db = await createClient()
  let q = supabase.from('guard_uirs').select('store_id, detachment_id').eq('id', uirId)
  if (!withDeleted) q = q.is('deleted_at', null)
  const { data, error } = await q.maybeSingle()
  if (error) {
    console.error('[mcdo-form] uir scope read failed', { uirId, code: (error as { code?: string }).code })
    return 'error'
  }
  if (!data) return 'missing'
  const inScope = write ? isUirInOwnRowScope(access, data.store_id, data.detachment_id) : assertSaUirAccess(access, data.store_id, data.detachment_id)
  if (!inScope) throw new Error('Forbidden: UIR out of scope')
  return 'found'
}

async function readSend(admin: Db, uirId: string): Promise<{ row: SendRow | null; failed: boolean }> {
  const { data, error } = await admin.from('uir_mcdo_sends').select(SEND_COLUMNS).eq('uir_id', uirId).maybeSingle()
  if (error) {
    console.error('[mcdo-form] send row read failed', { uirId, code: (error as { code?: string }).code })
    return { row: null, failed: true }
  }
  return { row: (data as SendRow | null) ?? null, failed: false }
}

async function transition(
  admin: Db, row: Pick<SendRow, 'uir_id' | 'state' | 'input_rev'>, to: SendState, patch: Record<string, unknown>,
  actorId: string, source: Source, reason: string,
): Promise<'ok' | 'stale' | 'error'> {
  const { data, error } = await admin.rpc('mcdo_transition', {
    p_uir: row.uir_id,
    p_expected_state: [row.state],
    p_expected_input_rev: row.input_rev,
    p_to: to,
    p_patch: patch,
    p_actor: actorId,
    p_source: source,
    p_reason: reason,
  })
  if (error) {
    console.error('[mcdo-form] transition failed', { uirId: row.uir_id, code: (error as { code?: string }).code })
    return 'error'
  }
  return data === true ? 'ok' : 'stale'
}

/** Calls an RPC that answers with a result code ('ok', 'stale' or a named refusal); an RPC error is 'error'. */
async function rpcResult(admin: Db, fn: string, args: Record<string, unknown>): Promise<string> {
  const { data, error } = await admin.rpc(fn, args)
  if (error) {
    console.error('[mcdo-form] rpc failed', { fn, uirId: args.p_uir, code: (error as { code?: string }).code })
    return 'error'
  }
  return typeof data === 'string' ? data : 'error'
}

type Ctx = { access: SaAccess; admin: Db; row: SendRow; source: Source }
type Loaded = Ctx | { error: string }

/** Scope + send row for one UIR, for a caller that is already authorized (the bulk entry gates once, then calls this per row). */
async function loadRow(access: SaAccess, uirId: string): Promise<Loaded> {
  const scope = await uirInScope(access, uirId)
  if (scope === 'error') return { error: FAILED }
  if (scope === 'missing') return { error: 'UIR not found.' }
  const admin: Db = createAdminClient()
  const { row, failed } = await readSend(admin, uirId)
  if (failed) return { error: FAILED }
  if (!row) return { error: NOT_FOUND }
  return { access, admin, row, source: access.isAdmin ? 'admin' : 'sa' }
}

/** Gate + scope + send row for one UIR. Denials throw; the rest come back as `{ error }`. */
async function load(uirId: string, adminOnly: boolean): Promise<Loaded> {
  const access = await gateRole(adminOnly)
  if ('error' in access) return access
  return loadRow(access, uirId)
}

/** The single-row exports revalidate once after a success; the bulk entry calls the workers and revalidates once itself. */
function finish(res: UirResult): UirResult {
  if ('ok' in res) revalidateMcdoViews()
  return res
}

const cleanReason = (reason: unknown): string => (typeof reason === 'string' ? reason.trim().slice(0, 300) : '')

function done(uirId: string): UirResult {
  return { ok: true, data: { uirId } }
}

function outcomeError(o: string): { error: string } {
  return { error: o === 'stale' ? STALE : FAILED }
}

/** `skipped_repeat` -> `received` with `force_send`; the chain group is dirtied so its decisions are recomputed. */
export async function sendAnyway(uirId: string): Promise<UirResult> {
  const l = await load(uirId, false)
  if ('error' in l) return l
  const { access, admin, row, source } = l
  if (row.state !== 'skipped_repeat' || !row.repeat_of_uir_id) return { error: STALE }
  const t = await transition(admin, row, 'received', { force_send: true }, access.userId, source, 'send_anyway')
  if (t !== 'ok') return outcomeError(t)
  if (row.chain_group) {
    const { error } = await admin.rpc('mcdo_bump_chain_dirty', { p_group: row.chain_group })
    if (error) console.error('[mcdo-form] chain dirty failed', { uirId, code: (error as { code?: string }).code })
  }
  await logAuditEvent({
    action: AUDIT_ACTIONS.mcdo_send.send_anyway, actor: { id: access.userId },
    resourceType: 'guard_uir', resourceId: uirId, metadata: {},
  })
  revalidateMcdoViews()
  return done(uirId)
}

/** Admin: `failed` -> `received` with the failure and AI flags cleared (the AI step runs again). */
export async function retrySend(uirId: string): Promise<UirResult> {
  const l = await load(uirId, true)
  if ('error' in l) return l
  return finish(await retryWorker(l))
}

async function retryWorker({ access, admin, row, source }: Ctx): Promise<UirResult> {
  const uirId = row.uir_id
  if (row.state !== 'failed') return { error: STALE }
  const patch = {
    last_error_code: null, next_attempt_at: null, claim_id: null, claimed_at: null,
    ai_tidy: null, ai_op_id: null, ai_failures: 0, prepared_input_rev: null, hold_reasons: [],
  }
  const t = await transition(admin, row, 'received', patch, access.userId, source, 'retry_send')
  if (t !== 'ok') return outcomeError(t)
  await logAuditEvent({
    action: AUDIT_ACTIONS.mcdo_send.retry, actor: { id: access.userId },
    resourceType: 'guard_uir', resourceId: uirId, metadata: {},
  })
  return done(uirId)
}

export type ConfirmHeldItem = { uirId: string; mcdoType: string }

/**
 * Held for a type McDo's form cannot take from us: the reviewer picks a LIVE choice (byte-exact text of the form's current
 * definition is stored) and the row goes back to `received`. At most 200 per call.
 */
export async function confirmHeldTypes(items: ConfirmHeldItem[]): Promise<Result<{ confirmed: number; stale: number }>> {
  const access = await gateRole(false)
  if ('error' in access) return access
  if (!Array.isArray(items) || items.length === 0) return { error: 'Pick at least one report.' }
  if (items.length > CONFIRM_HELD_CAP) return { error: `Confirm at most ${CONFIRM_HELD_CAP} reports at a time.` }

  const wanted = new Map<string, string>()
  for (const it of items) {
    if (typeof it?.uirId !== 'string' || !it.uirId || typeof it.mcdoType !== 'string' || !it.mcdoType.trim()) return { error: BAD_TYPE }
    if (!wanted.has(it.uirId)) wanted.set(it.uirId, it.mcdoType)
  }
  const ids = [...wanted.keys()]

  // Scope first: any visible UIR outside the caller's scope is a denial for the whole call.
  const supabase: Db = await createClient()
  let visible: Array<{ id: string; store_id: string | null; detachment_id: string | null }>
  try {
    visible = await selectAllInChunks(ids, (chunk) =>
      supabase.from('guard_uirs').select('id, store_id, detachment_id').in('id', chunk).is('deleted_at', null))
  } catch (e) {
    console.error('[mcdo-form] confirm scope read failed', { error: e })
    return { error: FAILED }
  }
  for (const u of visible) {
    if (!isUirInOwnRowScope(access, u.store_id, u.detachment_id)) throw new Error('Forbidden: UIR out of scope')
  }
  const inScope = new Set(visible.map((u) => u.id))

  // Live choices from the stored definition of the real form (never from a client-supplied list).
  const admin: Db = createAdminClient()
  const { data: target, error: targetErr } = await admin.from('mcdo_form_targets').select('definition').eq('target', 'mcdo').maybeSingle()
  if (targetErr) {
    console.error('[mcdo-form] definition read failed', { code: (targetErr as { code?: string }).code })
    return { error: FAILED }
  }
  const resolved = target?.definition ? resolveQuestions(target.definition as FormDefinition) : null
  if (!resolved || !resolved.ok) return { error: NO_DEFINITION }
  const live = new Map<string, string>()
  for (const [uirId, typed] of wanted) {
    let hit: string | null = null
    for (const colour of MCDO_COLOURS) {
      hit = findLiveChoice(typeQuestion(resolved.q, colour), typed)
      if (hit) break
    }
    if (!hit) return { error: BAD_TYPE }
    live.set(uirId, hit)
  }

  let sends: SendRow[]
  try {
    sends = await selectAllInChunks<SendRow>(ids, (chunk) =>
      admin.from('uir_mcdo_sends').select(SEND_COLUMNS).in('uir_id', chunk), { tiebreak: 'uir_id' })
  } catch (e) {
    console.error('[mcdo-form] confirm send read failed', { error: e })
    return { error: FAILED }
  }
  const byId = new Map(sends.map((s) => [s.uir_id, s]))
  const source: Source = access.isAdmin ? 'admin' : 'sa'

  let confirmed = 0
  let stale = 0
  let failed = 0
  const dirtied = new Set<string>()
  for (const uirId of ids) {
    const row = byId.get(uirId)
    if (!inScope.has(uirId) || !row || row.state !== 'held' || !(row.hold_reasons ?? []).includes('held_type')) { stale += 1; continue }
    const t = await transition(admin, row, 'received',
      { override_mcdo_type: live.get(uirId), override_by: access.userId, hold_reasons: [] }, access.userId, source, 'confirm_held_type')
    if (t === 'ok') {
      confirmed += 1
      if (row.chain_group) dirtied.add(row.chain_group)
    } else if (t === 'stale') stale += 1
    else failed += 1
  }
  // A held row's chain decisions were stored while it was held (no repeat reference); releasing it makes them stale, so the
  // classifier must decide the group again before the sender trusts them.
  for (const group of dirtied) {
    const { error } = await admin.rpc('mcdo_bump_chain_dirty', { p_group: group })
    if (error) console.error('[mcdo-form] chain dirty failed', { code: (error as { code?: string }).code })
  }
  if (confirmed > 0) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.mcdo_send.confirm_types, actor: { id: access.userId },
      resourceType: 'guard_uir', resourceId: ids.length === 1 ? ids[0] : undefined, metadata: { count: confirmed, stale },
    })
    revalidateMcdoViews()
  }
  if (confirmed === 0) return { error: failed > 0 ? FAILED : STALE }
  return { ok: true, data: { confirmed, stale: stale + failed } }
}

export type HeldPickItem = { uirId: string; expected: string | null; storeId: string }

const BAD_PICK = 'One of the chosen stores or reports is not valid. Reload the list and pick again.'
const PICK_NOT_ON_LIST = 'That store is not on this post’s list.'
const PICK_LOCKED = 'Already sent to McDo: the store can’t be changed here.'
const PICK_REFUSED = 'Those reports could not be changed: already sent to McDo, or the store is not on the post’s list.'

/**
 * Held tab, roving posts: sets the McDo store of several reports at once. Scope first, exactly as `confirmHeldTypes` (any visible UIR outside
 * the caller's own row scope denies the whole call; an id the session read does not return is skipped as stale, never written), then one
 * compare-and-set RPC per item (`mcdo_set_uir_store`): a report that changed since the list loaded (`stale`) or is no longer pickable
 * (`refused`: already sent, store off the list) is counted and skipped, the rest are saved. `savedIds` / `staleIds` let the list drop exactly
 * the rows that moved; a refused or `failed` (RPC error) row stays for a retry. At most 200 per call.
 */
export async function saveHeldStores(items: HeldPickItem[]): Promise<Result<{ saved: number; stale: number; failed: number; refused: number; savedIds: string[]; staleIds: string[] }>> {
  const access = await gateRole(false)
  if ('error' in access) return access
  if (!Array.isArray(items) || items.length === 0) return { error: 'Pick at least one report.' }
  if (items.length > CONFIRM_HELD_CAP) return { error: `Save at most ${CONFIRM_HELD_CAP} reports at a time.` }

  const wanted = new Map<string, HeldPickItem>()
  for (const it of items) {
    if (!isUuid(it?.uirId) || !isUuid(it?.storeId) || !(it.expected === null || isUuid(it.expected))) return { error: BAD_PICK }
    if (!wanted.has(it.uirId)) wanted.set(it.uirId, it)
  }
  const ids = [...wanted.keys()]

  // Scope first: any visible UIR outside the caller's scope is a denial for the whole call.
  const supabase: Db = await createClient()
  let visible: Array<{ id: string; store_id: string | null; detachment_id: string | null }>
  try {
    visible = await selectAllInChunks(ids, (chunk) =>
      supabase.from('guard_uirs').select('id, store_id, detachment_id').in('id', chunk).is('deleted_at', null))
  } catch (e) {
    console.error('[mcdo-form] pick scope read failed', { error: e })
    return { error: FAILED }
  }
  for (const u of visible) {
    if (!isUirInOwnRowScope(access, u.store_id, u.detachment_id)) throw new Error('Forbidden: UIR out of scope')
  }

  const inScope = new Set(visible.map((u) => u.id))
  const skipped = ids.filter((id) => !inScope.has(id))
  const res = await savePicksCore(createAdminClient(), access.userId,
    ids.filter((id) => inScope.has(id)).map((id) => ({ uirId: id, expected: wanted.get(id)!.expected, storeId: wanted.get(id)!.storeId })))
  if (res.saved > 0) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.mcdo_send.pick_store, actor: { id: access.userId },
      resourceType: 'guard_uir', resourceId: ids.length === 1 ? ids[0] : undefined, metadata: { count: res.saved, stale: res.stale },
    })
    revalidateMcdoViews()
  }
  if (res.saved === 0) return { error: res.failed > 0 ? FAILED : res.refused > 0 ? PICK_REFUSED : STALE }
  const idsOf = (o: string) => res.outcomes.filter((x) => x.outcome === o).map((x) => x.uirId)
  return { ok: true, data: { saved: res.saved, stale: res.stale + skipped.length, failed: res.failed, refused: res.refused, savedIds: idsOf('saved'), staleIds: [...idsOf('stale'), ...skipped] } }
}

/**
 * UIR page, roving posts: sets (or, with `storeId: null`, clears) one report's McDo store. `expected` is the stored value the page showed (the RPC
 * compares it). The OWN row scope applies, as for every write here (a covering SA reads the report but never changes where it goes).
 */
export async function setUirMcdoStore(uirId: string, expected: string | null, storeId: string | null): Promise<UirResult> {
  const access = await gateRole(false)
  if ('error' in access) return access
  if (!isUuid(uirId) || !(expected === null || isUuid(expected)) || !(storeId === null || isUuid(storeId))) return { error: BAD_PICK }
  const found = await uirInScope(access, uirId)
  if (found === 'error') return { error: FAILED }
  if (found === 'missing') return { error: NOT_FOUND }

  const res = await savePicksCore(createAdminClient(), access.userId, [{ uirId, expected, storeId }])
  const o = res.outcomes[0]
  if (o.outcome === 'failed') return { error: FAILED }
  if (o.outcome === 'stale') return { error: STALE }
  if (o.outcome === 'refused') return { error: o.answer === 'locked' ? PICK_LOCKED : o.answer === 'not_on_list' ? PICK_NOT_ON_LIST : STALE }
  await logAuditEvent({
    action: AUDIT_ACTIONS.mcdo_send.pick_store, actor: { id: access.userId },
    resourceType: 'guard_uir', resourceId: uirId, metadata: { count: 1, stale: 0 },
  })
  revalidateMcdoViews()
  for (const section of Object.values(UIR_SECTIONS)) revalidatePath(`${section.basePath}/${uirId}`)
  return done(uirId)
}

/**
 * `uncertain` -> `received` ("not in McDo's form, send it again"). `expectedAttemptId` (REQUIRED: the bulk call, the Uncertain list's row button and the detail sheet always send it): the latest real
 * attempt the admin was looking at, or null when they saw none; when it is no longer the latest (null included: an attempt landed since) the answer they checked
 * is not about it, so the row counts as stale.
 */
async function notSentWorker({ access, admin, row, source }: Ctx, expectedAttemptId: string | null): Promise<UirResult> {
  const uirId = row.uir_id
  if (row.state !== 'uncertain') return { error: STALE }
  // One RPC: the attempt compare and the requeue run under the same row locks (a newer attempt cannot slip in between them)
  const t = await rpcResult(admin, 'mcdo_resolve_uncertain_not_sent', {
    p_uir: uirId, p_expected_input_rev: row.input_rev, p_check_attempt: true, p_expected_attempt: expectedAttemptId, p_actor: access.userId, p_source: source,
  })
  if (t !== 'ok') return outcomeError(t)
  await logAuditEvent({
    action: AUDIT_ACTIONS.mcdo_send.resolve_uncertain, actor: { id: access.userId },
    resourceType: 'guard_uir', resourceId: uirId, metadata: { outcome: 'not_sent' },
  })
  return done(uirId)
}

/** Admin: `uncertain` -> `sent` (with a manual receipt) or back to `received` when McDo's form does not hold it. */
export async function resolveUncertain(
  uirId: string,
  outcome: { kind: 'sent'; responseId: string } | { kind: 'not_sent'; attemptId: string | null },
): Promise<UirResult> {
  const l = await load(uirId, true)
  if ('error' in l) return l
  const { access, admin, row, source } = l
  if (row.state !== 'uncertain') return { error: STALE }

  if (outcome.kind === 'not_sent') {
    // required, never skipped: a call that does not say which attempt the admin saw would requeue past a newer attempt nobody checked
    const attemptId: unknown = outcome.attemptId
    if (attemptId !== null && typeof attemptId !== 'string') return { error: FAILED }
    return finish(await notSentWorker(l, attemptId))
  }

  const responseId = typeof outcome.responseId === 'string' ? outcome.responseId.trim() : ''
  if (!/^\d{1,12}$/.test(responseId)) return { error: "Enter the response number from McDo's form results (digits only)." }
  // One RPC: the state, the manual receipt and the event land together or not at all.
  const res = await rpcResult(admin, 'mcdo_resolve_uncertain_sent', {
    p_uir: uirId, p_expected_input_rev: row.input_rev, p_response_id: responseId, p_actor: access.userId, p_source: source,
  })
  if (res === 'response_in_use' || res === 'receipt_exists') {
    return { error: res === 'response_in_use' ? 'That response number is already recorded for another report.' : 'This report already has a receipt on file. Reload and check it.' }
  }
  if (res === 'invalid_response_id') return { error: "Enter the response number from McDo's form results (digits only)." }
  if (res !== 'ok') return outcomeError(res)
  await logAuditEvent({
    action: AUDIT_ACTIONS.mcdo_send.resolve_uncertain, actor: { id: access.userId },
    resourceType: 'guard_uir', resourceId: uirId, metadata: { outcome: 'sent', responseId },
  })
  revalidateMcdoViews()
  return done(uirId)
}

/** Admin: `skipped_duplicate` -> `received`; who and why are audited, and a receipt that only recorded the duplicate is removed (all in one RPC). */
export async function clearDuplicate(uirId: string, reason: string): Promise<UirResult> {
  const l = await load(uirId, true)
  if ('error' in l) return l
  return finish(await clearDuplicateWorker(l, reason))
}

async function clearDuplicateWorker({ access, admin, row, source }: Ctx, reason: string): Promise<UirResult> {
  const uirId = row.uir_id
  const why = cleanReason(reason)
  if (!why) return { error: NEEDS_REASON }
  if (row.state !== 'skipped_duplicate') return { error: STALE }

  // One RPC: it removes the receipt only when its source is 'duplicate' (any other source refuses and nothing changes).
  const res = await rpcResult(admin, 'mcdo_clear_duplicate', {
    p_uir: uirId, p_expected_input_rev: row.input_rev, p_actor: access.userId, p_reason: why, p_source: source,
  })
  if (res === 'receipt_not_duplicate') return { error: 'This report has a receipt that is not a duplicate marker, so it cannot be cleared here.' }
  if (res !== 'ok') return outcomeError(res)
  await logAuditEvent({
    action: AUDIT_ACTIONS.mcdo_send.clear_duplicate, actor: { id: access.userId },
    resourceType: 'guard_uir', resourceId: uirId, metadata: { reason: why },
  })
  return done(uirId)
}

/** Admin: a row held ONLY because the AI could not tidy it goes to the queue as written (`ai_tidy = 'no_fixes'`). */
export async function sendWithoutTidy(uirId: string, reason: string): Promise<UirResult> {
  const l = await load(uirId, true)
  if ('error' in l) return l
  return finish(await sendWithoutTidyWorker(l, reason))
}

async function sendWithoutTidyWorker({ access, admin, row, source }: Ctx, reason: string): Promise<UirResult> {
  const uirId = row.uir_id
  const why = cleanReason(reason)
  if (!why) return { error: NEEDS_REASON }
  const reasons = row.hold_reasons ?? []
  if (row.state !== 'held' || reasons.length !== 1 || reasons[0] !== 'ai_failed') return { error: STALE }
  const t = await transition(admin, row, 'queued',
    { ai_tidy: 'no_fixes', hold_reasons: [], prepared_input_rev: row.input_rev }, access.userId, source, `send_without_tidy: ${why}`)
  if (t !== 'ok') return outcomeError(t)
  await logAuditEvent({
    action: AUDIT_ACTIONS.mcdo_send.send_without_tidy, actor: { id: access.userId },
    resourceType: 'guard_uir', resourceId: uirId, metadata: { reason: why },
  })
  return done(uirId)
}

/** The attention lists that have a bulk action (the Repeats list is read-only). */
export type BulkAttentionKind = 'failed' | 'uncertain' | 'duplicates' | 'ai-failed'

/** Cap on one bulk call: the largest page the attention table can show. */
const BULK_CAP = 100

/**
 * Admin: the same action as the row button, for every ticked row of one attention list. Authorized ONCE here (admin role plus BOTH edit gates: the
 * row actions' `reports-sa` and the McDo UIR Stats page's own `reports-admin`, the one that enables the bulk bar) with ONE rate-limit hit; each id then runs
 * through the same internal worker as its row button, so its scope check, state check, transition and audit event are the row's own.
 * The views are revalidated once after the loop, even when every row was stale (the list must repaint). 'uncertain' only does "not in
 * McDo's form - send again" (the other answer needs a response number per report) and carries, per report, the latest real attempt the
 * admin was looking at: a newer attempt makes that row stale. A row that already moved on is counted as `stale`, any other refusal as
 * `failed`; nothing done at all is an `{ error }`. Authorization denials throw (h13).
 */
export async function bulkAttentionAction(
  input: { kind: BulkAttentionKind; uirIds: string[]; reason?: string; attemptIds?: Record<string, string | null> },
): Promise<Result<{ done: number; stale: number; failed: number }>> {
  const access = await requireSaOrAdmin()
  if (!access.isAdmin) throw new Error('Forbidden: admin role required')
  // BOTH gates: the row actions need reports-sa edit, the page that shows the bulk bar needs reports-admin edit
  const editSa = await requireSectionEdit('reports-sa')
  if (!editSa.ok) throw new Error(`Forbidden: ${editSa.error}`)
  const editAdmin = await requireSectionEdit('reports-admin')
  if (!editAdmin.ok) throw new Error(`Forbidden: ${editAdmin.error}`)
  const limit = await gate('default_server_action', `user:${access.userId}`, { userId: access.userId, resourceType: 'mcdo_send' })
  if (!limit.allowed) return { error: TOO_FAST }
  const kind = input?.kind
  if (kind !== 'failed' && kind !== 'uncertain' && kind !== 'duplicates' && kind !== 'ai-failed') return { error: FAILED }
  const raw = input.uirIds
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((id) => !isUuid(id))) return { error: 'Pick at least one report.' }
  const ids = [...new Set(raw.map((id) => id.toLowerCase()))]
  if (ids.length > BULK_CAP) return { error: `Pick at most ${BULK_CAP} reports at a time.` }
  const why = cleanReason(input.reason)
  if ((kind === 'duplicates' || kind === 'ai-failed') && !why) return { error: NEEDS_REASON }
  const attempts = new Map<string, string | null>()
  if (kind === 'uncertain') {
    for (const [k, v] of Object.entries(input.attemptIds ?? {})) {
      if (v !== null && typeof v !== 'string') return { error: FAILED }
      attempts.set(k.toLowerCase(), v)
    }
    if (ids.some((id) => !attempts.has(id))) return { error: FAILED }
  }

  const runOne = (c: Ctx): Promise<UirResult> => {
    switch (kind) {
      case 'failed': return retryWorker(c)
      case 'uncertain': return notSentWorker(c, attempts.get(c.row.uir_id.toLowerCase()) as string | null)
      case 'duplicates': return clearDuplicateWorker(c, why)
      default: return sendWithoutTidyWorker(c, why)
    }
  }
  let doneCount = 0
  let stale = 0
  let failed = 0
  try {
    for (const id of ids) {
      let res: UirResult
      try {
        const l = await loadRow(access, id)
        res = 'error' in l ? l : await runOne(l)
      } catch (e) {
        // a redirect or a denial stops the whole call; anything else is that one row's failure
        unstable_rethrow(e)
        if (e instanceof Error && e.message.startsWith('Forbidden')) throw e
        console.error('[mcdo-form] bulk row threw', { uirId: id, kind })
        failed += 1
        continue
      }
      if ('ok' in res) doneCount += 1
      else if (res.error === STALE || res.error === NOT_FOUND || res.error === 'UIR not found.') stale += 1
      else failed += 1
    }
  } finally {
    revalidateMcdoViews()
  }
  if (doneCount === 0) return { error: failed > 0 ? FAILED : STALE }
  return { ok: true, data: { done: doneCount, stale, failed } }
}

/** Detail-sheet data: state, receipt, the sent attempt's exact answers, attempts (test sends included) and events. */
export async function loadMcdoPanel(uirId: string): Promise<Result<McdoPanelData | null>> {
  const access = await requireSaOrAdmin()
  const view = await requireSectionView('reports-sa')
  if (!view.ok) throw new Error(`Forbidden: ${view.error}`)
  const scope = await uirInScope(access, uirId, true, false)
  if (scope === 'error') return { error: FAILED }
  if (scope === 'missing') return { error: 'UIR not found.' }

  const admin: Db = createAdminClient()
  const { data: send, error: sendErr } = await admin.from('uir_mcdo_sends').select('*').eq('uir_id', uirId).maybeSingle()
  if (sendErr) {
    console.error('[mcdo-form] panel send read failed', { uirId, code: (sendErr as { code?: string }).code })
    return { error: FAILED }
  }
  if (!send) return { ok: true, data: null }

  const [receiptRes, attemptsRes, eventsRes] = await Promise.all([
    admin.from('mcdo_receipts').select('response_id, source, created_at').eq('uir_id', uirId).maybeSingle(),
    admin.from('uir_mcdo_attempts')
      .select('id, target, phase, outcome, http_status, started_at, response_id, payload')
      .eq('uir_id', uirId).order('started_at', { ascending: false }).order('id', { ascending: false }).limit(50),
    admin.from('uir_mcdo_send_events')
      .select('id, from_state, to_state, source, created_at').eq('uir_id', uirId).order('id', { ascending: false }).limit(50),
  ])
  for (const r of [receiptRes, attemptsRes, eventsRes]) {
    if (r.error) {
      console.error('[mcdo-form] panel read failed', { uirId, code: (r.error as { code?: string }).code })
      return { error: FAILED }
    }
  }
  type AttemptDb = {
    id: string; target: 'test' | 'mcdo'; phase: 'dispatching' | 'replied' | 'abandoned'; outcome: 'sent' | 'rejected' | 'throttled' | 'uncertain' | null
    http_status: number | null; started_at: string; response_id: string | null; payload: Record<string, string> | null
  }
  const attempts = (attemptsRes.data ?? []) as AttemptDb[]

  const sentAttempt =
    attempts.find((a) => a.id === send.sent_attempt_id) ??
    attempts.find((a) => a.target === 'mcdo' && a.outcome === 'sent')
  // the stored payload is the snapshot buildAnswers keeps: question TITLE -> answer
  const sentPayload = sentAttempt?.payload
    ? Object.entries(sentAttempt.payload).map(([title, answer]) => ({ question: title, answer: String(answer) }))
    : null

  return {
    ok: true,
    data: {
      state: send.state,
      holdReasons: send.hold_reasons ?? [],
      editedAfterSend: !!send.edited_after_send,
      ineligibleAfterSend: !!send.ineligible_after_send,
      lane: send.lane,
      mappingVersion: send.mapping_version ?? null,
      sentAt: send.sent_at ?? null,
      responseId: send.response_id ?? null,
      isRepeat: !!send.repeat_of_uir_id,
      receipt: receiptRes.data
        ? { responseId: receiptRes.data.response_id, source: receiptRes.data.source, createdAt: receiptRes.data.created_at }
        : null,
      sentPayload,
      attempts: attempts.map((a) => ({
        id: a.id, target: a.target, phase: a.phase, outcome: a.outcome, httpStatus: a.http_status, startedAt: a.started_at, responseId: a.response_id,
      })),
      events: ((eventsRes.data ?? []) as Array<{ id: number; from_state: SendState | null; to_state: SendState; source: McdoPanelData['events'][number]['source']; created_at: string }>)
        .map((e) => ({ id: e.id, fromState: e.from_state, toState: e.to_state, source: e.source, createdAt: e.created_at })),
    },
  }
}
