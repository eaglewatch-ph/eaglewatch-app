// app/dashboard/admin/human-resources/experience/drain-calibration/actions.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
// No revalidatePath in setDrainOverride / clearDrainOverride: DrainCalibrationClient
// router.refresh()es on success and on a rejection (one render per click).
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { DRAIN_SETTINGS_KEYS } from '@/lib/experience/drain'
import { validateDrainOverride } from '@/lib/experience/drain-override'

/** Admin-only gate for drain-override writes — mirrors gateAwardWrite in
 *  ../awards/actions.ts (the established pattern in this exact area):
 *  section-edit + an explicit isAdmin check (requireSectionEdit passes
 *  non-admins through — app_settings RLS is admin-role-only, so a supervisor
 *  who somehow reached this action would otherwise fail with a misleading
 *  RLS error instead of a clear permission message), + rate limit. */
async function gateDrainOverrideWrite(): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
  const gateRes = await requireSectionEdit('human-resources')
  if (!gateRes.ok) return gateRes
  if (!gateRes.access.isAdmin) {
    return { ok: false, error: 'Only admins can change the experience-drain alert thresholds' }
  }
  const rl = await rateGate('default_server_action', `user:${gateRes.access.userId}`, {
    userId: gateRes.access.userId,
    resourceType: 'experience_drain_override',
  })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'default_server_action').message }
  return { ok: true, userId: gateRes.access.userId }
}

export async function setDrainOverride(
  input: { warn: number; danger: number },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await gateDrainOverrideWrite()
  if (!gate.ok) return gate

  const warn = Number(input?.warn)
  const danger = Number(input?.danger)
  const validation = validateDrainOverride({ warn, danger })
  if (!validation.ok) return { ok: false, error: validation.error }

  const nowIso = new Date().toISOString()
  const supabase = await createClient()
  const rows = [
    { key: DRAIN_SETTINGS_KEYS.overrideWarn, value: String(warn), updated_at: nowIso },
    { key: DRAIN_SETTINGS_KEYS.overrideDanger, value: String(danger), updated_at: nowIso },
    { key: DRAIN_SETTINGS_KEYS.overrideSetAt, value: nowIso, updated_at: nowIso },
  ]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).from('app_settings').upsert(rows, { onConflict: 'key' })
  if (error) {
    console.error('[drain-calibration] override set failed', error)
    return { ok: false, error: 'Could not save the override. Please try again.' }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.experience_drain_override.set,
    resourceType: 'app_settings',
    metadata: { warn, danger },
  })
  return { ok: true }
}

export async function clearDrainOverride(): Promise<{ ok: true } | { ok: false; error: string }> {
  const gate = await gateDrainOverrideWrite()
  if (!gate.ok) return gate

  const supabase = await createClient()
  const { error } = await supabase
    .from('app_settings')
    .delete()
    .in('key', [DRAIN_SETTINGS_KEYS.overrideWarn, DRAIN_SETTINGS_KEYS.overrideDanger, DRAIN_SETTINGS_KEYS.overrideSetAt])
  if (error) {
    console.error('[drain-calibration] override clear failed', error)
    return { ok: false, error: 'Could not clear the override. Please try again.' }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.experience_drain_override.clear,
    resourceType: 'app_settings',
  })
  return { ok: true }
}
