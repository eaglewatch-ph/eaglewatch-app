// Client-safe / pure half of the profile-facts reader.
//
// `profile-facts.ts` is `server-only` (it constructs the service-role client),
// but `EmployeeProfile.tsx` is a `'use client'` component that needs both the
// type AND the empty-value default for its prop default. Importing the value
// from the server module would drag `next/headers` + the service-role key into
// the browser bundle, so the shapes — and the pure verdict math — live here and
// the server module re-exports them. Same split as
// `lib/promotion-order/format.ts` / `format-pure.ts`.

import { buildGuardDoc201Summary, type GuardDoc201Record } from '@/lib/doc201/guard-summary'
import { DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from '@/lib/doc201/expiry'
import { diffDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import type { Doc201PendingSubmission } from '@/lib/doc201/renewal'

/** Worst-case verdict across the two docs the medical officer owns (APE + Chest PA). */
export type MedicalDocStatus = {
  /** `none` = neither doc has a record; the guard has never been screened. */
  state: 'expired' | 'expiring' | 'ok' | 'none'
  /** One-line human summary, e.g. "APE 12 days overdue" / "Valid — APE, Chest PA". */
  summary: string
  /** How many of the two medical docs have a dated record. */
  onFile: number
}

/** One open renewal submission for a doc — status 'pending' (awaiting admin
 *  verification) or 'rejected' within the last 30 days (needs re-filing).
 *  Ages are PHT-day counts computed server-side (no client date math). */
export type Doc201SubmissionFact = {
  status: 'pending' | 'rejected'
  submittedAt: string
  daysWaiting: number
  proposedExpiry: string
  rejectedReason: string | null
  decidedAt: string | null
  decidedByName: string | null
  daysSinceDecided: number | null
  /** True when the subject guard filed it themself (self-service). */
  selfSubmitted: boolean
}

/** One Overview-card row per 201 document (all 8 grid keys, canonical order).
 *  Pre-computed server-side (state + daysUntil are PHT-anchored there) so the
 *  client card never does date math — same hydration reasoning as fmtDate. */
export type Doc201FactRow = {
  key: Doc201GridKey
  /** `null` = no dated record on file for this document. */
  expiryDate: string | null
  state: 'expired' | 'expiring' | 'ok' | null
  /** Days until expiry (negative = lapsed); null when no record. */
  daysUntil: number | null
  /** Open renewal submission for this doc, or null. Read from
   *  doc201_renewal_submissions (NOT pending_renewal_id off records — that
   *  misses LESC and first-time stubs). Pending outranks rejected. */
  submission: Doc201SubmissionFact | null
}

export type ProfileFacts = {
  medical: MedicalDocStatus
  /** Per-document 201 rows for the Overview card (guards only in practice —
   *  non-guards simply have no records and the card doesn't render). */
  doc201: Doc201FactRow[]
  /** Most recent `uniform_releases.issued_at`, or null when nothing is issued. */
  uniformIssuedAt: string | null
  uniformCount: number
  /** Latest `employee_appraisals.overall_rating` + the period it covers. */
  appraisalRating: number | null
  appraisalPeriodEnd: string | null
  appraisalCount: number
}

export const EMPTY_MEDICAL: MedicalDocStatus = {
  state: 'none',
  summary: 'No records on file',
  onFile: 0,
}

export const EMPTY_PROFILE_FACTS: ProfileFacts = {
  medical: EMPTY_MEDICAL,
  doc201: [],
  uniformIssuedAt: null,
  uniformCount: 0,
  appraisalRating: null,
  appraisalPeriodEnd: null,
  appraisalCount: 0,
}

/**
 * Collapse this guard's APE + Chest-PA records into a single verdict.
 *
 * Reuses `buildGuardDoc201Summary` (the same bucketing the quick-file callout
 * and the roster chips use) so the profile can't drift from the rest of the 201
 * program on what counts as expired vs expiring, or on skipping docs whose
 * renewal is already filed and awaiting verification.
 *
 * Worst state wins: an expired doc outranks an expiring one, because the row is
 * a chase signal, not a summary.
 */
export function summarizeMedical(records: GuardDoc201Record[], today: string): MedicalDocStatus {
  if (records.length === 0) return EMPTY_MEDICAL

  const { expired, expiring } = buildGuardDoc201Summary(records, today)
  if (expired.length > 0) {
    return {
      state: 'expired',
      summary: expired.map((l) => `${l.label} ${l.detail}`).join(' · '),
      onFile: records.length,
    }
  }
  if (expiring.length > 0) {
    return {
      state: 'expiring',
      summary: expiring.map((l) => `${l.label} ${l.detail}`).join(' · '),
      onFile: records.length,
    }
  }
  // Everything either reads 'ok' or has a renewal already in flight. Name the
  // docs rather than saying a bare "Valid" — with only one of the two on file,
  // "Valid" alone would overstate the clearance.
  const names = records.map((r) => DOC201_GRID_SHORT_LABELS[r.docKey]).join(', ')
  return { state: 'ok', summary: `Valid — ${names}`, onFile: records.length }
}

/**
 * Collapse this guard's renewal submissions to at most one per doc key.
 * Pending outranks rejected (a rejected-then-refiled doc shows the live
 * pending submission); among rejected, the latest decidedAt wins. Statuses
 * other than pending/rejected are ignored (the reader shouldn't return them,
 * but the rule is enforced here so the card can't regress if it ever does).
 */
export function collapseDoc201Submissions(
  subs: Doc201PendingSubmission[],
  today: string,
): Map<Doc201GridKey, Doc201SubmissionFact> {
  const byKey = new Map<Doc201GridKey, Doc201PendingSubmission>()
  for (const s of subs) {
    if (s.status !== 'pending' && s.status !== 'rejected') continue
    const prev = byKey.get(s.docKey)
    if (!prev) { byKey.set(s.docKey, s); continue }
    if (prev.status === 'pending') continue
    if (s.status === 'pending' || (s.decidedAt ?? '') > (prev.decidedAt ?? '')) byKey.set(s.docKey, s)
  }
  const out = new Map<Doc201GridKey, Doc201SubmissionFact>()
  for (const [key, s] of byKey) {
    out.set(key, {
      status: s.status as 'pending' | 'rejected',
      submittedAt: s.submittedAt,
      daysWaiting: Math.max(0, diffDaysPHT(phtDateOf(s.submittedAt), today)),
      proposedExpiry: s.proposedExpiry,
      rejectedReason: s.rejectedReason,
      decidedAt: s.decidedAt ?? null,
      decidedByName: s.decidedByName ?? null,
      daysSinceDecided: s.decidedAt
        ? Math.max(0, diffDaysPHT(phtDateOf(s.decidedAt), today))
        : null,
      selfSubmitted: s.selfSubmitted ?? false,
    })
  }
  return out
}
