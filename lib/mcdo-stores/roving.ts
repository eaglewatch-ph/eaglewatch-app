import 'server-only'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { MCDO_CLIENT_ID } from '@/lib/mcdo-stores/constants'

const EDIT_STATUSES = ['ok', 'not_mcdo', 'not_roving', 'no_store', 'closed'] as const

export type EditRovingStoreResult = { ok: true; changed: boolean } | { error: string }

/**
 * Add or remove ONE store of a roving post's list: ONE database call (mcdo_edit_roving_store, migration 20261228100200) that locks the store
 * (add), the post and its reports, changes the list and re-decides the post's unlocked reports in the same transaction, so no invalidate
 * call is needed here. `changed` is false when the list already was as asked (nothing was reset). Audits only when something changed.
 * The caller owns auth, uuid / boolean validation and revalidation. (admin as any): the generated Database type has no entry for this RPC yet.
 */
export async function editRovingStoreCore(
  admin: unknown,
  args: { detachmentId: string; storeId: string; add: boolean; actorId: string },
): Promise<EditRovingStoreResult> {
  const { data, error } = await (admin as any).rpc('mcdo_edit_roving_store', {
    p_detachment_id: args.detachmentId,
    p_client_id: MCDO_CLIENT_ID,
    p_store_id: args.storeId,
    p_add: args.add,
    p_actor: args.actorId,
  })
  const res = data as { status?: string; changed?: boolean } | null
  if (error || !res || !(EDIT_STATUSES as readonly string[]).includes(res.status ?? '')) {
    // Allowlisted keys only, never the error message.
    console.error('[mcdo-recon] mcdo_edit_roving_store failed', {
      code: typeof error?.code === 'string' ? error.code : undefined,
      status: typeof res?.status === 'string' ? res.status.slice(0, 40) : undefined,
    })
    return { error: 'Could not save. Please try again.' }
  }
  if (res.status === 'not_mcdo') return { error: 'Not a McDonald’s detachment.' }
  if (res.status === 'not_roving') return { error: 'This post is no longer marked roving. Reload the page.' }
  if (res.status === 'no_store' || res.status === 'closed') return { error: 'That store can’t be added (missing or closed).' }

  const changed = res.changed === true
  if (changed) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.mcdo_recon.roving_store,
      actor: { id: args.actorId },
      resourceType: 'detachment',
      resourceId: args.detachmentId,
      metadata: { add: args.add, storeId: args.storeId },
    })
  }
  return { ok: true, changed }
}
