// The ONE DMC that represents an SA's pay window. Every SA payroll window exists
// twice in payroll_periods (one row per batch, same dates — see the DmcEvidence
// note in obligations.ts), so a lookup by payroll_period_id can miss a row that
// was started under the other twin and let the page create a SECOND DMC for the
// same work. Submit refuses the twin (submit_sa_payroll_dmc), but the SA must
// also SEE the row that holds their overrides — so pages and ensureSaPayrollDmc
// resolve by WINDOW, with a fixed precedence.

import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export type WindowDmc = {
  id: string
  payroll_period_id: string
  review_status: string
  submitted_at: string | null
  reviewer_notes: string | null
  reviewed_at: string | null
  created_at: string
}

const settled = (r: WindowDmc) => r.submitted_at !== null || r.review_status !== 'pending'

/**
 * Precedence: (1) a submitted or decided row, newest submitted_at first;
 * (2) otherwise the draft holding the most overrides; (3) otherwise the oldest
 * created_at, then the lowest id — so the pick is deterministic.
 */
export function pickWindowDmc(rows: WindowDmc[], overrideCounts: Map<string, number>): WindowDmc | null {
  if (rows.length === 0) return null
  return [...rows].sort((a, b) => {
    if (settled(a) !== settled(b)) return settled(a) ? -1 : 1
    if (settled(a)) {
      const bySubmitted = (b.submitted_at ?? '').localeCompare(a.submitted_at ?? '')
      if (bySubmitted !== 0) return bySubmitted
    } else {
      const oa = overrideCounts.get(a.id) ?? 0
      const ob = overrideCounts.get(b.id) ?? 0
      if (oa !== ob) return ob - oa
    }
    if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1
    return a.id < b.id ? -1 : 1
  })[0]
}

/** Reads through the CALLER's client (RLS: own-or-admin, alias-aware since PR 0).
 *  A failed read is { ok: false } — never "no DMC yet". */
export async function loadWindowDmc(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any,
  w: { saId: string; periodStart: string; periodEnd: string },
): Promise<{ ok: true; dmc: WindowDmc | null } | { ok: false }> {
  const { data, error } = await client
    .from('sa_payroll_dmcs')
    .select('id, payroll_period_id, review_status, submitted_at, reviewer_notes, reviewed_at, created_at, payroll_periods!inner(start_date, end_date)')
    .eq('sa_id', w.saId)
    .eq('payroll_periods.start_date', w.periodStart)
    .eq('payroll_periods.end_date', w.periodEnd)
  if (error) return { ok: false }
  const rows = ((data ?? []) as (WindowDmc & { payroll_periods?: unknown })[])
    .map(({ payroll_periods: _p, ...r }) => r as WindowDmc)
  if (rows.length <= 1) return { ok: true, dmc: rows[0] ?? null }
  const { data: ov, error: ovErr } = await client
    .from('sa_payroll_cell_overrides')
    .select('payroll_dmc_id')
    .in('payroll_dmc_id', rows.map((r) => r.id))
  if (ovErr) return { ok: false }
  const counts = new Map<string, number>()
  for (const o of (ov ?? []) as { payroll_dmc_id: string }[]) counts.set(o.payroll_dmc_id, (counts.get(o.payroll_dmc_id) ?? 0) + 1)
  return { ok: true, dmc: pickWindowDmc(rows, counts) }
}

export type WindowDmcWithSa = WindowDmc & { sa_id: string }

/** Status consumers (stats roll-up, PDF): one DMC per SA for the window, by the
 *  same precedence as the sheet. Override counts are irrelevant to status, so
 *  drafts tie-break by age, deterministically. */
export function pickWindowDmcsBySa(rows: WindowDmcWithSa[]): Map<string, WindowDmcWithSa> {
  const bySa = new Map<string, WindowDmcWithSa[]>()
  for (const r of rows) bySa.set(r.sa_id, [...(bySa.get(r.sa_id) ?? []), r])
  const out = new Map<string, WindowDmcWithSa>()
  for (const [sa, list] of bySa) {
    const pick = pickWindowDmc(list, new Map()) as WindowDmcWithSa | null
    if (pick) out.set(sa, pick)
  }
  return out
}

export function windowStatusLabel(
  d: { review_status: string; submitted_at: string | null } | undefined,
): 'approved' | 'denied' | 'submitted' | 'draft' {
  if (!d) return 'draft'
  if (d.review_status === 'approved') return 'approved'
  if (d.review_status === 'denied') return 'denied'
  return d.submitted_at ? 'submitted' : 'draft'
}

export type WindowStatusOrUnknown = ReturnType<typeof windowStatusLabel> | 'unknown'

/** Title Case labels for documents (the stats PDF). */
export const WINDOW_STATUS_TITLE: Record<WindowStatusOrUnknown, string> = {
  approved: 'Approved', denied: 'Denied', submitted: 'Submitted', draft: 'Draft', unknown: 'Unknown',
}

/** Shown beside the roll-up / PDF when the status read failed. */
export const STATUS_LOAD_FAILED_NOTE = "Couldn't load payroll statuses — try again."

/** One SA's roll-up status. A failed batch read is 'unknown' — never 'draft'. */
export function rollupStatusLabel(
  res: { ok: true; bySa: Map<string, WindowDmcWithSa> } | { ok: false },
  saId: string,
): WindowStatusOrUnknown {
  return res.ok ? windowStatusLabel(res.bySa.get(saId)) : 'unknown'
}

/** Batch variant for the stats roll-up and its PDF: every listed SA's DMC for the
 *  window in one chunked read. A failed read is { ok: false } — never an empty map
 *  that would render every SA as a draft. */
export async function loadWindowDmcsBySa(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any,
  w: { saIds: string[]; periodStart: string; periodEnd: string },
): Promise<{ ok: true; bySa: Map<string, WindowDmcWithSa> } | { ok: false }> {
  const ids = [...new Set(w.saIds)]
  if (ids.length === 0) return { ok: true, bySa: new Map() }
  try {
    const rows = await selectAllInChunks<WindowDmcWithSa & { payroll_periods?: unknown }>(ids, (chunk) => client
      .from('sa_payroll_dmcs')
      .select('id, sa_id, payroll_period_id, review_status, submitted_at, reviewer_notes, reviewed_at, created_at, payroll_periods!inner(start_date, end_date)')
      .in('sa_id', chunk)
      .eq('payroll_periods.start_date', w.periodStart)
      .eq('payroll_periods.end_date', w.periodEnd))
    return { ok: true, bySa: pickWindowDmcsBySa(rows.map(({ payroll_periods: _p, ...r }) => r as WindowDmcWithSa)) }
  } catch (e) {
    console.error('[sa-payroll] window DMC batch read failed — statuses are unknown:', e)
    return { ok: false }
  }
}
