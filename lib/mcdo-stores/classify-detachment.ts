import 'server-only'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { MCDO_CLIENT_ID } from '@/lib/mcdo-stores/constants'
import type { ReconClassification } from '@/app/dashboard/reports/securityassistant/mcdonalds/stores/reconcile/types'

const NOT_MCDO_DET = 'Not a McDonald’s detachment.'
const CHANGE_STATUSES = ['ok', 'not_mcdo', 'linked', 'stale', 'list_changed'] as const

export type ChangeClassificationResult = { ok: true; changed: boolean } | { error: string; stale?: true; linked?: true; listChanged?: true }

/**
 * The one classification write: ONE database call (mcdo_change_classification, migration 20261226100000) that locks the detachment, refuses a stale
 * `expected` (two operators never overwrite each other) or a linked post, and upserts / deletes the recon row. The franchise reset of the post's
 * reports is done by the recon row's own trigger, atomic with the write: nothing to call here. The caller owns auth, uuid validation and revalidation.
 * Audits only when something changed. (admin as any): the generated Database type has no entry for this RPC yet.
 */
export async function changeClassificationCore(
  admin: unknown,
  args: { detachmentId: string; expected: ReconClassification | null; to: ReconClassification | null; note: string | null; reviewerId: string; seenStoreIds?: string[] },
): Promise<ChangeClassificationResult> {
  const { data, error } = await (admin as any).rpc('mcdo_change_classification', {
    p_detachment_id: args.detachmentId,
    p_client_id: MCDO_CLIENT_ID,
    p_expected: args.expected,
    p_to: args.to,
    p_note: args.note,
    p_reviewer: args.reviewerId,
    // #2525: the roving list the caller showed; the RPC refuses leaving roving when the post's list is not this one. Omitted = no check (the post form).
    p_seen_stores: args.seenStoreIds ?? null,
  })
  const res = data as { status?: string; changed?: boolean } | null
  if (error || !res || !(CHANGE_STATUSES as readonly string[]).includes(res.status ?? '')) {
    // Allowlisted keys only, never the error message.
    console.error('[mcdo-recon] mcdo_change_classification failed', {
      code: typeof error?.code === 'string' ? error.code : undefined,
      status: typeof res?.status === 'string' ? res.status.slice(0, 40) : undefined,
    })
    return { error: 'Could not save. Please try again.' }
  }
  if (res.status === 'not_mcdo') return { error: NOT_MCDO_DET }
  if (res.status === 'linked') return { error: 'Unlink the store before marking this detachment as non-store.', linked: true }
  if (res.status === 'list_changed') return { error: 'This post’s store list changed. Reload the page and try again.', listChanged: true }
  if (res.status === 'stale') return { error: 'This post was changed by someone else. Reload the page and try again.', stale: true }

  const changed = res.changed !== false
  if (changed) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.mcdo_recon.classify,
      actor: { id: args.reviewerId },
      resourceType: 'detachment',
      resourceId: args.detachmentId,
      metadata: { classification: args.to, from: args.expected },
    })
  }
  return { ok: true, changed }
}
