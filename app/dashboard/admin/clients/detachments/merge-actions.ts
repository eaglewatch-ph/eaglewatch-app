'use server'

// Super Admin "Merge into another store": the preview (what will move) and the merge itself. The work is public.merge_detachment_as
// (20270225100300): service_role only, it records the pressing admin as merged_by, refuses a non-admin-tier actor and rolls the merge back if the
// store was renamed since its name was read here (p_expected_name, the exact DB name). The app gate here is
// Super Admin only (owner decision 2026-12-15): a section admin with Clients edit access may not merge.
import { createAdminClient } from '@/lib/supabase/admin'
import { requireSuperAdminAction } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { withoutCascadeLedgers, type DeleteBlocker } from '@/lib/detachments/delete-guard'
import { failedText, maybeDoneText } from '@/lib/ui/failure-text'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'
import { isNextRedirect } from '@/lib/offline/queue-handlers'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Shown when the code is deployed a few minutes before the owner's merge applies the function. */
const MERGE_NOT_READY_TEXT = 'Merging isn’t available yet — try again in a few minutes.'
const MERGE_FAILED_TEXT = failedText('Merge')
/** 57014: the API statement timeout stopped a long merge; the transaction rolled back, so nothing changed and a retry is safe. */
const MERGE_TIMED_OUT_TEXT = 'The merge took too long and was stopped — nothing was changed. Try again in a quiet moment; if it keeps happening, ask for help.'
/** A lost reply can follow a merge that committed: the dialog closes and refreshes instead of inviting a blind retry. */
const MERGE_UNCERTAIN_TEXT = maybeDoneText('Merge', 'done')
/** Names compare with runs of whitespace collapsed: the dialog shows the name as HTML, which collapses them. */
const collapse = (s: string) => s.replace(/\s+/g, ' ').trim()

export type PreviewDetachmentMergeResult =
  | { ok: true; data: { name: string; clientId: string | null; blockers: DeleteBlocker[] } }
  | { ok: false; error: string }

export type MergeDetachmentResult =
  | { ok: true; data: { keptId: string; keptName: string } }
  | { ok: false; error: string; mayBeDone?: true }

// A Super Admin who has passed the role gate is still capped per user (a stuck double-click must not run two merges).
async function throttled(userId: string): Promise<string | null> {
  const limit = await rateGate('default_server_action', `user:${userId}`, { userId })
  return limit.allowed ? null : rateLimitError(limit, 'default_server_action').message
}

type RpcError = { code?: string; message?: string } | null
type LooseAdmin = {
  from: (t: string) => {
    select: (c: string) => { eq: (c: string, v: string) => { maybeSingle: () => Promise<{ data: { name: string | null; client_id: string | null } | null; error: RpcError }> } }
  }
  rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: RpcError; status?: number }>
}

export async function previewDetachmentMerge(srcId: string): Promise<PreviewDetachmentMergeResult> {
  const gate = await requireSuperAdminAction()
  if (!gate.ok) return { ok: false, error: gate.error }
  const slow = await throttled(gate.userId)
  if (slow) return { ok: false, error: slow }
  if (!UUID_RE.test(srcId)) return { ok: false, error: 'Store not found.' }
  const admin = createAdminClient() as unknown as LooseAdmin
  const { data: src, error } = await admin.from('detachments').select('name, client_id').eq('id', srcId).maybeSingle()
  if (error) return { ok: false, error: failedText('Loading the store') }
  if (!src) return { ok: false, error: 'Store not found.' }
  // detachment_dependents is service_role only and does no identity check: the Super Admin gate above is the authorization.
  const { data: deps, error: depErr } = await admin.rpc('detachment_dependents', { p_id: srcId })
  if (depErr) return { ok: false, error: failedText('Loading the store’s records') }
  const rows = (deps ?? []) as { referencing_table: string; row_count: number }[]
  const blockers = withoutCascadeLedgers(rows.map((d) => ({ table: d.referencing_table, count: Number(d.row_count) })))
  return { ok: true, data: { name: src.name ?? '', clientId: src.client_id, blockers } }
}

export async function mergeDetachment(input: { srcId: string; dstId: string; confirmName: string }): Promise<MergeDetachmentResult> {
  const gate = await requireSuperAdminAction()
  if (!gate.ok) return { ok: false, error: gate.error }
  const slow = await throttled(gate.userId)
  if (slow) return { ok: false, error: slow }
  const { srcId, dstId } = input
  if (!UUID_RE.test(srcId) || !UUID_RE.test(dstId)) return { ok: false, error: 'Pick the store to keep.' }
  if (srcId === dstId) return { ok: false, error: 'Pick a different store to keep — a store can’t be merged into itself.' }

  const admin = createAdminClient() as unknown as LooseAdmin
  let rpcSent = false
  try {
    // The typed name is checked against the DB name, not only in the dialog (cheap defence against a stale or forged call).
    const [{ data: src, error: srcErr }, { data: dst, error: dstErr }] = await Promise.all([
      admin.from('detachments').select('name, client_id').eq('id', srcId).maybeSingle(),
      admin.from('detachments').select('name, client_id').eq('id', dstId).maybeSingle(),
    ])
    if (srcErr || dstErr) return { ok: false, error: MERGE_FAILED_TEXT }
    if (!src) return { ok: false, error: 'The old store no longer exists — refresh the page.' }
    if (!dst) return { ok: false, error: 'The store to keep no longer exists — pick another.' }
    if (collapse(input.confirmName) !== collapse(src.name ?? '') || collapse(src.name ?? '') === '') {
      return { ok: false, error: 'The typed name doesn’t match the old store’s name.' }
    }

    rpcSent = true
    const { error, status } = await admin.rpc('merge_detachment_as', { p_src: srcId, p_dst: dstId, p_actor: gate.userId, p_expected_name: src.name })
    if (error) {
      // The function is applied right after the owner's merge, so the code can be live a few minutes before it.
      if (error.code === 'PGRST202' || error.code === '42883') return { ok: false, error: MERGE_NOT_READY_TEXT }
      // Only a coded reply that really came back proves the merge was refused; a lost reply (status 0, no code) may follow a committed merge.
      if (!isDefiniteRefusal(error, status)) {
        console.error('[detachments] merge outcome unknown', { storeId: srcId, code: error.code })
        return { ok: false, error: MERGE_UNCERTAIN_TEXT, mayBeDone: true }
      }
      if (error.code === '57014') {
        console.error('[detachments] merge timed out', { storeId: srcId, code: error.code })
        return { ok: false, error: MERGE_TIMED_OUT_TEXT }
      }
      // merge_detachment raises its refusals in plain English with errcode P0001 (shown as is); anything else becomes the fixed text.
      if (error.code !== 'P0001') console.error('[detachments] merge failed', { storeId: srcId, code: error.code })
      return { ok: false, error: userFacingDbError(error, MERGE_FAILED_TEXT) }
    }

    // The merge has landed: an audit failure must not turn it into a "failed" answer.
    try {
      await logAuditEvent({
        action: AUDIT_ACTIONS.detachment.merge,
        resourceType: 'detachment',
        resourceId: dstId,
        metadata: { src_id: srcId, src_name: src.name, dst_id: dstId, dst_name: dst.name },
      })
    } catch (e) {
      console.error('[audit] merge audit failed (non-fatal)', { storeId: dstId, error: e })
    }
    // No revalidatePath: the only caller (DetachmentRowActions) refreshes once on success (one render per click).
    return { ok: true, data: { keptId: dstId, keptName: dst.name ?? '' } }
  } catch (e) {
    if (isNextRedirect(e)) throw e
    console.error('[detachments] merge threw', { storeId: srcId, error: e })
    // A throw after the RPC was sent (a dropped connection) may follow a committed merge; before it, nothing was changed.
    return rpcSent ? { ok: false, error: MERGE_UNCERTAIN_TEXT, mayBeDone: true } : { ok: false, error: MERGE_FAILED_TEXT }
  }
}
