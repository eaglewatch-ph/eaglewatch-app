// lib/movements/links.ts
//
// Shared lookups linking a guard to their Request-Back-To-Duty (RBTD)
// movement(s). Used by the AWOL-notices cross-links and (single-guard form)
// by submitMovement's re-file guard. Chunk-safe per the URL-length rule.

import { selectInChunksStrict } from '@/lib/supabase/chunked-in'

/** A guard has at most ONE open RBTD at a time (re-filing is blocked while one
 *  of these statuses exists). needs_review is a possible duplicate waiting for review: it counts as open (owner 2026-11-29).
 *  MIRROR of the WHERE list of the unique index gmr_one_open_rbtd_per_guard (supabase/migrations/20270115100300_gm_one_open_rbtd_per_guard.sql):
 *  change both together (links.test.ts pins them to each other). */
export const OPEN_RBTD_STATUSES = ['pending', 'needs_review', 'flagged', 'approved_back_to_duty'] as const

/** The database rule behind OPEN_RBTD_STATUSES: a second open request for a guard fails with 23505 naming this index. */
export const ONE_OPEN_RBTD_INDEX = 'gmr_one_open_rbtd_per_guard'

/** True for the 23505 that names ONE_OPEN_RBTD_INDEX (any other unique violation stays a different problem). */
export function isOneOpenRbtdViolation(err: { code?: unknown; message?: unknown; details?: unknown } | null | undefined): boolean {
  if (!err || err.code !== '23505') return false
  const hay = `${typeof err.message === 'string' ? err.message : ''}\n${typeof err.details === 'string' ? err.details : ''}`
  return hay.includes(ONE_OPEN_RBTD_INDEX)
}

export type RbtdRef = { id: string; reviewStatus: string }

/** The single open RBTD for a guard (rbtd null = none). FAILS CLOSED: a read error is { ok: false }, never "none". Mirrors the re-file
 *  guard query in submit.ts. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getPendingRbtdForGuard(client: any, guardId: string): Promise<{ ok: true; rbtd: RbtdRef | null } | { ok: false }> {
  if (!guardId) return { ok: true, rbtd: null }
  const { data, error } = await client
    .from('guard_movement_reports')
    .select('id, review_status')
    .eq('movement_type', 'request_back_to_duty')
    .in('review_status', OPEN_RBTD_STATUSES as unknown as string[])
    .eq('guard_id', guardId)
    .limit(1)
    .maybeSingle()
  if (error) return { ok: false }
  return { ok: true, rbtd: data ? { id: data.id, reviewStatus: data.review_status } : null }
}

/** Map of guardId → open RBTD, for a list of guards (batch, chunk-safe). THROWS when a read fails: an empty map would show an open request as none. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getPendingRbtdsForGuards(client: any, guardIds: string[]): Promise<Map<string, RbtdRef>> {
  const map = new Map<string, RbtdRef>()
  const ids = Array.from(new Set(guardIds.filter(Boolean)))
  if (ids.length === 0) return map
  const rows = await selectInChunksStrict<{ id: string; guard_id: string; review_status: string }>(
    ids,
    (chunk) => client
      .from('guard_movement_reports')
      .select('id, guard_id, review_status')
      .eq('movement_type', 'request_back_to_duty')
      .in('review_status', OPEN_RBTD_STATUSES as unknown as string[])
      .in('guard_id', chunk),
  )
  for (const r of rows) {
    if (r.guard_id && !map.has(r.guard_id)) map.set(r.guard_id, { id: r.id, reviewStatus: r.review_status })
  }
  return map
}

/** Map of guardId → most-recent RBTD of ANY status (for resolved-case history
 *  links). Rows arrive newest-first per chunk; first-seen wins. THROWS when a read fails: an empty map would drop the request link from a closed case. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getLatestRbtdsForGuards(client: any, guardIds: string[]): Promise<Map<string, RbtdRef>> {
  const map = new Map<string, RbtdRef>()
  const ids = Array.from(new Set(guardIds.filter(Boolean)))
  if (ids.length === 0) return map
  const rows = await selectInChunksStrict<{ id: string; guard_id: string; review_status: string; effective_date: string | null }>(
    ids,
    (chunk) => client
      .from('guard_movement_reports')
      .select('id, guard_id, review_status, effective_date')
      .eq('movement_type', 'request_back_to_duty')
      .in('guard_id', chunk)
      .order('effective_date', { ascending: false }),
  )
  for (const r of rows) {
    if (r.guard_id && !map.has(r.guard_id)) map.set(r.guard_id, { id: r.id, reviewStatus: r.review_status })
  }
  return map
}

/** Short, plain-language pill label for an RBTD given its review_status —
 *  tells the admin what the request is actually WAITING on, not just the raw
 *  status key. `back_to_duty` means the AO has redeployed the guard. */
export function rbtdStatusShortLabel(reviewStatus: string): string {
  switch (reviewStatus) {
    case 'pending':                return 'RBTD — awaiting approval'
    case 'needs_review':           return 'RBTD — possible duplicate, awaiting review'
    case 'flagged':                return 'RBTD flagged — awaiting approval'
    case 'approved_back_to_duty':  return 'RBTD approved — awaiting AO'
    case 'back_to_duty':           return 'RBTD — returned to duty'
    default:                       return `RBTD (${reviewStatus.replace(/_/g, ' ')})`
  }
}
