// lib/doc201/portal-rows.ts
//
// Pure row builders for the portal "201 Files" tab (and PR3's admin
// drill-down). No Supabase, no React — vitest-covered.

import { classifyExpiry, DOC201_DOC_KEYS, DOC201_GRID_KEYS, DOC201_LESC_KEY, type Doc201DocKey, type Doc201GridKey, type DocExpiryState } from './expiry'
import { diffDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import type { Doc201PendingSubmission } from './renewal'
import type { Doc201RenewalSource } from './renewal-events'

export type Doc201Guard = {
  id: string
  fullName: string
  guardCode: string | null
  position: string | null
  /** employees.employee_type ('guard' | 'supervisor' | 'sa' | 'office'). Drives the role tag on chase lists, which include non-guards on purpose. */
  employeeType: string | null
  detachmentId: string
  detachmentName: string | null
}

export type Doc201Record = {
  employeeId: string
  docKey: Doc201GridKey
  expiryDate: string
  /** Live pending-renewal marker on the record itself (denormalized). Optional
   *  — callers that don't fetch it are unaffected. */
  pendingRenewalId?: string | null
}

export type Doc201RenewedEvent = {
  employeeId: string
  docKey: Doc201GridKey
  oldExpiry: string | null
  newExpiry: string | null
  createdAt: string // ISO timestamp
  /** Whether this renewal came from a biweekly import, an approved portal submission, or a hand edit. */
  source: Doc201RenewalSource
}

export type DocCell = {
  expiry: string
  state: DocExpiryState
  /** Signed: negative = days overdue, positive = days until due, 0 = due today. */
  daysUntil: number
  /** True when a renewal submission for this cell is awaiting admin review —
   *  the cell keeps its data (flagged) but never counts toward chase buckets. */
  pending?: boolean
}

export type GuardDocRow = {
  guard: Doc201Guard
  /** One entry per doc the guard HAS a record for; absent key = no record ("—"). */
  cells: Partial<Record<Doc201GridKey, DocCell>>
  expiredCount: number
  expiringCount: number
  /** Most-negative daysUntil among expired cells; 0 when none. */
  worstOverdue: number
  /** Smallest daysUntil among expiring cells; Infinity when none. */
  soonestDue: number
  /**
   * Required doc types with NO dated record on file — the third chase bucket
   * (PR 3 item 8). Canonical DOC201_GRID_KEYS order, identified by KEY and
   * never by display label (#728 removed the last label→key reverse mapping).
   *
   * Same shape the roster models in `supervisors-portal/roster/doc201-slots.ts`
   * (`slots.missing`), deliberately — one definition of "nothing on file", two
   * surfaces.
   *
   * A pending renewal on a DATED record keeps that doc out of here (it is on
   * file, just under review — see `pendingKeys`). A pending renewal on a doc
   * that was never filed creates an expiry-NULL stub which no chase reader
   * fetches, so the guard correctly stays missing: an unverified claim is not a
   * held document (`missing/queries.ts:92-98`).
   */
  missingKeys: Doc201GridKey[]
  missingCount: number
  /** Doc types whose record is awaiting renewal review: on file, so neither
   *  chased nor counted missing. */
  pendingKeys: Doc201GridKey[]
}

export type RenewedRow = {
  guard: Doc201Guard
  docKey: Doc201GridKey
  oldExpiry: string | null
  newExpiry: string | null
  /** PHT calendar date the renewal was detected (import date). */
  renewedOn: string
  createdAt: string
  source: Doc201RenewalSource
}

/** Shared per-guard cell assembly — used by both buildGuardDocRows (bucketed
 *  multi-guard view) and buildSingleGuardRow (always-return profile view).
 *  `pending` is a set of `${employeeId}:${docKey}` keys (from live-submitted
 *  renewals not yet reflected on the record) — a cell is pending when either
 *  that set has the key OR the record itself carries a pendingRenewalId.
 *  Pending cells keep their data (flagged) but never count toward the chase
 *  buckets. */
function buildRowForGuard(
  guard: Doc201Guard,
  recs: Doc201Record[],
  today: string,
  pending?: ReadonlySet<string>,
  requiredKeys: readonly Doc201GridKey[] = DOC201_GRID_KEYS,
): GuardDocRow {
  const cells: GuardDocRow['cells'] = {}
  let expiredCount = 0
  let expiringCount = 0
  let worstOverdue = 0
  let soonestDue = Infinity
  /** Doc types with SOME dated record — pending or not. Drives `missingKeys`,
   *  so it is populated before the pending skip below (roster parity:
   *  doc201-slots.ts's `seenKeys`). */
  const onFile = new Set<Doc201GridKey>()
  const pendingSeen = new Set<Doc201GridKey>()

  for (const r of recs) {
    const daysUntil = diffDaysPHT(today, r.expiryDate)
    const state = classifyExpiry(r.expiryDate, today)
    const isPending = pending?.has(`${guard.id}:${r.docKey}`) || r.pendingRenewalId != null
    onFile.add(r.docKey)
    cells[r.docKey] = { expiry: r.expiryDate, state, daysUntil, ...(isPending ? { pending: true } : {}) }
    if (isPending) {
      pendingSeen.add(r.docKey)
      continue // pending docs never count toward chase buckets
    }
    if (state === 'expired') {
      expiredCount += 1
      if (daysUntil < worstOverdue) worstOverdue = daysUntil
    } else if (state === 'expiring') {
      expiringCount += 1
      if (daysUntil < soonestDue) soonestDue = daysUntil
    }
  }

  // A caller may also flag a doc pending WITHOUT handing over its record (the
  // chase loaders drop pending records before building rows). Those keys are
  // on file too, so they must not fall into `missingKeys`.
  if (pending) {
    for (const k of requiredKeys) {
      if (pending.has(`${guard.id}:${k}`)) {
        onFile.add(k)
        pendingSeen.add(k)
      }
    }
  }

  const missingKeys = requiredKeys.filter((k) => !onFile.has(k))
  const pendingKeys = requiredKeys.filter((k) => pendingSeen.has(k))

  return {
    guard, cells, expiredCount, expiringCount, worstOverdue, soonestDue,
    missingKeys, missingCount: missingKeys.length, pendingKeys,
  }
}

/**
 * Build the chase view rows.
 * - rows:     EVERY guard passed in, one row each, in input order.
 * - expired:  guards with ≥1 expired doc, sorted worst-overdue first.
 * - expiring: guards with ≥1 doc due within the window, sorted soonest first.
 * - missing:  guards with ≥1 required doc and NOTHING on file for it, sorted
 *             most-missing first.
 * A guard can appear in several; each row carries ALL of that guard's cells so
 * the Expiring view can grey-render already-expired docs for context.
 *
 * ⚠️ A guard with zero records is NOT skipped (it was, until PR 3 — see
 * `docs/superpowers/specs/2026-08-25-expiring-files-polish-design.md` §3).
 * Dropping them made "holds nothing at all" render identically to "compliant"
 * on every chase surface. Callers that want only the chase buckets read
 * `expired` / `expiring` / `missing`; `rows` exists for the route-split
 * sections, which need one row per guard regardless of bucket.
 */
export function buildGuardDocRows(
  guards: Doc201Guard[],
  records: Doc201Record[],
  today: string,
  pending?: ReadonlySet<string>,
  opts?: {
    /** Doc types this scope requires. Narrowed by `?types=` on the PDF routes
     *  so `missingKeys` never reports a document the sheet does not print. */
    requiredKeys?: readonly Doc201GridKey[]
  },
): { rows: GuardDocRow[]; expired: GuardDocRow[]; expiring: GuardDocRow[]; missing: GuardDocRow[] } {
  const byGuard = new Map<string, Doc201Record[]>()
  for (const r of records) {
    if (!byGuard.has(r.employeeId)) byGuard.set(r.employeeId, [])
    byGuard.get(r.employeeId)!.push(r)
  }

  const rows: GuardDocRow[] = []
  const expired: GuardDocRow[] = []
  const expiring: GuardDocRow[] = []
  const missing: GuardDocRow[] = []

  for (const guard of guards) {
    const row = buildRowForGuard(guard, byGuard.get(guard.id) ?? [], today, pending, opts?.requiredKeys)
    rows.push(row)
    if (row.expiredCount > 0) expired.push(row)
    if (row.expiringCount > 0) expiring.push(row)
    if (row.missingCount > 0) missing.push(row)
  }

  const byName = (a: GuardDocRow, b: GuardDocRow) => a.guard.fullName.localeCompare(b.guard.fullName)
  expired.sort((a, b) => (a.worstOverdue - b.worstOverdue) || byName(a, b))
  expiring.sort((a, b) => (a.soonestDue - b.soonestDue) || byName(a, b))
  missing.sort((a, b) => (b.missingCount - a.missingCount) || byName(a, b))
  return { rows, expired, expiring, missing }
}

/** Single-guard row for profile surfaces: always returns a row when the
 *  guard has ≥1 record, even if nothing is expired/expiring. */
export function buildSingleGuardRow(
  guard: Doc201Guard,
  records: Doc201Record[],
  today: string,
  pending?: ReadonlySet<string>,
  requiredKeys?: readonly Doc201GridKey[],
): GuardDocRow | null {
  const recs = records.filter((r) => r.employeeId === guard.id)
  if (!recs.length) return null
  return buildRowForGuard(guard, recs, today, pending, requiredKeys)
}

/** Join renewed events to in-scope guards (drop out-of-scope), newest first. */
export function buildRenewedRows(
  guards: Doc201Guard[],
  events: Doc201RenewedEvent[],
): RenewedRow[] {
  const guardById = new Map(guards.map((g) => [g.id, g]))
  const rows: RenewedRow[] = []
  for (const e of events) {
    const guard = guardById.get(e.employeeId)
    if (!guard) continue
    rows.push({
      guard,
      docKey: e.docKey,
      oldExpiry: e.oldExpiry,
      newExpiry: e.newExpiry,
      renewedOn: phtDateOf(e.createdAt),
      createdAt: e.createdAt,
      source: e.source,
    })
  }
  rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return rows
}

/** Convert employees.license_expiry_date into grid records (docKey 'lesc'). */
export function lescRecords(
  employees: { id: string; licenseExpiryDate: string | null }[],
): Doc201Record[] {
  return employees
    .filter((e) => e.licenseExpiryDate != null)
    .map((e) => ({ employeeId: e.id, docKey: DOC201_LESC_KEY, expiryDate: e.licenseExpiryDate as string }))
}

export type PendingRow = { guard: Doc201Guard; submission: Doc201PendingSubmission }

/** Join submissions to in-scope guards (drop out-of-scope), oldest first. */
export function buildPendingRows(
  guards: Doc201Guard[],
  submissions: Doc201PendingSubmission[],
): PendingRow[] {
  const guardById = new Map(guards.map((g) => [g.id, g]))
  return submissions
    .flatMap((s) => {
      const guard = guardById.get(s.employeeId)
      return guard ? [{ guard, submission: s }] : []
    })
    .sort((a, b) => a.submission.submittedAt.localeCompare(b.submission.submittedAt))
}

/**
 * The LESC column now renders unconditionally — `DOC201_GRID_KEYS` directly.
 *
 * It used to auto-hide unless the rendered scope had ≥1 licence date, because
 * exactly 1 of ~11k employees had one and a permanently-empty column is noise.
 * That condition is gone: the 2026-07-23 export carries the licence for 93% of
 * rows (99.7% of active staff), so the column is populated.
 *
 * Keeping the auto-hide would now actively hurt. It keys off the RENDERED
 * scope, so a detachment where nobody has a licence on file — precisely the
 * gap worth chasing — would hide the column and with it the only affordance
 * for filing a first licence. An empty column that says "—" is the signal.
 */
export function gridKeysForRows(): readonly Doc201GridKey[] {
  return DOC201_GRID_KEYS
}
