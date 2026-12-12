'use server'

import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { isDeadlock, parseGroupResult, parseRelieverResult, toGroupActionError, type PgErrorLike } from './errors'
import { auditGroupLabel } from './label'
import type { GroupWriteResult, MoveMode, RelieverWriteResult } from './types'

/*
 * Store-group writes: one SECURITY DEFINER RPC per user action (spec §6).
 *
 * SECTION KEY: 'master-lists' for EVERY caller (PS/McDo Manpower, Sound-off,
 * Master Lists) — DELIBERATE (spec D3). It is the key that already gates these
 * controls on every page that renders them and the key the sibling actions use.
 * Do not "fix" it to the calling route's key ('reports-sa').
 *
 * The DB enforces role + active + client scope (can_edit_store_groups); this
 * layer adds the admin classification gate the DB cannot see. No revalidatePath:
 * the client paints from the returned label and calls router.refresh().
 */

type Authorized = { userId: string } | { error: string }

async function authorize(): Promise<Authorized> {
  const access = await requireSaOrAdmin()
  const section = await requireSectionEdit('master-lists')
  if (!section.ok) return { error: section.error }
  const limit = await gate('store_group_edit', `user:${access.userId}`, { userId: access.userId })
  if (!limit.allowed) return { error: rateLimitError(limit, 'store_group_edit').message }
  return { userId: access.userId }
}

async function callRpc(fn: string, args: Record<string, unknown>): Promise<{ data: unknown; error: PgErrorLike | null }> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let res = await (supabase as any).rpc(fn, args)
  if (res.error && isDeadlock(res.error)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    res = await (supabase as any).rpc(fn, args)   // one retry (spec §5.3 residual deadlock)
  }
  return { data: res.data, error: res.error ?? null }
}

/**
 * Controller ruling (Task 7 review): the move/reassign RPCs return
 * `store_group_label_for(...) || jsonb_build_object(...)`, and NULL || jsonb is
 * NULL when the label read returns NULL. A null payload with no error must not
 * be parsed (parseGroupResult(null) is all-null = "removed from group") nor
 * audited as a success: report a stale-group error instead.
 */
const noResult = (data: unknown): boolean => data == null
const NO_RESULT_ERROR = toGroupActionError({ code: 'SG409' })

export async function moveStoreGroupBranch(input: {
  detachmentId: string
  mode: MoveMode
  anchorId?: string
  seenMembers?: string[]
}): Promise<GroupWriteResult> {
  const auth = await authorize()
  if ('error' in auth) return auth
  const { data, error } = await callRpc('move_store_group_branch', {
    p_detachment_id: input.detachmentId,
    p_mode: input.mode,
    p_anchor_id: input.anchorId ?? null,
    p_seen_members: input.seenMembers ?? null,
  })
  if (error) return { error: toGroupActionError(error) }
  if (noResult(data)) return { error: NO_RESULT_ERROR }
  const result = parseGroupResult(data)
  await logAuditEvent({
    action: AUDIT_ACTIONS.storeGroup.move,
    resourceType: 'detachment',
    resourceId: input.detachmentId,
    metadata: {
      mode: input.mode, anchor_id: input.anchorId ?? null,
      before: auditGroupLabel(result.prevStoreGroup, result.prevName),
      after: auditGroupLabel(result.storeGroup, result.name),
    },
  })
  return { ok: true, data: result }
}

export async function reassignStoreGroupBranch(input: { oldId: string; newId: string }): Promise<GroupWriteResult> {
  const auth = await authorize()
  if ('error' in auth) return auth
  const { data, error } = await callRpc('reassign_store_group_branch', { p_old_id: input.oldId, p_new_id: input.newId })
  if (error) return { error: toGroupActionError(error) }
  if (noResult(data)) return { error: NO_RESULT_ERROR }
  const result = parseGroupResult(data)
  await logAuditEvent({
    action: AUDIT_ACTIONS.storeGroup.reassign,
    resourceType: 'detachment',
    resourceId: input.newId,
    metadata: {
      old_detachment_id: input.oldId,
      before: auditGroupLabel(result.prevStoreGroup, result.prevName),
      after: auditGroupLabel(result.storeGroup, result.name),
    },
  })
  return { ok: true, data: result }
}

export async function setStoreGroupName(input: {
  anchorId: string
  seenMembers: string[]
  name: string
}): Promise<GroupWriteResult> {
  const auth = await authorize()
  if ('error' in auth) return auth
  const { data, error } = await callRpc('set_store_group_name', {
    p_anchor_id: input.anchorId,
    p_seen_members: input.seenMembers,
    p_name: input.name,
  })
  if (error) return { error: toGroupActionError(error) }
  if (noResult(data)) return { error: NO_RESULT_ERROR }
  const result = parseGroupResult(data)
  await logAuditEvent({
    action: AUDIT_ACTIONS.storeGroup.rename,
    resourceType: 'detachment',
    resourceId: input.anchorId,
    metadata: {
      before: auditGroupLabel(result.prevStoreGroup, result.prevName),
      after: auditGroupLabel(result.storeGroup, result.name),
    },
  })
  return { ok: true, data: result }
}

export async function setStoreGroupReliever(input: {
  anchorId: string
  seenMembers: string[]
  detachmentId: string | null
}): Promise<RelieverWriteResult> {
  const auth = await authorize()
  if ('error' in auth) return auth
  const { data, error } = await callRpc('set_store_group_reliever', {
    p_anchor_id: input.anchorId,
    p_seen_members: input.seenMembers,
    p_detachment_id: input.detachmentId,
  })
  if (error) return { error: toGroupActionError(error) }
  if (noResult(data)) return { error: NO_RESULT_ERROR }
  const result = parseRelieverResult(data)
  await logAuditEvent({
    action: AUDIT_ACTIONS.storeGroup.reliever,
    resourceType: 'detachment',
    resourceId: input.anchorId,
    metadata: { store_group: result.storeGroup, before_reliever_id: result.prevRelieverId, after_reliever_id: result.relieverId },
  })
  return { ok: true, data: result }
}
