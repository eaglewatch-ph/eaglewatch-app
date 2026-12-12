// lib/sa-payroll/submit-attempts.ts
//
// "This SA tried to submit and was refused" — the Approval queue's pill on a
// draft. Source: audit_log (SELECT is super-admin only under RLS), so the
// caller passes the service-role client AFTER the page's admin + reports-admin
// gate. Reads ONLY created_at / resource_id / action / metadata->openDutyCount —
// never actor email, IP, user agent (or the row id).
//
// Rule (refines spec PR 1 — owner may review): the pill shows iff the latest
// submit-ish event for the DMC is a REFUSAL, it is newer than reviewed_at (a
// send-back stamps reviewed_at), and the DMC is not submitted. Reading the
// `submitted` events too keeps a stale refusal hidden after submit → withdraw
// (withdraw does not stamp reviewed_at).

import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { AUDIT_ACTIONS } from '@/lib/audit-log'

const REFUSED = AUDIT_ACTIONS.sa_payroll.submit_refused
const SUBMITTED = AUDIT_ACTIONS.sa_payroll.submitted

export const SUBMIT_ATTEMPT_COLUMNS = 'created_at, resource_id, action, open_duty_count:metadata->openDutyCount'

export type AttemptEvent = { created_at: string; resource_id: string; action: string; open_duty_count: number | null }
export type RefusedSubmit = { at: string; openDutyCount: number | null }

const t = (iso: string) => Date.parse(iso)

export function latestRefusalByDmc(events: AttemptEvent[]): Map<string, RefusedSubmit> {
  const latest = new Map<string, AttemptEvent>()
  for (const e of events) {
    const cur = latest.get(e.resource_id)
    if (!cur || t(e.created_at) > t(cur.created_at)) latest.set(e.resource_id, e)
  }
  const out = new Map<string, RefusedSubmit>()
  for (const [dmc, e] of latest) {
    if (e.action !== REFUSED) continue
    // null / missing is unknown, not zero: Number(null) would be 0.
    const n = e.open_duty_count === null || e.open_duty_count === undefined ? NaN : Number(e.open_duty_count)
    out.set(dmc, { at: e.created_at, openDutyCount: Number.isFinite(n) ? n : null })
  }
  return out
}

export function showRefusalPill(
  dmc: { submitted_at: string | null; reviewed_at: string | null },
  r: RefusedSubmit | undefined,
): boolean {
  if (!r || dmc.submitted_at) return false
  return !dmc.reviewed_at || t(r.at) > t(dmc.reviewed_at)
}

export async function loadSubmitAttempts(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  dmcIds: string[],
): Promise<{ ok: true; byDmc: Map<string, RefusedSubmit> } | { ok: false }> {
  const ids = [...new Set(dmcIds)]
  if (ids.length === 0) return { ok: true, byDmc: new Map() }
  try {
    const rows = await selectAllInChunks<AttemptEvent>(ids, (chunk) => admin
      .from('audit_log')
      .select(SUBMIT_ATTEMPT_COLUMNS)
      .in('action', [REFUSED, SUBMITTED])
      .eq('resource_type', 'sa_payroll_dmcs')
      .in('resource_id', chunk))
    return { ok: true, byDmc: latestRefusalByDmc(rows) }
  } catch (e) {
    console.error('[sa-payroll] submit-attempt read failed', e)
    return { ok: false }
  }
}
