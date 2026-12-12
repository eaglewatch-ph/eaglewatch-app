'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireSettingsEditAction } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { parseStaleHours, parseFailStreak, parseRetentionDays, parseSnoozeHours, DEFAULT_RETENTION_DAYS, parseEscalationHours, ESCALATION_HOURS_KEY, DEFAULT_ESCALATION_HOURS } from '@/lib/cron-health/settings'
import { MONITORED_CRONS } from '@/lib/cron-health/registry'
import { isCronAudiencePreset, parseChannels, audienceTargetsForPreset } from '@/lib/cron-health/audiences'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { notifyAdmins } from '@/lib/notifications/admin-notify'

type CronSaveInput = { key: string; staleHours: number; failStreak: number; enabled: boolean; channels: string; audience: string }
type CronSaveEcho = { key: string; staleHours: number; failStreak: number; enabled: boolean; channels: string; audience: string }

/** Save per-cron alert thresholds + mute (app_settings) and the master on/off
 *  (notification_registry.enabled for cron.health_alert). Gated to Super Admin /
 *  Department Manager (settings-edit). Client-sent `key`s are mapped to registry
 *  entries server-side — we never trust client-provided app_settings key names. */
export async function saveCronHealthSettings(input: {
  masterEnabled: boolean
  retentionDays: number
  escalationHours: number
  crons: CronSaveInput[]
}): Promise<{ ok: true; crons: CronSaveEcho[]; retentionDays: number; escalationHours: number } | { error: string }> {
  const editGate = await requireSettingsEditAction()
  if (!editGate.ok) return { error: editGate.error }

  const limit = await gate('default_server_action', `user:${editGate.access.userId}`, {
    userId: editGate.access.userId,
    resourceType: 'cron',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  // Map each client key → the registry entry; ignore unknown keys. Clamp values.
  const byKey = new Map(MONITORED_CRONS.map((c) => [c.key, c]))
  const nowIso = new Date().toISOString()
  const rows: { key: string; value: string; updated_at: string }[] = []
  const echo: CronSaveEcho[] = []
  for (const ci of input.crons ?? []) {
    const cron = byKey.get(ci.key)
    if (!cron) continue
    // Fall back to the CRON's cadence-aware default, not the global 30/2 —
    // otherwise a Save with an out-of-range value would silently persist '30'
    // over a weekly cron's 192h default (design-review C1).
    const staleHours = parseStaleHours(String(ci.staleHours), cron.defaultStaleHours)
    const failStreak = parseFailStreak(String(ci.failStreak), cron.defaultFailStreak)
    const enabled = ci.enabled === true
    // Normalise channels to a canonical stored string ('' = default = both). An
    // invalid/blank submit stores '' rather than a bad value. Coerce to string
    // first (parseChannels does `.split`) so a hand-crafted non-string POST can't throw.
    const parsedCh = parseChannels(typeof ci.channels === 'string' ? ci.channels : undefined)
    const channels = parsedCh ? parsedCh.join(',') : ''
    // Validate the audience preset against the pure map ('' = default = registry).
    const audience = isCronAudiencePreset(ci.audience) ? ci.audience : ''
    rows.push(
      { key: cron.staleHoursKey, value: String(staleHours), updated_at: nowIso },
      { key: cron.failStreakKey, value: String(failStreak), updated_at: nowIso },
      { key: cron.enabledKey, value: enabled ? 'true' : 'false', updated_at: nowIso },
      { key: cron.channelsKey, value: channels, updated_at: nowIso },
      { key: cron.audienceKey, value: audience, updated_at: nowIso },
    )
    echo.push({ key: cron.key, staleHours, failStreak, enabled, channels, audience })
  }
  // Guard on the per-cron rows BEFORE adding the always-present retention row —
  // otherwise `rows` is never empty and a malformed/empty submit (no recognized
  // crons) would silently "succeed" without persisting any thresholds.
  if (echo.length === 0) return { error: 'No known crons to save.' }
  const retentionDays = parseRetentionDays(String(input.retentionDays), DEFAULT_RETENTION_DAYS)
  rows.push({ key: 'cron.run_details_retention_days', value: String(retentionDays), updated_at: nowIso })
  const escalationHours = parseEscalationHours(String(input.escalationHours), DEFAULT_ESCALATION_HOURS)
  rows.push({ key: ESCALATION_HOURS_KEY, value: String(escalationHours), updated_at: nowIso })

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: e1 } = await (supabase as any).from('app_settings').upsert(rows, { onConflict: 'key' })
  if (e1) return { error: 'Could not save the thresholds.' }

  // Service-role client: RBAC already confirmed above, so we bypass RLS on
  // notification_registry (consistent with the dispatcher's service-role path).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: e2 } = await (createAdminClient() as any)
    .from('notification_registry')
    .update({ enabled: input.masterEnabled })
    .eq('source', 'admin')
    .eq('key', 'cron.health_alert')
  if (e2) return { error: 'Could not update the alert switch.' }

  void logAuditEvent({
    action: AUDIT_ACTIONS.settings.updated,
    resourceType: 'cron',
    metadata: { area: 'cron_health_alerts', masterEnabled: input.masterEnabled, retentionDays, escalationHours, crons: echo },
  }).catch(() => {})

  // Echo normalized (clamped) values so the client can reflect what was stored.
  return { ok: true, crons: echo, retentionDays, escalationHours }
}

/** Fire a clearly-marked test cron-health alert routed through the given cron's
 *  currently-selected channels/audience, so an admin can verify routing without
 *  waiting for a real failure. Settings-edit gated + rate-limited. Respects the
 *  master switch (notifyAdmins self-gates on the registry `enabled` flag) but
 *  intentionally ignores the per-cron mute — this is an explicit test action. */
export async function sendTestCronAlert(input: {
  key: string
  channels: string
  audience: string
}): Promise<{ ok: true } | { error: string }> {
  const editGate = await requireSettingsEditAction()
  if (!editGate.ok) return { error: editGate.error }

  const limit = await gate('default_server_action', `user:${editGate.access.userId}`, {
    userId: editGate.access.userId,
    resourceType: 'cron',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const cron = MONITORED_CRONS.find((c) => c.key === input.key)
  if (!cron) return { error: 'Unknown cron.' }

  // Master switch guard — notifyAdmins would silently no-op if disabled, so tell
  // the admin instead of leaving them wondering why nothing arrived.
  const meta = await getNotificationMeta('admin', 'cron.health_alert')
  if (!meta.enabled) return { error: 'Cron health alerts are turned off (master switch). Turn them on to send a test.' }

  // Validate the client-selected routing exactly like saveCronHealthSettings.
  const restrictChannels = parseChannels(typeof input.channels === 'string' ? input.channels : undefined)
  const audienceOverride = isCronAudiencePreset(input.audience) ? audienceTargetsForPreset(input.audience) : undefined

  await notifyAdmins({
    allFailed: 'queue',
    type: 'cron.health_alert',
    priority: 'low',
    resourceType: 'cron',
    title: `[TEST] ${cron.label} cron-health alert`,
    body: `This is a test of the ${cron.label} cron-health alert routing. No action needed — if you received this, the alert channel/audience for this job is working.`,
    payload: { job: cron.key, test: true },
    restrictChannels,
    audienceOverride,
  })

  void logAuditEvent({
    action: AUDIT_ACTIONS.settings.cron_test_alert,
    resourceType: 'cron',
    metadata: { area: 'cron_health_alerts', testAlert: cron.key, channels: input.channels, audience: input.audience },
  }).catch(() => {})

  return { ok: true }
}

/** Snooze one cron's alerts for N hours (hours <= 0 clears). While snoozed the
 *  watchdog skips FIRING for that job without consuming the episode, so a
 *  still-unhealthy job re-alerts as soon as the snooze lapses; recovery clears
 *  still flow. Settings-edit gated + rate-limited; takes effect immediately
 *  (independent of the Save button). */
export async function snoozeCronAlert(input: {
  key: string
  hours: number
}): Promise<{ ok: true; snoozedUntil: string | null } | { error: string }> {
  const editGate = await requireSettingsEditAction()
  if (!editGate.ok) return { error: editGate.error }

  const limit = await gate('default_server_action', `user:${editGate.access.userId}`, {
    userId: editGate.access.userId,
    resourceType: 'cron',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const cron = MONITORED_CRONS.find((c) => c.key === input.key)
  if (!cron) return { error: 'Unknown cron.' }

  const hours = parseSnoozeHours(Number(input.hours))
  const snoozedUntil = hours == null ? null : new Date(Date.now() + hours * 3600_000).toISOString()
  const nowIso = new Date().toISOString()

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).from('app_settings').upsert(
    { key: cron.snoozeUntilKey, value: snoozedUntil ?? '', updated_at: nowIso },
    { onConflict: 'key' },
  )
  if (error) return { error: 'Could not save the snooze.' }

  void logAuditEvent({
    action: AUDIT_ACTIONS.settings.cron_snooze,
    resourceType: 'cron',
    metadata: { area: 'cron_health_alerts', snooze: cron.key, hours: hours ?? 0, snoozedUntil },
  }).catch(() => {})

  return { ok: true, snoozedUntil }
}
