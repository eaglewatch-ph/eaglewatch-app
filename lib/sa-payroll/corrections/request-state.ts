// lib/sa-payroll/corrections/request-state.ts
// CLIENT-SAFE. What the SA page and the admin pages know about waiting / declined correction requests, as pure functions over
// rows the strict readers in ./pending (server-only) fetched. No I/O and no clock: `nowMs` is passed in.

import { phtDateOf } from '@/lib/datetime/pht'
import type { CorrectionKind } from './types'

/** A declined request stays visible to the SA under its duty for this many days. */
export const DECLINED_VISIBLE_DAYS = 30
const DAY_MS = 86_400_000

export type RequestRow = {
  id: string
  soundoffId: string
  kind: CorrectionKind
  status: 'requested' | 'rejected'
  requestedAt: string
  decidedAt: string | null
  decisionNote: string | null
}

/** How far back the SA's "My requests" list reaches. */
export const MY_REQUESTS_DAYS = 60

/** One line of the SA's request list (every status). reviewerProposedAt = the time the reviewer approved INSTEAD of proposedAt (null = not changed). */
export type MyRequestListRow = {
  id: string
  soundoffId: string
  kind: CorrectionKind
  status: 'requested' | 'applied' | 'rejected' | 'cancelled' | 'reverted'
  requestedAt: string
  proposedAt: string | null
  reviewerProposedAt: string | null
  decidedAt: string | null
  decisionNote: string | null
  /** The duty's own instant when the request was filed (target_snapshot.submitted_at); null when not recorded. */
  targetAt: string | null
}

export type SoundoffRequestState =
  | { state: 'none' }
  | { state: 'pending'; correctionId: string; requestedAt: string; kind: CorrectionKind }
  | { state: 'declined'; decidedAt: string | null; note: string | null }
  // the server said the page is out of date: disables Request and Cancel and shows a reload line. why = which line:
  // 'waiting' (a request is already waiting for this sound-off) | 'decided' (the request was already decided / handled)
  | { state: 'stale'; why: 'waiting' | 'decided' }

/** One state per sound-off that has one; a sound-off with none is ABSENT (callers read `?? { state: 'none' }`). `stale` is never produced here. */
export function requestStatesBySoundoff(rows: readonly RequestRow[], nowMs: number): Record<string, SoundoffRequestState> {
  const out: Record<string, SoundoffRequestState> = {}
  const declinedMs = new Map<string, number>() // effective decision time (decidedAt ?? requestedAt) of the declined state held in out
  for (const r of rows) {
    const cur = out[r.soundoffId]
    if (r.status === 'requested') {
      out[r.soundoffId] = { state: 'pending', correctionId: r.id, requestedAt: r.requestedAt, kind: r.kind }
      continue
    }
    if (cur?.state === 'pending') continue // pending beats declined
    const decidedMs = Date.parse(r.decidedAt ?? r.requestedAt)
    if (!Number.isFinite(decidedMs) || nowMs - decidedMs > DECLINED_VISIBLE_DAYS * DAY_MS) continue
    if (cur?.state === 'declined' && (declinedMs.get(r.soundoffId) ?? -Infinity) >= decidedMs) continue // the newest decision wins
    out[r.soundoffId] = { state: 'declined', decidedAt: r.decidedAt, note: r.decisionNote }
    declinedMs.set(r.soundoffId, decidedMs)
  }
  return out
}

export type PendingRequest = {
  id: string
  saId: string
  soundoffId: string
  kind: CorrectionKind
  requestedAt: string
  /** The target sound-off's instant when the request was filed (target_snapshot.submitted_at); null when it was not recorded. */
  targetAt: string | null
}

/** Waiting requests whose TARGET falls on a PHT day inside [periodStart, periodEnd] (YYYY-MM-DD, inclusive). A row with no targetAt is in no period. */
export function pendingForPeriod(items: readonly PendingRequest[], saId: string, periodStart: string, periodEnd: string): PendingRequest[] {
  return items.filter((p) => {
    if (p.saId !== saId || !p.targetAt || !Number.isFinite(Date.parse(p.targetAt))) return false // an unreadable target is in no period (phtDateOf would throw)
    const d = phtDateOf(p.targetAt) // PHT calendar day of the target sound-off
    return d >= periodStart && d <= periodEnd
  })
}

export function pendingBySoundoff(items: readonly PendingRequest[]): Record<string, PendingRequest> {
  const out: Record<string, PendingRequest> = {}
  for (const p of items) out[p.soundoffId] = p
  return out
}

export function pendingBySa(items: readonly PendingRequest[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const p of items) out[p.saId] = (out[p.saId] ?? 0) + 1
  return out
}

/** A stable string for a states map (sorted by sound-off id): the SA page keys its provider on it so new server data resets the provider's local copy. */
export function requestStatesKey(states: Record<string, SoundoffRequestState>): string {
  return Object.keys(states).sort().map((id) => `${id}=${JSON.stringify(states[id])}`).join('|')
}
