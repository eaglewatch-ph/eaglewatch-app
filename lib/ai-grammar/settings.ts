// lib/ai-grammar/settings.ts
// Switch rows + budget state (spec §8, §17.4.1, §17.4.2). Service role only
// — the switches/budget tables have no session grants, so SAs can read the
// mode through here and the panel action gates writes.
import 'server-only'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { parseMode, phtMonthUtcBounds, type GrammarMode } from './modes'
import { SWITCH_KEYS, GRAMMAR_KINDS, isSwitchKey, type SwitchKey, type GrammarKind } from './kinds'
import { emptyGrammarUsage, type GrammarUsage } from './usage-line'
import { monthProgress, shapeMetricRows, spendHistoryMonthKeys, type GrammarMetrics, type GrammarSpendHistory } from './metrics'
// P2-14: setBudgetCap below evaluates alerts right after a cap change. No
// cycle: budget.ts never imports settings.ts.
import { evaluateBudgetAlerts } from './budget'
import { derivePauseFlags } from './budget-cap'
import { ageHoursSince } from './batch-age'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = () => createAdminClient() as any

/** Every one of the seven keys — a missing row (all five filing keys until
 *  2c seeds them, or uir_review if never touched) reads as 'off'. */
export async function getGrammarModes(): Promise<Record<SwitchKey, GrammarMode>> {
  const out = Object.fromEntries(SWITCH_KEYS.map((k) => [k, 'off' as GrammarMode])) as Record<SwitchKey, GrammarMode>
  if (!hasAdminClient()) return out
  const { data, error } = await db().from('ai_grammar_switches').select('key, mode')
  if (error || !data) return out
  for (const row of data as { key: string; mode: string }[]) {
    if ((SWITCH_KEYS as readonly string[]).includes(row.key)) out[row.key as SwitchKey] = parseMode(row.mode)
  }
  return out
}

export async function setGrammarMode(
  key: SwitchKey, mode: GrammarMode, userId: string,
): Promise<{ ok: true; before: GrammarMode } | { ok: false; error: string }> {
  if (!hasAdminClient()) return { ok: false, error: 'Server is missing the service-role key.' }
  const before = (await getGrammarModes())[key]
  const { error } = await db().from('ai_grammar_switches').upsert(
    { key, mode, updated_by: userId, updated_at: new Date().toISOString() },
    { onConflict: 'key' },
  )
  if (error) {
    console.error('[ai-grammar] grammar switch save failed', { switchKey: key, userId, error })
    return { ok: false, error: userFacingDbError(error, 'Could not save the grammar switch. Please try again.') }
  }
  return { ok: true, before }
}

export type PilotTester = { userId: string; email: string; fullName: string | null; addedAt: string }

/** unavailable: a read failed, so `testers` is NOT the real list (membership checks read the table on their own, so
 *  accounts can still be enrolled) — the tab says so instead of showing "No pilot testers yet". */
export type PilotTesterRead = { testers: PilotTester[]; unavailable: boolean }

/** The pilot-tester list for the Settings tab (name from the employee record, e-mail from the profile).
 *  Any failed read (list, profiles or employees) returns { testers: [], unavailable: true }. */
export async function getPilotTesters(): Promise<PilotTesterRead> {
  const unavailable: PilotTesterRead = { testers: [], unavailable: true }
  if (!hasAdminClient()) return unavailable
  const { data, error } = await db().from('ai_grammar_pilot_testers').select('user_id, added_at').order('added_at', { ascending: true })
  if (error || !data) return unavailable
  if (data.length === 0) return { testers: [], unavailable: false }
  const rows = data as { user_id: string; added_at: string }[]
  const ids = rows.map((r) => r.user_id)
  const [profiles, employees] = await Promise.all([
    db().from('profiles').select('id, email').in('id', ids),
    db().from('employees').select('user_id, full_name').in('user_id', ids),
  ])
  if (profiles.error || employees.error) return unavailable
  const emailById = new Map(((profiles.data ?? []) as { id: string; email: string | null }[]).map((p) => [p.id, p.email ?? '']))
  const nameById = new Map(((employees.data ?? []) as { user_id: string; full_name: string | null }[]).map((e) => [e.user_id, e.full_name]))
  return { testers: rows.map((r) => ({ userId: r.user_id, email: emailById.get(r.user_id) ?? '', fullName: nameById.get(r.user_id) ?? null, addedAt: r.added_at })), unavailable: false }
}

/** What the pilot-tester RPCs record in the audit row they write in the same transaction (see resolveAuditContext). */
export type PilotTesterAudit = { actor_email: string | null; actor_role: string; ip: string | null; user_agent: string | null }

/** The pilot-tester RPCs refuse with P0001 sentinels (developer text, never shown): the actor stopped being an active super admin
 *  between the action's gate and the RPC, or the audit context was refused. Mapped to fixed copy (the gate's own text). */
function pilotRpcRefusal(error: { code?: string; message?: string }): string | null {
  if (error.code !== 'P0001') return null
  if (error.message === 'pilot_tester_not_super_admin') return 'Forbidden — Super Admin only.'
  if (error.message === 'pilot_tester_bad_audit') return 'Could not record the change. Please try again.'
  return null
}

/** Adds an account to the pilot-tester list (idempotent) and writes its audit row IN THE SAME TRANSACTION (the RPC), so a
 *  retry can never find the change already made with no audit row. The caller has already passed requireSuperAdminAction. */
export async function addPilotTester(userId: string, addedBy: string, audit: PilotTesterAudit): Promise<{ ok: true; added: boolean } | { ok: false; error: string }> {
  if (!hasAdminClient()) return { ok: false, error: 'Server is missing the service-role key.' }
  const { data, error } = await db().rpc('ai_grammar_pilot_tester_add', { p_user_id: userId, p_added_by: addedBy, p_audit: audit })
  if (error) {
    // 23503: no such account (foreign key to auth.users).
    if (error.code === '23503') return { ok: false, error: 'That account was not found.' }
    console.error('[ai-grammar] pilot tester add failed', { userId, error })
    const sentinel = pilotRpcRefusal(error)
    if (sentinel) return { ok: false, error: sentinel }
    return { ok: false, error: userFacingDbError(error, 'Could not add the tester. Please try again.') }
  }
  return { ok: true, added: data === true }
}

export async function removePilotTester(userId: string, removedBy: string, audit: PilotTesterAudit): Promise<{ ok: true; removed: boolean } | { ok: false; error: string }> {
  if (!hasAdminClient()) return { ok: false, error: 'Server is missing the service-role key.' }
  const { data, error } = await db().rpc('ai_grammar_pilot_tester_remove', { p_user_id: userId, p_removed_by: removedBy, p_audit: audit })
  if (error) {
    console.error('[ai-grammar] pilot tester remove failed', { userId, error })
    const sentinel = pilotRpcRefusal(error)
    if (sentinel) return { ok: false, error: sentinel }
    return { ok: false, error: userFacingDbError(error, 'Could not remove the tester. Please try again.') }
  }
  return { ok: true, removed: data === true }
}

export function grammarConfigured(): boolean {
  return !!process.env.ANTHROPIC_API_KEY && hasAdminClient()
}

export type BudgetState = { capUsd: number; spendUsd: number; filingPaused: boolean; reviewPaused: boolean; unavailable: boolean }

/** Cap, this-month spend, and the two derived pause states (O2, O14). When the
 *  read fails it FAILS CLOSED — both paused flags true, so anything enforcing
 *  the budget stops — and says so with `unavailable: true`, so the Settings
 *  tab never shows the placeholder $0 / $0 as if it were real. */
export async function getBudgetState(): Promise<BudgetState> {
  const failClosed: BudgetState = { capUsd: 0, spendUsd: 0, filingPaused: true, reviewPaused: true, unavailable: true }
  if (!hasAdminClient()) return failClosed
  const { data, error } = await db().rpc('ai_grammar_budget_state').maybeSingle()
  if (error || !data) return failClosed
  const capUsd = Number(data.cap_usd)
  const spendUsd = Number(data.spend_usd)
  return { capUsd, spendUsd, ...derivePauseFlags(capUsd, spendUsd), unavailable: false }
}

export async function setBudgetCap(capUsd: number, userId: string): Promise<{ ok: true; before: number | null } | { ok: false; error: string }> {
  if (!hasAdminClient()) return { ok: false, error: 'Server is missing the service-role key.' }
  if (!Number.isFinite(capUsd) || capUsd < 0) return { ok: false, error: 'Invalid budget cap.' }
  // The previous cap, for the audit trail (null when the budget read failed).
  const prior = await getBudgetState()
  const before = prior.unavailable ? null : prior.capUsd
  const { error } = await db().from('ai_grammar_budget').upsert(
    { id: true, cap_usd: capUsd, updated_by: userId, updated_at: new Date().toISOString() },
    { onConflict: 'id' },
  )
  if (error) {
    console.error('[ai-grammar] budget cap save failed', { userId, error })
    return { ok: false, error: userFacingDbError(error, 'Could not save the budget cap. Please try again.') }
  }
  // P2-14: a cap change is the third required evaluation hook (spec §17.4.2)
  // — "lowering the cap below spend pauses immediately and raises the 100%
  // alert" only holds if something actually evaluates right after the write.
  await evaluateBudgetAlerts()
  return { ok: true, before }
}

/** Per-kind checks + cost this month (Settings tab detail line, Task B17). */
export async function getGrammarUsageThisMonth(): Promise<GrammarUsage> {
  const out = emptyGrammarUsage()
  if (!hasAdminClient()) return out
  const { fromUtc, toUtc } = phtMonthUtcBounds(getRequestTodayPHT())
  const { data, error } = await db().rpc('ai_grammar_month_usage', { p_from: fromUtc, p_to: toUtc })
  if (error) return out
  for (const r of (data ?? []) as { kind: string; checks: number; cost_usd: string | number }[]) {
    // Every kind, not just ci/uir: filing spend counts against the same budget cap.
    if ((GRAMMAR_KINDS as readonly string[]).includes(r.kind)) out[r.kind as GrammarKind] = { checks: Number(r.checks), costUsd: Number(r.cost_usd) }
  }
  return out
}

/** Per-report-type calls, spend, failures and live wait this month (Settings
 *  tab "Usage this month"). Any problem — no admin client, or the RPC missing
 *  because this code deployed before its migration — reads as unavailable, so
 *  the tab simply hides the section. */
export async function getGrammarMetricsThisMonth(): Promise<GrammarMetrics> {
  if (!hasAdminClient()) return { available: false }
  try {
    const today = getRequestTodayPHT()
    const { fromUtc, toUtc } = phtMonthUtcBounds(today)
    const { data, error } = await db().rpc('ai_grammar_month_metrics', { p_from: fromUtc, p_to: toUtc })
    if (error || !Array.isArray(data)) return { available: false }
    return { available: true, rows: shapeMetricRows(data), month: monthProgress(today) }
  } catch {
    return { available: false }
  }
}

/** Last six PHT months of per-type spend (Settings tab "Spend by month"): the
 *  same RPC as above, once per month, in parallel. ANY failed or missing read
 *  makes the whole history unavailable (section hidden) — a table with a silent
 *  gap would read as $0 for that month. */
export async function getGrammarSpendHistory(): Promise<GrammarSpendHistory> {
  if (!hasAdminClient()) return { available: false }
  try {
    const months = await Promise.all(spendHistoryMonthKeys(getRequestTodayPHT()).map(async (month) => {
      const { fromUtc, toUtc } = phtMonthUtcBounds(`${month}-01`)
      const { data, error } = await db().rpc('ai_grammar_month_metrics', { p_from: fromUtc, p_to: toUtc })
      if (error || !Array.isArray(data)) throw new Error('month read failed')
      return { month, rows: shapeMetricRows(data) }
    }))
    return { available: true, months }
  } catch {
    return { available: false }
  }
}

/** The switch keys that ACTUALLY have a row in ai_grammar_switches — as
 *  opposed to getGrammarModes()'s full seven-key map, which defaults a
 *  missing key to 'off'. Drives which rows the Settings tab renders: 2b
 *  seeds two; 2c's migration seeds the other five, and the tab picks them up
 *  with no code change. */
export async function getSeededSwitchKeys(): Promise<SwitchKey[]> {
  if (!hasAdminClient()) return []
  const { data, error } = await db().from('ai_grammar_switches').select('key')
  if (error || !data) return []
  return (data as { key: string }[]).map((r) => r.key).filter(isSwitchKey)
}

/** ageHours is computed on the server (whole hours since created_at) so the
 *  tab renders the same text on the server and in the browser. */
export type UnknownBatchRow = { id: string; createdAt: string; reservedUsd: number; ageHours: number }

/** Batches stuck 'unknown' for > 48h that DID attempt a create call (spec
 *  §17.4.3) — surfaced in Settings, ONE ROW PER BATCH (id, created_at,
 *  reserved amount) so it can render a release button per batch. A row that
 *  never attempted create is reconciled automatically by the collect cron and
 *  never reaches here. The per-batch reserved amount is summed IN SQL. */
export async function getUnknownBatchesSummary(): Promise<{ batches: UnknownBatchRow[]; totalReservedUsd: number }> {
  const empty = { batches: [] as UnknownBatchRow[], totalReservedUsd: 0 }
  if (!hasAdminClient()) return empty
  const { data, error } = await db().rpc('ai_grammar_unknown_batches_summary')
  if (error || !data) return empty
  const nowMs = Date.now()
  const batches = (data as { id: string; created_at: string; reserved_usd: string | number }[]).map((r) => ({
    id: r.id, createdAt: r.created_at, reservedUsd: Number(r.reserved_usd), ageHours: ageHoursSince(r.created_at, nowMs),
  }))
  return { batches, totalReservedUsd: batches.reduce((n, b) => n + b.reservedUsd, 0) }
}
