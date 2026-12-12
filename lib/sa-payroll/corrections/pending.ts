// lib/sa-payroll/corrections/pending.ts  (SERVER-ONLY: reads sa_soundoff_corrections / employees)
//
// The strict readers behind every "a request is waiting" indicator, plus THE one "SA-filed" predicate.
//
// A failed read is UNKNOWN, never zero: every reader returns { ok: false } on any error or throw, and callers render an explicit
// "couldn't check" instead of an empty / clean state. Lists are paged with fetchAllRows (unique `id` tie-break) and id filters are
// chunked (50 per request) via selectAllInChunks, so nothing is dropped at PostgREST's 1,000-row ceiling or its URL limit.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { chunkIds, selectAllInChunks } from '@/lib/supabase/chunked-in'
import { loadOwnEmployeeIds } from '@/lib/sa-payroll/own-employees'
import { MY_REQUESTS_DAYS, type MyRequestListRow, type PendingRequest, type RequestRow } from './request-state'
import type { CorrectionKind } from './types'

const TABLE = 'sa_soundoff_corrections'

type PendingDb = { id: string; sa_id: string; soundoff_id: string; kind: CorrectionKind; requested_at: string; target_snapshot: unknown }
type MineDb = {
  id: string; soundoff_id: string; kind: CorrectionKind; status: 'requested' | 'rejected'
  requested_at: string; decided_at: string | null; decision_note: string | null
}
type WindowDb = {
  id: string; soundoff_id: string; kind: CorrectionKind; status: MyRequestListRow['status']
  requested_at: string; proposed_at: string | null; reviewer_proposed_at: string | null
  decided_at: string | null; decision_note: string | null; target_snapshot: unknown
}

/** Every waiting (status = requested) request, all SAs. Pass the service-role client AFTER an admin gate. */
export async function loadPendingRequests(admin: SupabaseClient): Promise<{ ok: true; items: PendingRequest[] } | { ok: false }> {
  try {
    const rows = await fetchAllRows<PendingDb>(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      () => (admin as any).from(TABLE).select('id, sa_id, soundoff_id, kind, requested_at, target_snapshot').eq('status', 'requested'),
    )
    return {
      ok: true,
      items: rows.map((r) => {
        const at = (r.target_snapshot as { submitted_at?: unknown } | null)?.submitted_at
        return { id: r.id, saId: r.sa_id, soundoffId: r.soundoff_id, kind: r.kind, requestedAt: r.requested_at, targetAt: typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : null }
      }),
    }
  } catch (error) {
    console.error('[sa-payroll/corrections] pending requests read failed', { error })
    return { ok: false }
  }
}

/** Ids only of every waiting (status = requested) request: the LIGHT read behind the Corrections page's self-refresh poll. Strict like its siblings (a failure is { ok: false }, never an empty list). Pass the service-role client AFTER an admin gate. */
export async function loadWaitingIds(admin: SupabaseClient): Promise<{ ok: true; ids: string[] } | { ok: false }> {
  try {
    const rows = await fetchAllRows<{ id: string }>(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      () => (admin as any).from(TABLE).select('id').eq('status', 'requested'),
    )
    return { ok: true, ids: rows.map((r) => r.id).sort() }
  } catch (error) {
    console.error('[sa-payroll/corrections] waiting ids read failed', { error })
    return { ok: false }
  }
}

/** This SA's waiting + rejected requests for the given sound-offs (the SA page's per-duty state). Pass the SA's session client. */
export async function loadMyRequestRows(
  session: SupabaseClient, saId: string, soundoffIds: string[],
): Promise<{ ok: true; rows: RequestRow[] } | { ok: false }> {
  try {
    const rows = await selectAllInChunks<MineDb>(
      [...new Set(soundoffIds)],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (session as any).from(TABLE)
        .select('id, soundoff_id, kind, status, requested_at, decided_at, decision_note')
        .eq('sa_id', saId).in('status', ['requested', 'rejected']).in('soundoff_id', chunk),
    )
    return {
      ok: true,
      rows: rows.map((r) => ({
        id: r.id, soundoffId: r.soundoff_id, kind: r.kind, status: r.status,
        requestedAt: r.requested_at, decidedAt: r.decided_at, decisionNote: r.decision_note,
      })),
    }
  } catch (error) {
    console.error('[sa-payroll/corrections] my requests read failed', { error })
    return { ok: false }
  }
}

/**
 * This SA's own corrections filed in the last `days` PHT days (default 60), ALL statuses, newest first: the SA page's "My requests" list.
 * Pass the SA's SESSION client (RLS, so a linked login sees its SA's rows exactly as loadMyRequestRows does). `today` is the caller's PHT date
 * (getRequestTodayPHT()): this module is reachable from pages, so it never reads the clock itself. The window starts at PHT MIDNIGHT of
 * the first day (phtDayBoundsUtc), not at UTC midnight. A failed read is { ok: false }, never an empty list.
 */
export async function loadMyRequestsWindow(
  session: SupabaseClient, saId: string, today: string, days: number = MY_REQUESTS_DAYS,
): Promise<{ ok: true; rows: MyRequestListRow[] } | { ok: false }> {
  try {
    const { gteUtc } = phtDayBoundsUtc(addDaysPHT(today, -(days - 1)))
    const rows = await fetchAllRows<WindowDb>(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      () => (session as any).from(TABLE)
        .select('id, soundoff_id, kind, status, requested_at, proposed_at, reviewer_proposed_at, decided_at, decision_note, target_snapshot')
        .eq('sa_id', saId).gte('requested_at', gteUtc).order('requested_at', { ascending: false }),
    )
    return {
      ok: true,
      rows: rows.map((r) => {
        const at = (r.target_snapshot as { submitted_at?: unknown } | null)?.submitted_at
        return {
          id: r.id, soundoffId: r.soundoff_id, kind: r.kind, status: r.status, requestedAt: r.requested_at,
          proposedAt: r.proposed_at, reviewerProposedAt: r.reviewer_proposed_at, decidedAt: r.decided_at, decisionNote: r.decision_note,
          targetAt: typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : null,
        }
      }),
    }
  } catch (error) {
    console.error('[sa-payroll/corrections] my requests window read failed', { error })
    return { ok: false }
  }
}

/**
 * THE one "SA-filed" predicate: the requester is one of the SA's own logins, i.e. the employee ids the requester's login IS
 * (primary user_id AND every linked_user_ids alias, via loadOwnEmployeeIds) include the request's sa_id. There is no second
 * definition. A failed lookup is { ok: false } (fail closed): callers must refuse / hide, never treat it as "an admin filed it".
 */
export async function requestedByOwnLogin(
  admin: SupabaseClient, a: { requestedBy: string; saId: string },
): Promise<{ ok: true; filed: boolean } | { ok: false }> {
  if (!a.requestedBy?.trim()) return { ok: false } // a blank requester would match nothing and look like "not SA-filed"
  try {
    const own = await loadOwnEmployeeIds(admin, a.requestedBy)
    if (!own.ok) return { ok: false }
    return { ok: true, filed: own.ids.has(a.saId) }
  } catch (error) {
    console.error('[sa-payroll/corrections] requester lookup failed', { error })
    return { ok: false }
  }
}

const LOOKUP_BATCH = 10

/** The same predicate for a list: ONE lookup per distinct requester (a few concurrently), and one failed lookup fails the whole batch. */
export async function requestedByOwnLoginFlags(
  admin: SupabaseClient, rows: { id: string; requestedBy: string; saId: string }[],
): Promise<{ ok: true; byId: Record<string, boolean> } | { ok: false }> {
  if (rows.some((r) => !r.requestedBy?.trim())) return { ok: false }
  const requesters = [...new Set(rows.map((r) => r.requestedBy))]
  const idsByRequester = new Map<string, Set<string>>()
  for (const batch of chunkIds(requesters, LOOKUP_BATCH)) {
    const results = await Promise.all(batch.map(async (requestedBy) => {
      try {
        return { requestedBy, own: await loadOwnEmployeeIds(admin, requestedBy) }
      } catch (error) {
        console.error('[sa-payroll/corrections] requester lookup failed', { error })
        return { requestedBy, own: { ok: false } as const }
      }
    }))
    for (const { requestedBy, own } of results) {
      if (!own.ok) return { ok: false }
      idsByRequester.set(requestedBy, own.ids)
    }
  }
  const byId: Record<string, boolean> = {}
  for (const r of rows) byId[r.id] = idsByRequester.get(r.requestedBy)?.has(r.saId) ?? false
  return { ok: true, byId }
}
