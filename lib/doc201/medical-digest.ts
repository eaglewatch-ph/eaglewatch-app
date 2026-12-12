// lib/doc201/medical-digest.ts
//
// Pure builder for the weekly "state of the medical world" digest (APE +
// Chest PA). Recomputes world-state every run, so unlike document.expiry_digest
// there is no accumulation window and no dropped-content hazard when the email
// leg is held — holding one week simply means the next email is current.
//
// Returns null when every number is zero: nobody wants a "nothing to report"
// email every Monday.
//
// No Supabase, no React — vitest-covered.

import { DOC201_MEDICAL_KEYS, DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from './expiry'
import type { DocTypeFreshness } from './freshness'
import { basisLine } from './freshness-labels'
import type { DueByMonthBucket } from './due-by-month'

export interface MedicalDigestInput {
  /** 'YYYY-MM' */
  thisMonth: string
  nextMonth: string
  overdue: DueByMonthBucket
  dueThisMonth: DueByMonthBucket
  dueNextMonth: DueByMonthBucket
  topDetachments: { detachmentId: string | null; detachmentName: string; count: number }[]
  pendingRenewals: { total: number; selfSubmitted: number }
  /** document_type_id per medical key — powers the per-type records links. */
  typeIdByKey: Partial<Record<Doc201GridKey, string>>
  /** Per-type as-of dates for APE + Chest PA (freshnessFor(…, DOC201_MEDICAL_KEYS)).
   *  The digest states which import each number is computed from: when an
   *  export drops the medical columns, these counts are unchanged from the
   *  previous import, and a reader who assumes "this is Monday's data" would
   *  read a stalled backlog as a stable one. Empty array = say nothing. */
  medicalBasis: DocTypeFreshness[]
  /** Headline as-of date of the newest committed 201 list (YYYY-MM-DD), null before
   *  the first import. */
  newestAsOf: string | null
}

// basisLine now lives in ./freshness-labels — the clinic-batch PDF and the ICS
// download state the same provenance, and it must not drift between them.

const RECORDS = '/dashboard/admin/deployment/expiring-files?tab=records'
const OVERVIEW = '/dashboard/admin/deployment/expiring-files?tab=overview#due-by-month'
const CLINIC_PDF = '/dashboard/admin/deployment/expiring-files/clinic-batch/pdf'

const n = (v: number) => v.toLocaleString('en-PH')

/** "August" from "2026-08" — noon-anchored date-only render (lint:tz idiom). */
function monthName(month: string): string {
  return new Date(`${month}-01T12:00:00Z`).toLocaleDateString('en-PH', {
    month: 'long', timeZone: 'UTC',
  })
}

/** "Chest PA 1,191, APE 113" — biggest first, zeros omitted. */
function perTypeLine(bucket: DueByMonthBucket): string {
  return DOC201_MEDICAL_KEYS
    .map((k) => ({ k, v: bucket.perType[k] ?? 0 }))
    .filter((e) => e.v > 0)
    .sort((a, b) => b.v - a.v)
    .map((e) => `${DOC201_GRID_SHORT_LABELS[e.k]} ${n(e.v)}`)
    .join(', ')
}

export function buildMedicalDigest(
  input: MedicalDigestInput,
): { title: string; body: string } | null {
  const {
    thisMonth, nextMonth, overdue, dueThisMonth, dueNextMonth,
    topDetachments, pendingRenewals, typeIdByKey, medicalBasis, newestAsOf,
  } = input

  const nothingToSay =
    overdue.total === 0 &&
    dueThisMonth.total === 0 &&
    dueNextMonth.total === 0 &&
    topDetachments.length === 0 &&
    pendingRenewals.total === 0
  if (nothingToSay) return null

  const thisName = monthName(thisMonth)
  const nextName = monthName(nextMonth)

  const lines: string[] = []
  if (overdue.total > 0) lines.push(`Overdue: ${perTypeLine(overdue)} (${n(overdue.total)} total).`)
  if (dueThisMonth.total > 0) {
    lines.push(`Due in ${thisName}: ${perTypeLine(dueThisMonth)} (${n(dueThisMonth.total)} total).`)
  }
  if (dueNextMonth.total > 0) {
    lines.push(`Due in ${nextName}: ${perTypeLine(dueNextMonth)} (${n(dueNextMonth.total)} total).`)
  }
  if (topDetachments.length > 0) {
    lines.push(
      `Heaviest sites (overdue + due this month, by document): ` +
      topDetachments.map((d) => `${d.detachmentName} ${n(d.count)}`).join(', ') + '.',
    )
  }
  if (pendingRenewals.total > 0) {
    const self = pendingRenewals.selfSubmitted > 0
      ? ` (${n(pendingRenewals.selfSubmitted)} self-submitted by guards)`
      : ''
    lines.push(`${n(pendingRenewals.total)} medical renewal submissions awaiting review${self}.`)
  }

  // Stated before the links, after the counts — a reader who stops here has
  // still been told what the numbers are as of.
  const basis = basisLine(medicalBasis, newestAsOf)
  if (basis) lines.push(basis)

  const typeLinks = DOC201_MEDICAL_KEYS
    .map((k) => (typeIdByKey[k] ? `${DOC201_GRID_SHORT_LABELS[k]}: ${RECORDS}&type=${typeIdByKey[k]}` : null))
    .filter(Boolean)
    .join(' · ')

  lines.push(
    `Plan: ${OVERVIEW} (renewal calendar, medical view) · ` +
    `Clinic batch ${thisName}: ${CLINIC_PDF}?month=${thisMonth} · ` +
    `${nextName}: ${CLINIC_PDF}?month=${nextMonth}` +
    (typeLinks ? ` · Records — ${typeLinks}` : ''),
  )

  return {
    title: `Medical 201: ${n(overdue.total)} overdue · ${n(dueThisMonth.total)} due in ${thisName}`,
    body: lines.join(' '),
  }
}
