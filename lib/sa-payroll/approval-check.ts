// lib/sa-payroll/approval-check.ts
//
// "No approval can happen on inputs that changed since Submit" (spec PR 1;
// owner decision 2026-09-30 — check at the decision point). Every approve path
// (queue single + bulk, detail page) calls verifyBeforeApprove and approves only
// on `match`, storing approved_fingerprint. The queue and the detail page call it
// too, to show "Changed after submit" before anyone clicks.
//
// Known residual (stated in the spec): a write landing in the milliseconds
// between this re-check and the approve commit is not blocked; PR 3's
// post-approval drift check flags it.

import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { hasAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { loadStrictLedgersForPairs, saLedgerPairKey, type StrictPairLedger } from './ledger-batch'
import { LEDGER_FINGERPRINT_VERSION } from './ledger-fingerprint'
import type { LedgerSummary } from './duty-ledger'
import { minsToHoursDecimal } from './format'
import { UNAVAILABLE_VERDICT } from './queue-signals'

export type ApproveVerdict =
  | { kind: 'match'; fingerprint: string }
  | { kind: 'changed'; storedHours: number; currentHours: number }
  | { kind: 'legacy' }
  | { kind: 'unavailable' }

export type BlockedVerdict = Exclude<ApproveVerdict, { kind: 'match' }>

export type DmcForCheck = {
  id: string
  sa_id: string
  source_fingerprint: string | null
  fingerprint_version: number | null
  total_mcdo_hours: number | string
  total_operation_hours: number | string
  total_admin_hours: number | string
  period_start: string | null
  period_end: string | null
}

/** The STRICT ledger a verdict was judged on, handed back to callers that need the same summary (the day-review gate, the detail page) so it is never loaded twice. */
export type VerifiedLedger = { saId: string; periodStart: string; periodEnd: string; summary: LedgerSummary; fingerprint: string }

const isCurrent = (d: DmcForCheck) => !!d.source_fingerprint && d.fingerprint_version === LEDGER_FINGERPRINT_VERSION

export function judgeApproval(dmc: DmcForCheck, current: StrictPairLedger | undefined): ApproveVerdict {
  if (!isCurrent(dmc)) return { kind: 'legacy' }
  if (!current) return UNAVAILABLE_VERDICT
  const b = current.summary.totals.bucketMins
  // Belt and braces (review finding 10): an engine/normalizer change shipped
  // without a fingerprint_version bump would keep hashes equal while the hours
  // move — the stored totals must still equal what we'd pay now, bucket by bucket.
  const hoursAgree =
    Number(dmc.total_mcdo_hours ?? 0) === minsToHoursDecimal(b.mcdo) &&
    Number(dmc.total_operation_hours ?? 0) === minsToHoursDecimal(b.operation) &&
    Number(dmc.total_admin_hours ?? 0) === minsToHoursDecimal(b.admin)
  if (current.fingerprint === dmc.source_fingerprint && hoursAgree) return { kind: 'match', fingerprint: current.fingerprint }
  const stored = Number(dmc.total_mcdo_hours ?? 0) + Number(dmc.total_operation_hours ?? 0) + Number(dmc.total_admin_hours ?? 0)
  return {
    kind: 'changed',
    storedHours: Math.round(stored * 100) / 100,
    currentHours: minsToHoursDecimal(b.mcdo + b.operation + b.admin),
  }
}

const h = (n: number) => `${n.toFixed(1)}h`

export function approveBlockedMessage(v: BlockedVerdict): string {
  if (v.kind === 'changed') {
    const delta = v.storedHours === v.currentHours ? `total still ${h(v.currentHours)}` : `${h(v.storedHours)} → ${h(v.currentHours)}`
    return `Payroll inputs changed after submit (${delta}) — send it back so the SA can re-submit.`
  }
  if (v.kind === 'legacy') return 'Submitted before change-checking existed — send it back so the SA can re-submit.'
  return "Couldn't verify this DMC's inputs — try again."
}

export function approveSkipReason(v: BlockedVerdict): string {
  if (v.kind === 'changed') return 'Inputs changed after submit — send it back'
  if (v.kind === 'legacy') return 'Submitted before change-checking — send it back'
  return "Couldn't verify — try again"
}

type Row = Omit<DmcForCheck, 'period_start' | 'period_end'> & { payroll_periods: { start_date: string; end_date: string } | null }

/** Service-role client, AFTER the caller's decision gate. Never throws; every
 *  requested id gets a verdict, and anything not provably unchanged is not `match`.
 *
 *  Without an admin client the strict incidents read would fall back to the
 *  caller's RLS-scoped client and silently drop other SAs' incident minutes
 *  (a "match" over partial data), so nothing is verifiable: all `unavailable`. */
export async function verifyBeforeApprove(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  dmcIds: string[],
  /** Optional out-parameter: filled with the strict ledger of every DMC that reached the ledger load (match OR changed). */
  collect?: Map<string, VerifiedLedger>,
): Promise<Map<string, ApproveVerdict>> {
  const ids = [...new Set(dmcIds)]
  const out = new Map<string, ApproveVerdict>(ids.map((id) => [id, UNAVAILABLE_VERDICT as ApproveVerdict]))
  if (ids.length === 0 || !hasAdminClient()) return out

  let rows: Row[]
  try {
    rows = await selectAllInChunks<Row>(ids, (chunk) => admin.from('sa_payroll_dmcs')
      .select('id, sa_id, source_fingerprint, fingerprint_version, total_mcdo_hours, total_operation_hours, total_admin_hours, payroll_periods(start_date, end_date)')
      .in('id', chunk))
  } catch (e) {
    console.error('[sa-payroll] approval re-check unavailable: DMC read failed', e)
    return out
  }
  const dmcs: DmcForCheck[] = rows.map(({ payroll_periods: p, ...r }) => ({ ...r, period_start: p?.start_date ?? null, period_end: p?.end_date ?? null }))

  for (const d of dmcs) if (!isCurrent(d)) out.set(d.id, { kind: 'legacy' })
  const checkable = dmcs.filter((d) => isCurrent(d) && d.period_start && d.period_end)
  if (checkable.length === 0) return out

  let ledgers: Map<string, StrictPairLedger>
  try {
    ledgers = await loadStrictLedgersForPairs(admin, checkable.map((d) => ({ saId: d.sa_id, periodStart: d.period_start!, periodEnd: d.period_end! })))
  } catch (e) {
    console.error('[sa-payroll] approval re-check unavailable', e)
    return out
  }
  for (const d of checkable) {
    const pair = { saId: d.sa_id, periodStart: d.period_start!, periodEnd: d.period_end! }
    const current = ledgers.get(saLedgerPairKey(pair))
    if (current) collect?.set(d.id, { ...pair, summary: current.summary, fingerprint: current.fingerprint })
    out.set(d.id, judgeApproval(d, current))
  }
  return out
}

export type ApproveGate =
  | { ok: true; fingerprint: string }
  | { ok: false; verdict: BlockedVerdict; message: string; skipReason: string }

/** The ONE approve gate all three approve paths share (queue single, queue bulk,
 *  detail page): turn a verdict from verifyBeforeApprove into "approve with this
 *  fingerprint" or a refusal, auditing every blocked approval. A missing verdict
 *  is `unavailable` — never approvable. `source` records which path was blocked. */
export async function gateApproval(
  verdicts: Map<string, ApproveVerdict>,
  dmcId: string,
  source: 'queue' | 'bulk' | 'detail',
): Promise<ApproveGate> {
  const verdict = verdicts.get(dmcId) ?? UNAVAILABLE_VERDICT
  if (verdict.kind === 'match') return { ok: true, fingerprint: verdict.fingerprint }
  await logAuditEvent({
    action: AUDIT_ACTIONS.sa_payroll.approve_blocked,
    resourceType: 'sa_payroll_dmcs',
    resourceId: dmcId,
    metadata: {
      verdict: verdict.kind,
      ...(verdict.kind === 'changed' ? { storedHours: verdict.storedHours, currentHours: verdict.currentHours } : {}),
      source,
    },
  })
  return { ok: false, verdict, message: approveBlockedMessage(verdict), skipReason: approveSkipReason(verdict) }
}
