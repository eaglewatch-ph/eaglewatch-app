// lib/ai-grammar/key-pool.ts
// Two Anthropic API keys ("Account 1" / "Account 2"), a monthly cap per key and an automatic switch (plan Task 17, spec D18).
// Server-only. Keys come ONLY from the env (ANTHROPIC_API_KEY, ANTHROPIC_API_KEY_2) and never leave lib/ai-grammar/keys.ts;
// this module only ever handles slot numbers, labels and money.
//
// Which account is tried first is an admin setting (Settings > AI Grammar > API accounts, stored as ai_grammar_key_slots.priority):
// `loadSlotOrder` is its single reader. Account 1 first is the default and the fallback when the order cannot be read.
//
// The pool is ON only when ANTHROPIC_API_KEY_2 is set (poolEnabled in keys.ts). Off, everything here is inert and the
// grammar check behaves exactly as it did with one key (or with the per-kind UIR key).
//
// Where the decisions are made
//   - Admission: ai_grammar_reserve_slotted / ai_grammar_reserve_review_slotted (SQL) choose the slot INSIDE the budget-row
//     lock, so two concurrent calls cannot jointly overshoot one key's cap. `pickKeySlot` below is the same rule in TS for
//     reads that must not reserve anything (the Settings tab, the McDo sender's "is AI available" check); keep them in step.
//   - Failover: a credit / billing / auth error from the provider marks the slot exhausted until the 1st of next month
//     (PHT), notifies admins once, and the call is retried once on the other slot.
import 'server-only'
import type Anthropic from '@anthropic-ai/sdk'
import { createAdminClient } from '@/lib/supabase/admin'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { phtMonthUtcBounds } from './modes'
import { apiKeyIdForSlot, clientForSlot, poolEnabled, type ApiKeyId } from './keys'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = () => createAdminClient() as any

export type KeySlotId = 1 | 2
export const KEY_SLOT_IDS: readonly KeySlotId[] = [1, 2]
export const isKeySlotId = (v: unknown): v is KeySlotId => v === 1 || v === 2
export const otherSlot = (s: KeySlotId): KeySlotId => (s === 1 ? 2 : 1)
/** The order used when no admin choice can be read (and before the order column exists): Account 1, then Account 2. */
export const DEFAULT_SLOT_ORDER: readonly KeySlotId[] = [1, 2]

/** Why a slot was taken out of rotation. Constant codes only, never provider text. */
export type ExhaustReason = 'credit_exhausted' | 'auth' | 'billing_denied' | 'manual'

/** One row of ai_grammar_key_slots plus whether its key is present in the env. */
export type KeySlot = {
  slot: KeySlotId
  label: string
  capUsd: number
  enabled: boolean
  /** The slot's env key is set (and, for slot 2, differs from slot 1's). */
  configured: boolean
  exhaustedAt: string | null
  exhaustedReason: ExhaustReason | null
  /** First day (YYYY-MM-DD, PHT) of the month the exhaustion lapses. */
  monthResetsOn: string | null
}

export type PickResult =
  | { slot: KeySlotId }
  | { slot: null; reason: 'all_capped' | 'all_exhausted' | 'none_configured' }

/** Exhausted for `monthPht` (YYYY-MM): marked, and its reset month is still ahead. Unknown reset month = still exhausted. */
export function isSlotExhausted(s: Pick<KeySlot, 'exhaustedAt' | 'monthResetsOn'>, monthPht: string): boolean {
  if (!s.exhaustedAt) return false
  if (!s.monthResetsOn) return true
  return s.monthResetsOn.slice(0, 7) > monthPht
}

/** The first slot, in `prefer` order (default 1 then 2; the app passes the admin's "use first" order), that is configured, enabled,
 *  not exhausted this month and whose month spend plus `estimateUsd` stays within its cap. When none qualifies the reason says why, in this order:
 *  nothing configured/enabled -> `none_configured`; every candidate exhausted -> `all_exhausted`; otherwise `all_capped`. */
export function pickKeySlot(input: {
  spendBySlot: Record<KeySlotId, number>
  slots: KeySlot[]
  monthPht: string
  /** The run's reserved estimate; 0 when only asking "is any slot available". */
  estimateUsd?: number
  prefer?: readonly KeySlotId[]
}): PickResult {
  const { spendBySlot, slots, monthPht, estimateUsd = 0, prefer = KEY_SLOT_IDS } = input
  const ordered = prefer.map((id) => slots.find((s) => s.slot === id)).filter((s): s is KeySlot => !!s && s.configured && s.enabled)
  if (ordered.length === 0) return { slot: null, reason: 'none_configured' }
  const live = ordered.filter((s) => !isSlotExhausted(s, monthPht))
  if (live.length === 0) return { slot: null, reason: 'all_exhausted' }
  for (const s of live) {
    if ((spendBySlot[s.slot] ?? 0) + estimateUsd <= s.capUsd) return { slot: s.slot }
  }
  return { slot: null, reason: 'all_capped' }
}

export type SlotStatus = 'active' | 'capped' | 'exhausted' | 'disabled' | 'not_configured'

/** What the Settings tab shows per slot. `capped` = this month's spend has reached the cap. */
export function slotStatus(s: KeySlot, spendUsd: number, monthPht: string): SlotStatus {
  if (!s.configured) return 'not_configured'
  if (!s.enabled) return 'disabled'
  if (isSlotExhausted(s, monthPht)) return 'exhausted'
  if (spendUsd >= s.capUsd) return 'capped'
  return 'active'
}

// ---------------------------------------------------------------------------------------------------------------------
// Env
// ---------------------------------------------------------------------------------------------------------------------

/** The slots to offer the reservation RPCs, in preference order. An explicit `prefer` (a failover retry staying on its own
 *  account) goes first; otherwise the admin's "use first" order from the Settings tab (loadSlotOrder). Empty when the pool is
 *  off (the caller then uses the original, unslotted reservation, and nothing is read). */
export async function slotCandidates(prefer?: KeySlotId | null): Promise<KeySlotId[]> {
  if (!poolEnabled()) return []
  if (prefer && isKeySlotId(prefer)) return [prefer, otherSlot(prefer)]
  return loadSlotOrder()
}

export { poolEnabled, apiKeyIdForSlot }

// ---------------------------------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------------------------------

/** The slot order from `priority` rows (1 = first): both slots exactly once, else null (a row missing, a duplicate or a bad value). */
export function slotOrderFromRows(rows: unknown): KeySlotId[] | null {
  if (!Array.isArray(rows) || rows.length !== KEY_SLOT_IDS.length) return null
  const ranked = (rows as { slot?: unknown; priority?: unknown }[]).map((r) => ({ slot: Number(r?.slot), priority: Number(r?.priority) }))
  if (ranked.some((r) => !isKeySlotId(r.slot) || (r.priority !== 1 && r.priority !== 2))) return null
  if (new Set(ranked.map((r) => r.slot)).size !== 2 || new Set(ranked.map((r) => r.priority)).size !== 2) return null
  return ranked.sort((a, b) => a.priority - b.priority).map((r) => r.slot as KeySlotId)
}

/** THE source of truth for which account is used first: the stored order, or Account 1 then Account 2 when it cannot be read
 *  (a failed read, or the column not yet on the database). Never throws. Every place that picks or offers a slot goes through it. */
export async function loadSlotOrder(): Promise<KeySlotId[]> {
  try {
    const { data, error } = await db().from('ai_grammar_key_slots').select('slot, priority')
    if (error) console.error('[ai-grammar] could not read the API key order', { error })
    return (!error && slotOrderFromRows(data)) || [...DEFAULT_SLOT_ORDER]
  } catch (e) {
    console.error('[ai-grammar] reading the API key order threw', { error: e })
    return [...DEFAULT_SLOT_ORDER]
  }
}

type SlotRow = {
  slot: number; label: string; cap_usd: string | number; enabled: boolean
  exhausted_at: string | null; exhausted_reason: string | null; month_resets_on: string | null
}

function envConfigured(slot: KeySlotId): boolean {
  if (slot === 1) return !!process.env.ANTHROPIC_API_KEY?.trim()
  return poolEnabled()
}

/** Both slot rows with the env check applied; null when the read fails (callers then show "unavailable" / fail closed). */
export async function loadKeySlots(): Promise<KeySlot[] | null> {
  const { data, error } = await db().from('ai_grammar_key_slots').select('slot, label, cap_usd, enabled, exhausted_at, exhausted_reason, month_resets_on').order('slot')
  if (error || !Array.isArray(data)) {
    if (error) console.error('[ai-grammar] could not read the API key slots', { error })
    return null
  }
  return (data as SlotRow[]).filter((r) => isKeySlotId(Number(r.slot))).map((r) => ({
    slot: Number(r.slot) as KeySlotId,
    label: r.label,
    capUsd: Number(r.cap_usd),
    enabled: !!r.enabled,
    configured: envConfigured(Number(r.slot) as KeySlotId),
    exhaustedAt: r.exhausted_at,
    exhaustedReason: (r.exhausted_reason as ExhaustReason | null) ?? null,
    monthResetsOn: r.month_resets_on,
  }))
}

/** This PHT month's spend per slot (reserved estimates + final costs); null when the read fails. */
export async function loadSlotSpend(today: string = getRequestTodayPHT()): Promise<Record<KeySlotId, number> | null> {
  const { fromUtc, toUtc } = phtMonthUtcBounds(today)
  const { data, error } = await db().rpc('ai_grammar_slot_spend', { p_from: fromUtc, p_to: toUtc })
  if (error || !Array.isArray(data)) {
    if (error) console.error('[ai-grammar] could not read the per-key spend', { error })
    return null
  }
  const out: Record<KeySlotId, number> = { 1: 0, 2: 0 }
  for (const r of data as { slot: number; spend_usd: string | number }[]) {
    if (isKeySlotId(Number(r.slot))) out[Number(r.slot) as KeySlotId] = Number(r.spend_usd)
  }
  return out
}

/** In pool mode the "By account" and spend tables name the accounts by their stored (renamable) labels: slot 1 bills the main key, slot 2 the UIR key. */
export function labelsWithSlotNames(base: Record<ApiKeyId, string>, view: Pick<KeyPoolView, 'enabled' | 'slots'> | null): Record<ApiKeyId, string> {
  if (!view?.enabled) return base
  return {
    main: view.slots.find((s) => s.slot === 1)?.label || base.main,
    uir: view.slots.find((s) => s.slot === 2)?.label || base.uir,
  }
}

export type KeyPoolView = {
  /** Pool mode (a second key is set). Off = single-key install; the tab then shows the one account only. */
  enabled: boolean
  monthPht: string
  slots: { slot: KeySlotId; label: string; capUsd: number; spendUsd: number; enabled: boolean; configured: boolean; status: SlotStatus; exhaustedReason: ExhaustReason | null; monthResetsOn: string | null }[]
  /** The accounts in "use first" order (the first is tried first, the second is the fallback). */
  order: KeySlotId[]
  /** What a fresh call would get right now. */
  pick: PickResult
}

/** Read-only snapshot for the Settings tab and the McDo progress panel; null when the slot table or spend cannot be read. */
export async function getKeyPoolView(estimateUsd = 0, today: string = getRequestTodayPHT()): Promise<KeyPoolView | null> {
  const [slots, spend, order] = await Promise.all([loadKeySlots(), loadSlotSpend(today), loadSlotOrder()])
  if (!slots || !spend) return null
  const monthPht = today.slice(0, 7)
  return {
    enabled: poolEnabled(),
    monthPht,
    slots: slots.map((s) => ({
      slot: s.slot, label: s.label, capUsd: s.capUsd, spendUsd: spend[s.slot] ?? 0, enabled: s.enabled, configured: s.configured,
      status: slotStatus(s, spend[s.slot] ?? 0, monthPht), exhaustedReason: s.exhaustedReason, monthResetsOn: s.monthResetsOn,
    })),
    order,
    pick: pickKeySlot({ spendBySlot: spend, slots, monthPht, estimateUsd, prefer: order }),
  }
}

/** True when a fresh AI call can get a slot right now. A single-key install (pool off) is always "available" here: its own
 *  pause logic is the app-wide cap, unchanged. A failed read answers false (fail closed, like the budget read). */
export async function aiSlotAvailable(estimateUsd = 0): Promise<boolean> {
  if (!poolEnabled()) return true
  const view = await getKeyPoolView(estimateUsd)
  return !!view && view.pick.slot !== null
}

// ---------------------------------------------------------------------------------------------------------------------
// Failure handling
// ---------------------------------------------------------------------------------------------------------------------

/** The slot-fatal reason for a callModelRaw/callGrammarModel error code, or null (any other failure stays on its slot). */
export function slotFatalReasonOfCode(errorCode: string | null | undefined): ExhaustReason | null {
  if (errorCode === 'credit_exhausted') return 'credit_exhausted'
  if (errorCode === 'auth') return 'auth'
  if (errorCode === 'billing_denied') return 'billing_denied'
  return null
}

/** Same classification for a thrown SDK error (the batch create call): 401, 403 mentioning billing, or a 400 about the credit
 *  balance. Duck-typed on status/message so this module needs no SDK classes; the message is only inspected, never logged. */
export function slotFatalReasonOfError(e: unknown): ExhaustReason | null {
  const status = (e as { status?: unknown } | null)?.status
  const message = String((e as { message?: unknown } | null)?.message ?? '')
  if (status === 401) return 'auth'
  if (status === 403 && /billing|credit/i.test(message)) return 'billing_denied'
  if (status === 400 && /credit balance/i.test(message)) return 'credit_exhausted'
  return null
}

const SLOT_REASON_TEXT: Record<ExhaustReason, string> = {
  credit_exhausted: 'ran out of credit',
  auth: 'was refused (invalid key)',
  billing_denied: 'was refused for a billing reason',
  manual: 'was switched off by an admin',
}

/** Takes a slot out of rotation until the 1st of next month (PHT) and tells admins ONCE (the RPC answers true only for the
 *  call that newly marked it). Never throws: the failing call is already being handled. */
export async function markSlotExhausted(slot: KeySlotId, reason: ExhaustReason): Promise<void> {
  try {
    const { data, error } = await db().rpc('ai_grammar_key_slot_mark_exhausted', { p_slot: slot, p_reason: reason })
    if (error) { console.error('[ai-grammar] could not mark an API key slot exhausted', { status: `slot_${slot}`, code: reason, error }); return }
    if (data !== true) return
    console.error('[ai-grammar] an API key slot was taken out of rotation', { status: `slot_${slot}`, code: reason })
    const { data: row } = await db().from('ai_grammar_key_slots').select('label').eq('slot', slot).maybeSingle()
    const label = typeof row?.label === 'string' ? row.label : `Account ${slot}`
    await notifyAdmins({
      allFailed: 'queue',
      type: 'ai_grammar.key_exhausted',
      priority: 'high',
      resourceType: 'ai_grammar_key_slots',
      title: `AI grammar: ${label} is unavailable`,
      body: `${label} ${SLOT_REASON_TEXT[reason]}, so the AI check moved to the other account. It is tried again on the 1st of next month (PHT), or when an admin resets it in Settings > AI.`,
      payload: { slot, reason },
    }).catch((e: unknown) => console.error('[ai-grammar] key-exhausted notice failed', { status: `slot_${slot}`, error: e }))
  } catch (e) {
    console.error('[ai-grammar] marking an API key slot exhausted threw', { status: `slot_${slot}`, error: e })
  }
}

/** Failover for a still-pending run: moves it to `to` if that slot has room for its reserved cost. */
export async function moveRunToSlot(runId: string, to: KeySlotId): Promise<boolean> {
  const { data, error } = await db().rpc('ai_grammar_move_run_slot', { p_run: runId, p_to: to })
  if (error) { console.error('[ai-grammar] could not move a run to the other API key slot', { id: runId, status: `slot_${to}`, error }); return false }
  return data === true
}

/** Runs `call` on the run's slot; on a credit / billing / auth failure marks that slot exhausted (one admin notice), moves the
 *  run to the other slot (if it has room) and runs `call` once more there. Pool off (`slot` null) = one plain call with no
 *  client override, exactly the pre-pool behaviour. Returns the result and the slot that produced it. */
export async function callWithSlotFailover<R extends { ok: boolean; errorCode?: string }>(opts: {
  runId: string
  slot: KeySlotId | null
  call: (client: Anthropic | undefined) => Promise<R>
}): Promise<{ result: R; slot: KeySlotId | null }> {
  if (opts.slot === null) return { result: await opts.call(undefined), slot: null }
  const first = await opts.call(clientForSlot(opts.slot))
  const reason = first.ok ? null : slotFatalReasonOfCode(first.errorCode)
  if (!reason) return { result: first, slot: opts.slot }
  await markSlotExhausted(opts.slot, reason)
  const next = otherSlot(opts.slot)
  if (!(await moveRunToSlot(opts.runId, next))) return { result: first, slot: opts.slot }
  const second = await opts.call(clientForSlot(next))
  // The second slot can be refused too (both accounts down): take it out of rotation as well, and report that failure.
  const secondReason = second.ok ? null : slotFatalReasonOfCode(second.errorCode)
  if (secondReason) await markSlotExhausted(next, secondReason)
  return { result: second, slot: next }
}

export function apiKeyIdOfSlot(slot: KeySlotId | null): ApiKeyId | undefined {
  return slot ? apiKeyIdForSlot(slot) : undefined
}

// ---------------------------------------------------------------------------------------------------------------------
// Admin writes (callers authorize first: assertActiveAccount + requireSuperAdminAction, as the other AI settings actions do)
// ---------------------------------------------------------------------------------------------------------------------

export const MAX_SLOT_CAP_USD = 10000

export async function setSlotCap(slot: KeySlotId, capUsd: number, userId: string): Promise<{ ok: true; before: number | null } | { ok: false; error: string }> {
  if (!Number.isFinite(capUsd) || capUsd < 0 || capUsd > MAX_SLOT_CAP_USD) return { ok: false, error: 'Enter a cap between $0 and $10,000.' }
  const rounded = Math.round(capUsd * 100) / 100
  const { data: prior } = await db().from('ai_grammar_key_slots').select('cap_usd').eq('slot', slot).maybeSingle()
  const { error } = await db().from('ai_grammar_key_slots').update({ cap_usd: rounded, updated_by: userId, updated_at: new Date().toISOString() }).eq('slot', slot)
  if (error) { console.error('[ai-grammar] could not save an API key slot cap', { status: `slot_${slot}`, error }); return { ok: false, error: 'Could not save the cap. Try again in a moment.' } }
  return { ok: true, before: prior ? Number(prior.cap_usd) : null }
}

export const MAX_SLOT_LABEL_LENGTH = 40
export const SLOT_LABEL_MESSAGE = 'Enter a name of 1 to 40 characters.'

/** The label to store: trimmed with internal whitespace runs collapsed to one space, 1 to 40 characters (the column's check),
 *  and no control, format or default-ignorable characters (C0/C1 controls, zero-width spaces, right-to-left overrides, Hangul
 *  fillers, variation selectors, the combining grapheme joiner, the Braille blank: they would make two names look identical or
 *  blank); null when it is not acceptable. Look-alike letters from other scripts are not detected. */
export function normalizeSlotLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u.test(trimmed)) return null
  const label = trimmed.replace(/\s+/gu, ' ')
  if (label.length === 0 || [...label].length > MAX_SLOT_LABEL_LENGTH) return null
  return label
}

/** Renames an account. The two accounts must stay tell-apart-able, so the other account's name (any case) is refused. */
export async function setSlotLabel(slot: KeySlotId, rawLabel: unknown, userId: string): Promise<{ ok: true; before: string | null; after: string } | { ok: false; error: string }> {
  const label = normalizeSlotLabel(rawLabel)
  if (!label) return { ok: false, error: SLOT_LABEL_MESSAGE }
  const { data: rows, error: readError } = await db().from('ai_grammar_key_slots').select('slot, label')
  if (readError || !Array.isArray(rows)) { console.error('[ai-grammar] could not read the API key labels', { status: `slot_${slot}`, error: readError }); return { ok: false, error: 'Could not save the name. Try again in a moment.' } }
  const list = rows as { slot: number; label: string }[]
  const other = list.find((r) => Number(r.slot) === otherSlot(slot))
  if (other && other.label.trim().toLowerCase() === label.toLowerCase()) return { ok: false, error: 'The other account already has that name.' }
  const { error } = await db().from('ai_grammar_key_slots').update({ label, updated_by: userId, updated_at: new Date().toISOString() }).eq('slot', slot)
  // Two renames racing past the read above: the unique index on the normalised label (migration 20261204100000) refuses the second.
  if ((error as { code?: string } | null)?.code === '23505') return { ok: false, error: 'The other account already has that name.' }
  if (error) { console.error('[ai-grammar] could not save an API key slot name', { status: `slot_${slot}`, error }); return { ok: false, error: 'Could not save the name. Try again in a moment.' } }
  return { ok: true, before: list.find((r) => Number(r.slot) === slot)?.label ?? null, after: label }
}

/** Makes `slot` the account used first (the other becomes the fallback) in one atomic swap (ai_grammar_set_first_slot). */
export async function setFirstSlot(slot: KeySlotId, userId: string): Promise<{ ok: true; before: KeySlotId[]; after: KeySlotId[] } | { ok: false; error: string }> {
  const before = await loadSlotOrder()
  const { error } = await db().rpc('ai_grammar_set_first_slot', { p_slot: slot, p_user: userId })
  if (error) { console.error('[ai-grammar] could not save the API key order', { status: `slot_${slot}`, error }); return { ok: false, error: 'Could not save the order. Try again in a moment.' } }
  return { ok: true, before, after: [slot, otherSlot(slot)] }
}

/** Admin "reset": puts an exhausted slot back in rotation now (e.g. after topping the account up). */
export async function resetSlot(slot: KeySlotId, userId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const { error } = await db().from('ai_grammar_key_slots')
    .update({ exhausted_at: null, exhausted_reason: null, month_resets_on: null, updated_by: userId, updated_at: new Date().toISOString() })
    .eq('slot', slot)
  if (error) { console.error('[ai-grammar] could not reset an API key slot', { status: `slot_${slot}`, error }); return { ok: false, error: 'Could not reset the account. Try again in a moment.' } }
  return { ok: true }
}
