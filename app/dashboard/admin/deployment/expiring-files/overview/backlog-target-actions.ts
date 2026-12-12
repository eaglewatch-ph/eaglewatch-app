// app/dashboard/admin/deployment/expiring-files/overview/backlog-target-actions.ts
'use server'

// Owner-set 201 targets — set + clear, for either KIND (backlog / expiring).
// Two app_settings rows per kind (`<kind>_target.value` / `.month`); see
// lib/doc201/backlog-target.ts for why they are split and how they resolve.
//
// One pair of actions rather than one pair per kind: the kind arrives as a
// form field and is narrowed by `parseTargetKind` before it can reach a key
// name, so an unknown kind is a form error, never an arbitrary app_settings
// write.
//
// GATE — requireAdminSectionEdit('deployment', …), which IS the required
// pairing: it calls requireSectionEdit('deployment') and then asserts admin
// tier. requireSectionEdit alone returns {ok:true} for every non-admin (it
// exists to narrow ADMINS by classification), and `app_settings` RLS is
// admin-only, so a supervisor clearing a role-less gate would fail at RLS with
// a misleading "could not save" instead of an honest denial.
//
// The section key is `deployment` — the section the CALLING PAGE lives under —
// not `settings`, even though the row lands in app_settings. Peer writes in
// admin/settings/actions.ts use requireSettingsEditAction() for the mirror
// reason: their calling page IS Settings. (#890: keys track the calling page,
// not the table.)
//
// The write goes through the caller's own server client, not the service-role
// client the READER uses: the reader is deliberately widened so the goal line
// renders for everyone, but the write must stay inside admin RLS.

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import {
  DOC201_TARGET_KEYS, DOC201_BACKLOG_TARGET_MAX, isMonthKey, parseTargetKind, parseTargetValue,
} from '@/lib/doc201/backlog-target'

const OVERVIEW_PATH = '/dashboard/admin/deployment/expiring-files'

export type BacklogTargetResult = { ok?: true; error?: string }

/** Set (or replace) the target. Both fields are required — a half-set target
 *  resolves to no target at all, so accepting one without the other would look
 *  like a silent no-op on screen. */
export async function saveBacklogTarget(
  _prev: BacklogTargetResult,
  formData: FormData,
): Promise<BacklogTargetResult> {
  const auth = await requireAdminSectionEdit('deployment', 'set the 201 target')
  if (!auth.ok) return { error: auth.error }

  const limit = await gate('default_server_action', `user:${auth.access.userId}`, {
    userId: auth.access.userId,
    resourceType: 'app_settings',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  // Narrow BEFORE the kind can reach a key name — an unknown kind is a form
  // error, never a write to an arbitrary app_settings row.
  const kind = parseTargetKind(formData.get('target_kind'))
  if (!kind) return { error: 'Unknown target.' }
  const value = parseTargetValue(formData.get('target_value') as string | null)
  if (value == null) {
    return { error: `Enter a whole number between 0 and ${DOC201_BACKLOG_TARGET_MAX.toLocaleString('en-PH')}.` }
  }
  const month = String(formData.get('target_month') ?? '').trim()
  if (!isMonthKey(month)) return { error: 'Pick the month to reach it by.' }

  const keys = DOC201_TARGET_KEYS[kind]
  const supabase = await createClient()
  const now = new Date().toISOString()
  const { error } = await supabase.from('app_settings').upsert(
    [
      { key: keys.value, value: String(value), updated_at: now },
      { key: keys.month, value: month, updated_at: now },
    ],
    { onConflict: 'key' },
  )
  if (error) return { error: error.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.settings.updated,
    resourceType: 'app_settings',
    metadata: { scope: `doc201_${kind}_target`, value, month },
  })
  revalidatePath(OVERVIEW_PATH)
  return { ok: true }
}

/** Remove one target entirely. A first-class action rather than "set it to 0":
 *  0 is a legitimate (if ambitious) target, so it can't double as "none". */
export async function clearBacklogTarget(kindRaw: string): Promise<BacklogTargetResult> {
  const auth = await requireAdminSectionEdit('deployment', 'clear the 201 target')
  if (!auth.ok) return { error: auth.error }

  const limit = await gate('default_server_action', `user:${auth.access.userId}`, {
    userId: auth.access.userId,
    resourceType: 'app_settings',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const kind = parseTargetKind(kindRaw)
  if (!kind) return { error: 'Unknown target.' }

  const supabase = await createClient()
  const { error } = await supabase
    .from('app_settings')
    .delete()
    .in('key', Object.values(DOC201_TARGET_KEYS[kind]))
  if (error) return { error: error.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.settings.updated,
    resourceType: 'app_settings',
    metadata: { scope: `doc201_${kind}_target`, cleared: true },
  })
  revalidatePath(OVERVIEW_PATH)
  return { ok: true }
}
