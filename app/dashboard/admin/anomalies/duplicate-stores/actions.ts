// app/dashboard/admin/anomalies/duplicate-stores/actions.ts
'use server'

// No revalidatePath: the list refreshes (useSafeRefresh) after a success (one render per click).
// Writes use the service role AFTER the Clients-edit gate: the table grants
// sessions SELECT only (Clients restrictions are TS-evaluated; RLS can't see them).
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { accountState, noteAccountCheckUnavailable } from '@/lib/ai-grammar/active'
import type { DetachmentNameCandidate } from '@/lib/detachments/similar-names'
import { orderPair, orderedExpectedNames, validateDismissal, type ExpectedNames } from './dismiss-validation'
import { UUID_RE } from '@/lib/uuid'

type Fail = { ok: false; error: string }
const TABLE = 'detachment_duplicate_dismissals'
const STALE_MSG = 'A store was renamed or changed since this page loaded. Refresh and try again.'

// Store master list = Clients section; anomaly drills have no section key of their own.
async function gateWrite(): Promise<{ ok: true; userId: string } | Fail> {
  const g = await requireAdminSectionEdit('clients', 'mark stores as not duplicates')
  if (!g.ok) return { ok: false, error: /[.!?]$/.test(g.error) ? g.error : `${g.error}.` }
  // The writes below use the service role, which skips RLS's is_active_user().
  // The TS gates check role + section only, and middleware may serve a cached
  // verdict for 60 s — so ask the database live, and fail closed (Codex recheck P1).
  // Fails closed: a failed check (RPC error, throw, non-boolean) reads as "try again", not "not active"
  // (same shape as clients/companies/actions.ts setClientHeadSas).
  const account = await accountState(await createClient())
  if (account === 'unknown') return { ok: false, error: noteAccountCheckUnavailable() }
  if (account !== 'active') return { ok: false, error: 'Your account is not active.' } // explicit: only 'active' proceeds
  const rl = await rateGate('default_server_action', `user:${g.access.userId}`, {
    userId: g.access.userId,
    resourceType: 'detachment',
  })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'default_server_action').message }
  return { ok: true, userId: g.access.userId }
}

export async function dismissDuplicatePair(
  input: { aId: string; bId: string; expectedNames: ExpectedNames; note?: string | null },
): Promise<{ ok: true; alreadyDismissed?: true } | Fail> {
  const g = await gateWrite()
  if (!g.ok) return g
  if (!UUID_RE.test(input.aId ?? '') || !UUID_RE.test(input.bId ?? '')) return { ok: false, error: 'Invalid store.' }
  const note = input.note?.trim() || null
  if (note && note.length > 500) return { ok: false, error: 'Note is too long (500 characters max).' }
  // The names the admin SAW, keyed to the ids as sent. Compare-only: never written.
  const expected = orderedExpectedNames(input.aId, input.bId, input.expectedNames)
  if (!expected) return { ok: false, error: 'Invalid store.' }
  // The UUID_RE test is case-insensitive but Postgres orders/compares uuids as lower-case: normalise first.
  const [aId, bId] = orderPair(input.aId.toLowerCase(), input.bId.toLowerCase())

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('detachments')
    .select('id, name, status, city, client_id, latitude, longitude')
    .in('id', [aId, bId]) // wide-scope-ok: exactly two detachment ids
  if (error) return { ok: false, error: 'Could not load the stores. Please try again.' }
  const rows = (data ?? []) as DetachmentNameCandidate[]
  const a = rows.find((r) => r.id === aId) ?? null
  const b = rows.find((r) => r.id === bId) ?? null
  // The RPC's stale_snapshot only covers the read -> write window. A page loaded BEFORE a rename
  // must not dismiss the pair under names the admin never saw (it would silently undo "a rename
  // re-surfaces the pair"), so pin the displayed names here. Nothing is written or audited.
  if (a && b && a.id !== b.id && (a.name !== expected[0] || b.name !== expected[1])) return { ok: false, error: STALE_MSG }
  const v = validateDismissal(a, b)
  if (!v.ok) return v

  // One atomic statement: inserts, refreshes a stale-names row, or leaves a
  // current-names row untouched (returns no row) — see the migration.
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (admin as any).rpc('dismiss_duplicate_pair', {
    p_a: aId, p_b: bId, p_name_a: a!.name, p_name_b: b!.name, p_note: note, p_by: g.userId,
  })
  if (res.error && String(res.error.message ?? '').includes('stale_snapshot')) {
    return { ok: false, error: STALE_MSG }
  }
  if (res.error) {
    console.error('[duplicate-stores] dismiss failed', res.error)
    return { ok: false, error: 'Could not save. Please try again.' }
  }
  if ((res.data ?? []).length === 0) return { ok: true, alreadyDismissed: true }

  await logAuditEvent({
    action: AUDIT_ACTIONS.detachment.duplicate_dismiss,
    resourceType: 'detachment',
    resourceId: aId,
    metadata: { a_id: aId, b_id: bId, name_a: a!.name, name_b: b!.name, note, reason: v.reason },
  })
  return { ok: true }
}

export async function undismissDuplicatePair(
  input: { aId: string; bId: string; expectedNames: ExpectedNames; expectedDismissedAt: string },
): Promise<{ ok: true; alreadyUndone?: true } | Fail> {
  const g = await gateWrite()
  if (!g.ok) return g
  if (!UUID_RE.test(input.aId ?? '') || !UUID_RE.test(input.bId ?? '')) return { ok: false, error: 'Invalid store.' }
  const expected = orderedExpectedNames(input.aId, input.bId, input.expectedNames)
  if (!expected) return { ok: false, error: 'Invalid store.' }
  // The exact revision the admin SAW (the loader's dismissed_at, passed through unchanged so
  // PostgREST compares the same timestamptz). Every dismiss/re-dismiss stamps dismissed_at = now().
  const seenAt = input.expectedDismissedAt
  if (typeof seenAt !== 'string' || seenAt.length === 0 || Number.isNaN(Date.parse(seenAt))) return { ok: false, error: 'Invalid store.' }
  const [aId, bId] = orderPair(input.aId.toLowerCase(), input.bId.toLowerCase())

  // Delete only the revision the admin SAW: a stale Undo (another admin undid then re-dismissed the
  // pair, even under the same names) matches nothing, so it cannot remove a newer review.
  // No schema change: dismissed_at is already refreshed by every write.
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (admin as any)
    .from(TABLE).delete()
    .eq('detachment_a_id', aId).eq('detachment_b_id', bId)
    .eq('name_a', expected[0]).eq('name_b', expected[1])
    .eq('dismissed_at', seenAt)
    .select('name_a, name_b, note')
  if (error) {
    console.error('[duplicate-stores] undo failed', error)
    return { ok: false, error: 'Could not undo. Please try again.' }
  }
  const removed = ((data ?? []) as { name_a: string; name_b: string; note: string | null }[])[0]
  // Nothing to delete = another admin already moved it back (or re-dismissed it since):
  // success, like dismiss's alreadyDismissed, so the client refreshes and the stale row goes away.
  if (!removed) return { ok: true, alreadyUndone: true }

  await logAuditEvent({
    action: AUDIT_ACTIONS.detachment.duplicate_undismiss,
    resourceType: 'detachment',
    resourceId: aId,
    metadata: { a_id: aId, b_id: bId, name_a: removed.name_a, name_b: removed.name_b, note: removed.note },
  })
  return { ok: true }
}
