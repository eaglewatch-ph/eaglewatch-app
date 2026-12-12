// lib/detachments/status-change.ts
//
// Server-side wrappers for the three status RPCs (migration 20261007140000). Called from server actions with the
// caller's RLS client — the DB trigger enforces who may change what; these only shape args/results and map errors.
import type { DetachmentStatus } from '@/types/master-lists'
import { TERMINATION_COPY, mapTerminationDbError, reopenRpcArgs, type ReopenChoice } from './termination'

type RpcClient = {
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { code?: string | null; message?: string | null } | null }>
}
const first = <T>(data: unknown): T | undefined => (Array.isArray(data) ? (data[0] as T) : (data as T | undefined))

export async function setDetachmentStatus(
  supabase: RpcClient,
  args: { ids: string[]; status: DetachmentStatus; endDate?: string | null; reopen?: ReopenChoice | null; expectedStatus?: string | null },
): Promise<{ ok: true; batchId: string; changed: number; unchanged: number; stale: number } | { ok: false; error: string }> {
  const { data, error } = await supabase.rpc('set_detachment_status', {
    p_ids: args.ids, p_status: args.status, p_end_date: args.endDate ?? null,
    ...reopenRpcArgs(args.reopen), p_expected_status: args.expectedStatus ?? null,
  })
  if (error) return { ok: false, error: mapTerminationDbError(error) }
  const row = first<{ batch_id: string; changed: number; unchanged: number; stale: number }>(data)
  if (!row) return { ok: false, error: TERMINATION_COPY.generic }
  return { ok: true, batchId: row.batch_id, changed: row.changed, unchanged: row.unchanged, stale: row.stale }
}

export async function saveDetachmentLifecycle(
  supabase: RpcClient,
  args: {
    id: string; status: DetachmentStatus; startDate: string | null; endDate: string | null; reopen?: ReopenChoice | null
    expected: { status: string; startDate: string | null; endDate: string | null }
  },
): Promise<{ ok: true; batchId: string | null; outcome: 'saved' | 'unchanged' | 'stale' } | { ok: false; error: string }> {
  const { data, error } = await supabase.rpc('save_detachment_lifecycle', {
    p_id: args.id, p_status: args.status, p_start_date: args.startDate, p_end_date: args.endDate,
    ...reopenRpcArgs(args.reopen),
    p_expected_status: args.expected.status, p_expected_start_date: args.expected.startDate, p_expected_end_date: args.expected.endDate,
  })
  if (error) return { ok: false, error: mapTerminationDbError(error) }
  const row = first<{ batch_id: string | null; outcome: 'saved' | 'unchanged' | 'stale' }>(data)
  if (!row) return { ok: false, error: TERMINATION_COPY.generic }
  return { ok: true, batchId: row.batch_id, outcome: row.outcome }
}

export type UndoRow = { detachmentId: string; restored: boolean; reason: string | null }

/** The RPC returns ONE row (counts + jsonb details) so PostgREST's 1,000-row cap can never truncate a 2,000-store undo. */
export async function undoDetachmentStatusBatch(
  supabase: RpcClient, batchId: string,
): Promise<{ ok: true; restored: number; skipped: number; rows: UndoRow[] } | { ok: false; error: string }> {
  const { data, error } = await supabase.rpc('undo_detachment_status_batch', { p_batch_id: batchId })
  if (error) return { ok: false, error: mapTerminationDbError(error) }
  const row = first<{ restored: number; skipped: number; details: { detachment_id: string; restored: boolean; reason: string | null }[] | null }>(data)
  if (!row) return { ok: false, error: TERMINATION_COPY.generic }
  const rows = (row.details ?? []).map((r) => ({ detachmentId: r.detachment_id, restored: r.restored, reason: r.reason }))
  return { ok: true, restored: row.restored, skipped: row.skipped, rows }
}

const stores = (n: number) => `${n} store${n === 1 ? '' : 's'}`

// The undo RPC's skip reasons (supabase/migrations/20261007140000_detachment_termination_guard.sql,
// undo_detachment_status_batch), grouped into the plain words a user sees. Order = order shown.
export type SkipKind = 'changed' | 'hidden' | 'first-date' | 'other'
const SKIP_PHRASE: Record<SkipKind, string> = {
  changed: 'changed since',
  hidden: 'no longer visible to you',
  'first-date': "a first termination date can't be undone",
  other: "couldn't be restored",
}
const SKIP_ORDER: SkipKind[] = ['changed', 'hidden', 'first-date', 'other']

function skipKind(reason: string | null): SkipKind {
  switch (reason) {
    // Something moved after the change being undone: the store was edited again, deleted, or its start date
    // now falls after the termination date being put back.
    case 'changed since':
    case 'store no longer exists':
    case 'start date now after that termination date':
      return 'changed'
    case 'not visible': return 'hidden'
    case "a first termination date can't be undone — correct it instead": return 'first-date'
    default: return 'other'
  }
}

/** Why the not-restored rows were skipped, as codes (callers branch on these, never on the display phrase). */
export function undoSkipKinds(rows: UndoRow[] | undefined): Set<SkipKind> {
  return new Set((rows ?? []).filter((r) => !r.restored).map((r) => skipKind(r.reason)))
}

/** Plain-words phrase for why stores were skipped, e.g. "changed since or no longer visible to you". Null when the
 *  details name no skipped store (callers then fall back to "changed since", the only reason that used to exist). */
export function describeUndoSkips(rows: UndoRow[] | undefined): string | null {
  const kinds = undoSkipKinds(rows)
  if (kinds.size === 0) return null
  const phrases = SKIP_ORDER.filter((k) => kinds.has(k)).map((k) => SKIP_PHRASE[k])
  return phrases.length === 1 ? phrases[0] : `${phrases.slice(0, -1).join(', ')} or ${phrases[phrases.length - 1]}`
}

/** Counts come from the SQL aggregate, never from counting the details array; the details (optional) only word WHY. */
export function summarizeUndo(
  { restored, skipped, rows }: { restored: number; skipped: number; rows?: UndoRow[] },
): { restored: number; skipped: number; message: string } {
  const why = describeUndoSkips(rows) ?? SKIP_PHRASE.changed
  const onlyChanged = why === SKIP_PHRASE.changed
  const message = restored === 0
    ? onlyChanged
      ? `Nothing was undone — the ${skipped === 1 ? 'store' : 'stores'} changed since.`
      : `Nothing was undone — ${skipped} skipped (${why}).`
    : skipped === 0
      ? `Undone — ${stores(restored)} restored.`
      : `${stores(restored)} restored, ${skipped} skipped (${why}).`
  return { restored, skipped, message }
}
