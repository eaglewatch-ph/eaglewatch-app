// app/dashboard/admin/clients/detachments/grouping-actions.ts
'use server'

// "Not a pair" / Undo for the Suggested main / sub groupings card. (Link reuses linkSubDetachment from
// [id]/sub-detachment-actions.ts.) No revalidatePath: the card router.refresh()es after a success (one render per click).
// Writes use the service role AFTER the Clients-edit gate: the table grants sessions SELECT only (Clients restrictions
// are TS-evaluated; RLS can't see them). Same shape as anomalies/duplicate-stores/actions.ts.
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { accountState, noteAccountCheckUnavailable } from '@/lib/ai-grammar/active'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { findParentPairs, type ParentCandidate } from '@/lib/detachments/parent-matcher'
import { UUID_RE } from '@/lib/uuid'

type Fail = { ok: false; error: string }
const TABLE = 'detachment_grouping_dismissals'
const INVALID = 'Invalid detachment.'
const STALE_MSG = 'A detachment was renamed or changed since this page loaded. Refresh and try again.'

// Main / sub groupings live on the Detachments list = Clients section.
async function gateWrite(): Promise<{ ok: true; userId: string } | Fail> {
  const g = await requireAdminSectionEdit('clients', 'manage main/sub groupings')
  if (!g.ok) return { ok: false, error: /[.!?]$/.test(g.error) ? g.error : `${g.error}.` }
  // The writes below use the service role, which skips RLS's is_active_user(). The TS gates check role + section only,
  // and middleware may serve a cached verdict for 60 s — so ask the database live, and fail closed: a failed check
  // (RPC error, throw, non-boolean) reads as "try again", not "not active". Only 'active' proceeds.
  const account = await accountState(await createClient())
  if (account === 'unknown') return { ok: false, error: noteAccountCheckUnavailable() }
  if (account !== 'active') return { ok: false, error: 'Your account is not active.' }
  const rl = await rateGate('default_server_action', `user:${g.access.userId}`, {
    userId: g.access.userId,
    resourceType: 'detachment',
  })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'default_server_action').message }
  return { ok: true, userId: g.access.userId }
}

export async function dismissGroupingPair(
  input: { mainId: string; subId: string; expectedNames: [string, string]; note?: string | null },
): Promise<{ ok: true; alreadyDismissed?: true } | Fail> {
  const g = await gateWrite()
  if (!g.ok) return g
  if (!UUID_RE.test(input.mainId ?? '') || !UUID_RE.test(input.subId ?? '')) return { ok: false, error: INVALID }
  // Postgres compares uuids as lower-case; the UUID_RE test is not.
  const mainId = input.mainId.toLowerCase()
  const subId = input.subId.toLowerCase()
  if (mainId === subId) return { ok: false, error: INVALID }
  const note = input.note?.trim() || null
  if (note && note.length > 500) return { ok: false, error: 'Note is too long (500 characters max).' }
  // The names the admin SAW, as [main, sub]. Compare-only: never written.
  const names = input.expectedNames as unknown
  const nameOk = (v: unknown): v is string => typeof v === 'string' && v.length > 0
  if (!Array.isArray(names) || names.length !== 2 || !nameOk(names[0]) || !nameOk(names[1])) return { ok: false, error: INVALID }
  const [expectedMain, expectedSub] = names as [string, string]

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('detachments')
    .select('id, name, client_id, area, status, end_date, parent_detachment_id, is_main_office')
    .in('id', [mainId, subId]) // wide-scope-ok: exactly two detachment ids
  if (error) return { ok: false, error: 'Could not load the detachments. Please try again.' }
  const rows = (data ?? []) as ParentCandidate[]
  const main = rows.find((r) => r.id === mainId) ?? null
  const sub = rows.find((r) => r.id === subId) ?? null
  if (!main || !sub) return { ok: false, error: 'Detachment not found.' }
  // The RPC's stale_snapshot only covers the read -> write window. A page loaded BEFORE a rename must not dismiss the
  // pair under names the admin never saw (it would silently undo "a rename re-surfaces the pair"). Nothing is written.
  if (main.name !== expectedMain || sub.name !== expectedSub) return { ok: false, error: STALE_MSG }
  // Re-run the matcher on the live rows: a tampered or stale request can't dismiss a pair the card would not show.
  const stillSuggested = findParentPairs([main, sub], getRequestTodayPHT()).some((p) => p.mainId === mainId && p.subId === subId)
  if (!stillSuggested) return { ok: false, error: 'This pair is no longer suggested. Refresh the page.' }

  // One atomic statement: inserts, refreshes a stale-names row, or leaves a current-names row untouched (returns no row).
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (admin as any).rpc('dismiss_grouping_pair', {
    p_main: mainId, p_sub: subId, p_main_name: main.name, p_sub_name: sub.name, p_note: note, p_by: g.userId,
  })
  if (res.error && String(res.error.message ?? '').includes('stale_snapshot')) return { ok: false, error: STALE_MSG }
  if (res.error) {
    console.error('[grouping] dismiss failed', { error: res.error })
    return { ok: false, error: 'Could not save. Please try again.' }
  }
  if ((res.data ?? []).length === 0) return { ok: true, alreadyDismissed: true }

  await logAuditEvent({
    action: AUDIT_ACTIONS.detachment.grouping_dismiss,
    resourceType: 'detachment',
    resourceId: subId,
    metadata: { mainId, subId, mainName: main.name, subName: sub.name, note },
  })
  return { ok: true }
}

export async function undismissGroupingPair(
  input: { mainId: string; subId: string; expectedDismissedAt: string },
): Promise<{ ok: true; alreadyUndone?: true } | Fail> {
  const g = await gateWrite()
  if (!g.ok) return g
  if (!UUID_RE.test(input.mainId ?? '') || !UUID_RE.test(input.subId ?? '')) return { ok: false, error: INVALID }
  // The exact revision the admin SAW (the loader's dismissed_at, passed through unchanged so PostgREST compares the
  // same timestamptz). Every dismiss / re-dismiss stamps dismissed_at = now().
  const seenAt = input.expectedDismissedAt
  if (typeof seenAt !== 'string' || seenAt.length === 0 || Number.isNaN(Date.parse(seenAt))) return { ok: false, error: INVALID }
  const mainId = input.mainId.toLowerCase()
  const subId = input.subId.toLowerCase()

  // Delete only the revision the admin SAW: a stale Undo (another admin undid then re-dismissed the pair) matches
  // nothing, so it cannot remove a newer review.
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (admin as any)
    .from(TABLE).delete()
    .eq('main_id', mainId).eq('sub_id', subId)
    .eq('dismissed_at', seenAt)
    .select('main_name, sub_name, note')
  if (error) {
    console.error('[grouping] undo failed', { error })
    return { ok: false, error: 'Could not undo. Please try again.' }
  }
  const removed = ((data ?? []) as { main_name: string; sub_name: string; note: string | null }[])[0]
  // Nothing to delete = another admin already moved it back (or re-dismissed it since): success, so the client
  // refreshes and the stale row goes away.
  if (!removed) return { ok: true, alreadyUndone: true }

  await logAuditEvent({
    action: AUDIT_ACTIONS.detachment.grouping_undismiss,
    resourceType: 'detachment',
    resourceId: subId,
    metadata: { mainId, subId, mainName: removed.main_name, subName: removed.sub_name, note: removed.note },
  })
  return { ok: true }
}
