// lib/sa-payroll/corrections/reviewer-change.ts
// CLIENT-SAFE (pure). "Approved with a different time" in one place: the text the SA reads, the "is this a real change" test the reviewer
// form, the server action and the RPC wrapper all share, and the reading of the reviewer's Manila-local time input.
// Precision is the millisecond (the precision the SQL function and the fingerprint compare at), so the same instant spelled with a Z, an
// +08:00 offset or microseconds is never a "change".
import { formatShortDatePHT, isoToPhtLocal, phtDateOf, phtLocalToIso } from '@/lib/datetime/pht'
import { REQUEST_INPUT_ERRORS } from './request-messages'

const ms = (iso: string): number => Math.floor(Date.parse(iso))

/** True only when both instants exist and differ by at least one millisecond. */
export function isReviewerChange(row: { proposedAt: string | null; reviewerProposedAt: string | null }): boolean {
  if (!row.proposedAt || !row.reviewerProposedAt) return false
  const a = ms(row.reviewerProposedAt)
  const b = ms(row.proposedAt)
  return Number.isFinite(a) && Number.isFinite(b) && a !== b
}

/** 24h HH:MM in Manila. Built from isoToPhtLocal ("YYYY-MM-DDTHH:mm"), not Intl: hour12:false can print 24:15 for 00:15. */
const hhmm = (iso: string): string => isoToPhtLocal(iso).slice(11, 16)
const shown = (iso: string, withDay: boolean): string => (withDay ? `${formatShortDatePHT(phtDateOf(iso))}, ${hhmm(iso)}` : hhmm(iso))

/**
 * "Approved with change: 19:30 (you asked 20:00)" - the day is added to BOTH sides only when the Manila days differ.
 * null when there is no real change or either instant is missing (callers then print nothing). The reviewer's note is the caller's to append.
 */
export function formatReviewerChange(row: { proposedAt: string | null; reviewerProposedAt: string | null }): string | null {
  const asked = row.proposedAt
  const set = row.reviewerProposedAt
  if (!asked || !set || !isReviewerChange({ proposedAt: asked, reviewerProposedAt: set })) return null   // untimed kinds have no proposedAt: nothing to compare
  const withDay = phtDateOf(set) !== phtDateOf(asked)
  return `Approved with change: ${shown(set, withDay)} (you asked ${shown(asked, withDay)})`
}

export type ReviewerTime = { ok: true; reviewerProposedAt: string | null } | { ok: false; error: string }

/**
 * The server's reading of the reviewer form's time field (a Manila wall clock, "YYYY-MM-DDTHH:mm"). Absent / empty -> no adjustment.
 * The SAME instant the SA asked for (ms) -> no adjustment either, so re-typing the original time keeps the note optional and takes the plain
 * path. A kind with no time (proposed_at null: trash, day-off) refuses any time. Fixed strings only (Rule S); the input is never echoed.
 */
export function resolveReviewerTime(row: { proposed_at: string | null }, local: unknown): ReviewerTime {
  if (local === undefined || local === null || local === '') return { ok: true, reviewerProposedAt: null }
  if (typeof local !== 'string') return { ok: false, error: REQUEST_INPUT_ERRORS.timeInvalid }
  if (!row.proposed_at) return { ok: false, error: REQUEST_INPUT_ERRORS.timeNotAllowed }
  const iso = phtLocalToIso(local)
  if (iso === null) return { ok: false, error: REQUEST_INPUT_ERRORS.timeInvalid }
  return { ok: true, reviewerProposedAt: ms(iso) === ms(row.proposed_at) ? null : iso }
}
