// lib/sa-payroll/queue-annotations.ts
//
// The two PR 1 signals per queue row — "inputs changed since submit" (pending)
// and "last Submit was refused" (draft) — computed ONCE here for both the page
// and the CSV export, so the download can never describe a different set than
// the table. Callers pass the service-role client only AFTER their gate
// (page: gateSaPayrollAdminPage; export: assertSectionView + isAdmin).

import { verifyBeforeApprove, type ApproveVerdict } from './approval-check'
import { loadSubmitAttempts, showRefusalPill, type RefusedSubmit } from './submit-attempts'
import { loadSaPeriods, saPeriodWindowKey } from './periods'
import { saPayrollHref } from './hrefs'
import { toQueueVerification, UNAVAILABLE_VERDICT, type PendingCorrectionsInfo, type QueueVerification, type RefusedSubmitInfo } from './queue-signals'
import { loadPendingRequests } from './corrections/pending'
import { pendingForPeriod } from './corrections/request-state'
import { waitingForSaHref } from './corrections/waiting-links'
import { loadAppliedFixCounts, appliedFixKey } from './corrections/applied-counts'

/** The strict waiting-requests read; a caller that needs the total too (the page's tab bar) reads it once and passes it in. */
export type PendingRead = Awaited<ReturnType<typeof loadPendingRequests>>

export type QueueAnnotation = {
  verification: QueueVerification | null
  refusedSubmit: RefusedSubmitInfo | null
  /** Draft rows only: the refused-Submit history could not be read (no service
   *  role, or the audit read failed), so "no pill" would mean "unknown", not "never refused". */
  refusalsUnavailable: boolean
  /** Waiting SA correction requests whose target day falls in this row's period; null = none (or unknown: see below). */
  pendingCorrections: PendingCorrectionsInfo | null
  /** The waiting-requests read could not be made (no service role, or it failed): "no pill" means unknown, not "none waiting". */
  pendingUnavailable: boolean
  /** APPLIED sound-off fixes whose duty falls in this row's period (reverted fixes do not count). */
  fixesApplied: number
  /** The applied-fix read failed (or there is no service role / no period id): `fixesApplied` is 0 but means UNKNOWN. The pill hides, the CSV says 'unknown'. */
  fixesUnavailable: boolean
}

type AnnotatableRow = {
  id: string; sa_id: string; queue_status: string; submitted_at: string | null; reviewed_at: string | null
  period_start: string | null; period_end: string | null; payroll_period_id: string | null
}

export async function annotateQueueRows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any | null,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  session: any,
  rows: AnnotatableRow[],
  preloadedPending?: PendingRead | Promise<PendingRead>,
): Promise<Map<string, QueueAnnotation>> {
  const pendingIds = rows.filter((r) => r.queue_status === 'pending').map((r) => r.id)
  const drafts = rows.filter((r) => r.submitted_at === null)
  // Default is "couldn't check", never "unchanged": a missing service role or a
  // failed read must not render a pending row as clean.
  let verdicts = new Map<string, ApproveVerdict>(pendingIds.map((id) => [id, UNAVAILABLE_VERDICT]))
  let refusals = new Map<string, RefusedSubmit>()
  const canonical = new Map<string, string>()
  // Default is "couldn't look": cleared only by a successful audit read.
  let refusalsKnown = false
  // Same default for the waiting-requests read: unknown until it succeeds (never "none waiting").
  let pending: PendingRead = { ok: false }
  // Same again for the applied-fix counts: null = unknown for every row.
  let fixCounts: Map<string, number> | null = null
  const fixPairs = rows.filter((r) => r.payroll_period_id).map((r) => ({ saId: r.sa_id, periodId: r.payroll_period_id as string }))
  if (admin) {
    const [v, a, periods, pend, fixes] = await Promise.all([
      verifyBeforeApprove(admin, pendingIds),
      loadSubmitAttempts(admin, drafts.map((r) => r.id)),
      // Deliberately the DEGRADING loader (best-effort, cosmetic): a failed read gives [] and a refusal pill whose
      // link carries the DMC's own period id (possibly the non-canonical twin) instead of the canonical one. That is
      // a wrong-twin link, not a wrong number, so it stays out of the strict-reader work. No `.catch`: the loader
      // never rejects (readSaPeriods catches and logs its own failure), so one here would be dead code.
      drafts.length > 0 ? loadSaPeriods(session) : Promise.resolve([]),
      // ONE read for the whole call (never per row); period attribution stays in the pure pendingForPeriod.
      preloadedPending ?? loadPendingRequests(admin),
      // ONE batched read for the whole call (never per row). A rejection is "unknown" for every row, never 0.
      loadAppliedFixCounts(admin, fixPairs).catch((error) => { console.error('[sa-payroll] applied-fix counts unavailable', { error }); return null }),
    ])
    verdicts = v
    pending = pend
    fixCounts = fixes
    if (a.ok) { refusals = a.byDmc; refusalsKnown = true }
    else console.warn('[sa-payroll] refused-submit annotations unavailable')
    for (const p of periods) canonical.set(saPeriodWindowKey(p), p.id)
  }
  // `verdicts` is seeded for every pending id (above, and by verifyBeforeApprove
  // itself), but a missing entry must still fail closed: unavailable, never "unchanged".
  const out = new Map<string, QueueAnnotation>()
  for (const r of rows) {
    const ref = refusals.get(r.id)
    const canonicalId = r.period_start && r.period_end ? canonical.get(saPeriodWindowKey({ start_date: r.period_start, end_date: r.period_end })) : undefined
    const period = canonicalId ?? r.payroll_period_id
    out.set(r.id, {
      pendingUnavailable: !pending.ok,
      ...fixSignal(fixCounts, r),
      pendingCorrections: pending.ok ? pendingFor(pending.items, r) : null,
      refusalsUnavailable: r.submitted_at === null && !refusalsKnown,
      verification: r.queue_status === 'pending' ? toQueueVerification(verdicts.get(r.id) ?? UNAVAILABLE_VERDICT) : null,
      refusedSubmit: ref && showRefusalPill(r, ref)
        ? { at: ref.at, openDutyCount: ref.openDutyCount, href: saPayrollHref('open-duties', { sa: r.sa_id, period }) }
        : null,
    })
  }
  return out
}

function pendingFor(items: Parameters<typeof pendingForPeriod>[0], r: AnnotatableRow): PendingCorrectionsInfo | null {
  if (!r.period_start || !r.period_end) return null
  const n = pendingForPeriod(items, r.sa_id, r.period_start, r.period_end).length
  return n > 0 ? { count: n, href: waitingForSaHref(r.sa_id) } : null
}

function fixSignal(counts: Map<string, number> | null, r: AnnotatableRow): { fixesApplied: number; fixesUnavailable: boolean } {
  const n = counts && r.payroll_period_id ? counts.get(appliedFixKey(r.sa_id, r.payroll_period_id)) : undefined
  return n === undefined ? { fixesApplied: 0, fixesUnavailable: true } : { fixesApplied: n, fixesUnavailable: false }
}
