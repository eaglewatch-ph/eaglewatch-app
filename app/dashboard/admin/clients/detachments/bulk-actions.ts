'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { resolveDetachmentRows } from './bulk-resolve'
import { parseDetachmentFilter } from '@/lib/detachments/filter'
import { todayPHT } from '@/lib/datetime/pht'
import { selectInChunks, selectAllInChunks } from '@/lib/supabase/chunked-in'
import { setDetachmentStatus, undoDetachmentStatusBatch, summarizeUndo } from '@/lib/detachments/status-change'
import { TERMINATION_COPY, validateTerminationDate, makeStatusUndoToken, parseStatusUndoToken, type ReopenChoice } from '@/lib/detachments/termination'
import type { BulkSelection, BulkResult, SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import type { DetachmentStatus } from '@/types/master-lists'

const VALID_STATUSES: DetachmentStatus[] = ['operational', 'single_post', 'terminated']
const BULK_CAP = 2000
const SELECTION_READ_FAILED = 'Could not read the selection. Try again.'

/** ids-mode = explicit picks; filter-mode = re-resolved from the filter, minus excludedIds. */
async function resolveSelectionIds(selection: BulkSelection): Promise<string[]> {
  if (selection.mode === 'ids') return selection.ids
  const rows = await resolveDetachmentRows(await createClient(), parseDetachmentFilter(selection.filter))
  const excluded = new Set(selection.excludedIds)
  return rows.map((r) => r.id).filter((id) => !excluded.has(id))
}

/**
 * Server re-count for the bulk-confirm dialog (commit-time). Gated like its
 * sibling `bulkUpdateDetachmentStatus` below — this had NO gate at all, and
 * `detachments` RLS is `USING (true)`, so any signed-in guard could call it
 * directly and get an exact count for any filter, including the
 * `understaffed` / `no_supervisor` presets: a live readout of which sites
 * are short-staffed or unsupervised right now, with no session restriction.
 * Throws (rather than a discriminated result) to match this function's
 * existing `Promise<number>` signature — the caller (BulkFilterConfirmDialog)
 * fails closed on a rejection (Confirm blocked, Retry offered).
 */
export async function recountDetachmentFilter(filter: SerializedFilter): Promise<number> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  const rows = await resolveDetachmentRows(await createClient(), parseDetachmentFilter(filter))
  return rows.length
}

/**
 * Commit-time count of the REAL selection for the bulk dialogs: the same resolver the write uses
 * (`resolveSelectionIds`), so an exclusion that no longer matches the filter is never subtracted from a server
 * count that already omits it (which could drop 26 to 25 and skip the typed gate, or reach 0 and block a valid
 * batch). Gated exactly like `recountDetachmentFilter`; throws on denial — the shell's confirm dialog and the
 * consumer bulk dialogs all fail closed (Confirm/Apply blocked, Retry offered).
 */
export async function recountDetachmentSelection(selection: BulkSelection): Promise<number> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  return (await resolveSelectionIds(selection)).length
}

/**
 * Bulk set status on a selection (ids-mode = explicit picks; filter-mode =
 * re-resolved from the filter, minus excludedIds). One RPC call (history is
 * written by the DB, keyed by a batch id) + one batched audit row. The undo
 * token names that batch (replayed by undoDetachmentStatusChange). Gated by
 * requireSectionEdit('clients').
 */
export async function bulkUpdateDetachmentStatus(
  targetStatus: DetachmentStatus,
  selection: BulkSelection,
  opts: { endDate?: string | null; reopen?: ReopenChoice | null } = {},
): Promise<BulkResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { ok: false, error: gate.error }
  if (!VALID_STATUSES.includes(targetStatus)) return { ok: false, error: `Invalid status: ${targetStatus}` }
  if (targetStatus === 'terminated') {
    const bad = validateTerminationDate(opts.endDate, { today: todayPHT() })
    if (bad) return { ok: false, error: bad }
  }
  let ids: string[]
  try {
    ids = await resolveSelectionIds(selection)
  } catch {
    // A failed read must never look like "nothing matched" (applied: 0) — say so.
    return { ok: false, error: SELECTION_READ_FAILED }
  }
  if (ids.length === 0) return { ok: true, applied: 0 }
  if (ids.length > BULK_CAP) return { ok: false, error: `Too many rows (${ids.length}). Refine the filter to ≤ ${BULK_CAP}.` }

  const supabase = await createClient()
  const res = await setDetachmentStatus(supabase as never, {
    ids, status: targetStatus,
    endDate: targetStatus === 'terminated' ? opts.endDate ?? null : null,
    reopen: targetStatus === 'terminated' ? null : opts.reopen ?? null,
  })
  if (!res.ok) return { ok: false, error: res.error }
  await logAuditEvent({
    action: AUDIT_ACTIONS.detachment.bulk_status,
    resourceType: 'detachment',
    // `ids` = the resolved selection (≤ BULK_CAP), so the audit row is self-contained next to batch_id.
    metadata: { target: targetStatus, count: res.changed, ids, end_date: opts.endDate ?? null, reopen: opts.reopen ?? null, batch_id: res.batchId },
  })
  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return {
    ok: true,
    applied: res.changed,
    undo: res.changed > 0
      ? { token: makeStatusUndoToken(res.batchId), label: `Undo status change for ${res.changed} detachment${res.changed === 1 ? '' : 's'}` }
      : undefined,
  }
}

/** Undo for the status pill, row menu and bulk bar: replays the batch from the DB-written history. */
export async function undoDetachmentStatusChange(
  token: string,
): Promise<{ ok: true; restored: number; skipped: number; message: string } | { ok: false; error: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { ok: false, error: gate.error }
  const batchId = parseStatusUndoToken(token)
  if (!batchId) return { ok: false, error: TERMINATION_COPY.undoExpired }
  const supabase = await createClient()
  const res = await undoDetachmentStatusBatch(supabase as never, batchId)
  if (!res.ok) return res
  const s = summarizeUndo(res)
  await logAuditEvent({
    action: AUDIT_ACTIONS.detachment.bulk_status_undo,
    resourceType: 'detachment',
    metadata: { batch_id: batchId, restored: s.restored, skipped: s.skipped },
  })
  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true, ...s }
}

/** How many stores in the selection are terminated WITH a date (they need the mistake/reopened choice). */
export async function countDatedTerminated(selection: BulkSelection): Promise<number> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  if (selection.mode === 'filter') {
    const excluded = new Set(selection.excludedIds)
    const rows = await resolveDetachmentRows(await createClient(), parseDetachmentFilter(selection.filter))
    return rows.filter((r) => !excluded.has(r.id) && r.status === 'terminated' && r.end_date).length
  }
  const supabase = await createClient()
  const rows = await selectAllInChunks<{ id: string; status: string; end_date: string | null }>(
    selection.ids,
    (chunk) => (supabase as any).from('detachments').select('id, status, end_date').in('id', chunk), // eslint-disable-line @typescript-eslint/no-explicit-any
    { tiebreak: 'id' },
  )
  return rows.filter((r) => r.status === 'terminated' && r.end_date).length
}

/**
 * Bulk set (or clear, minYears=null) min_years_experience on a selection.
 * Mirrors bulkUpdateDetachmentStatus's shape (same gate, same selection
 * resolution, same 2000-row cap, same undo-token contract) but there is no
 * `set_detachment_status`-style RPC for this column, so the before-map +
 * update are a chunked SELECT-then-UPDATE (≤50 ids per statement) instead of
 * one atomic RPC call. The undo token is a self-describing envelope
 * (`{__kind:'min_years', before}`) so the single shared `onUndo` handler in
 * DetachmentsClient can tell it apart from a bulk-status undo token (a bare
 * `Record<id,status>`) without touching the status engine's token shape.
 */
export async function bulkSetDetachmentMinYears(
  minYears: number | null,
  selection: BulkSelection,
): Promise<BulkResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { ok: false, error: gate.error }
  if (minYears !== null && (!Number.isFinite(minYears) || minYears < 0)) {
    return { ok: false, error: 'Min. years experience must be a non-negative number.' }
  }

  let ids: string[]
  try {
    ids = await resolveSelectionIds(selection)
  } catch {
    // A failed read must never look like "nothing matched" (applied: 0) — say so.
    return { ok: false, error: SELECTION_READ_FAILED }
  }
  if (ids.length === 0) return { ok: true, applied: 0 }
  if (ids.length > BULK_CAP) {
    return { ok: false, error: `Too many rows (${ids.length}). Refine the filter to ≤ ${BULK_CAP}.` }
  }

  const supabase = await createClient()

  // Before-map for undo — read in parallel chunks (≤50 ids/statement, Vercel
  // URL-length limit — see CLAUDE.md) via the shared selectInChunks helper.
  // Only rows whose current value actually differs from the target are
  // recorded/updated (set_detachment_status is change-based too, via the
  // trigger that writes history only when the status changes).
  const beforeRows = await selectInChunks<{ id: string; min_years_experience: number | null }>(
    ids,
    (chunk) => (supabase as any) // eslint-disable-line @typescript-eslint/no-explicit-any
      .from('detachments')
      .select('id, min_years_experience')
      .in('id', chunk),
  )
  const before: Record<string, number | null> = {}
  for (const r of beforeRows) {
    if (r.min_years_experience !== minYears) before[r.id] = r.min_years_experience
  }

  const changedIds = Object.keys(before)
  if (changedIds.length === 0) return { ok: true, applied: 0 }

  // Read back the rows the UPDATE actually touched (not just the ones we
  // targeted pre-update) — a concurrent delete or a future BEFORE-UPDATE
  // trigger/RLS predicate could silently no-op a subset. `applied` and the
  // undo before-map are derived from this read-back, not from `changedIds`.
  const updatedIds = new Set<string>()
  for (let i = 0; i < changedIds.length; i += 50) {
    const chunk = changedIds.slice(i, i + 50)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any)
      .from('detachments')
      .update({ min_years_experience: minYears })
      .in('id', chunk)
      .select('id')
    if (error) return { ok: false, error: error.message }
    for (const r of (data ?? []) as { id: string }[]) updatedIds.add(r.id)
  }

  for (const id of changedIds) {
    if (!updatedIds.has(id)) delete before[id]
  }
  const applied = updatedIds.size

  await logAuditEvent({
    action: AUDIT_ACTIONS.detachment.bulk_min_years,
    resourceType: 'detachment',
    metadata: { target: minYears, count: applied, ids: Object.keys(before) },
  })

  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return {
    ok: true,
    applied,
    undo: applied > 0
      ? {
          token: JSON.stringify({ __kind: 'min_years', before }),
          label: `Undo min. experience change for ${applied} detachment${applied === 1 ? '' : 's'}`,
        }
      : undefined,
  }
}

/**
 * Replay the before-map captured by a bulk min-years change. Token is the
 * `{__kind:'min_years', before}` envelope produced above (travels in the
 * server-action POST body — safe, not a URL).
 */
export async function undoBulkSetDetachmentMinYears(token: string): Promise<{ ok: boolean; error?: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { ok: false, error: gate.error }

  let before: Record<string, number | null>
  try {
    const parsed = JSON.parse(token) as { __kind?: string; before?: Record<string, number | null> }
    if (parsed.__kind !== 'min_years' || !parsed.before) return { ok: false, error: 'Invalid undo token' }
    before = parsed.before
  } catch {
    return { ok: false, error: 'Invalid undo token' }
  }

  const supabase = await createClient()
  // Group by prior value so we issue one UPDATE per distinct value (chunked
  // at ≤50 ids).
  const byValue = new Map<string, string[]>()
  for (const [id, val] of Object.entries(before)) {
    const key = val === null ? 'null' : String(val)
    if (!byValue.has(key)) byValue.set(key, [])
    byValue.get(key)!.push(id)
  }

  for (const [key, ids] of byValue) {
    const val = key === 'null' ? null : Number(key)
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error } = await (supabase as any)
        .from('detachments')
        .update({ min_years_experience: val })
        .in('id', chunk)
      if (error) return { ok: false, error: error.message }
    }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.detachment.bulk_min_years_undo,
    resourceType: 'detachment',
    metadata: { count: Object.keys(before).length },
  })

  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true }
}
