'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { setGrammarMode, setBudgetCap, addPilotTester, removePilotTester, getPilotTesters, getBudgetState, getGrammarMetricsThisMonth, getGrammarSpendHistory, type BudgetState, type PilotTesterRead, type PilotTesterAudit } from '@/lib/ai-grammar/settings'
import type { GrammarMetrics, GrammarSpendHistory } from '@/lib/ai-grammar/metrics'
import { assertActiveAccount } from '@/lib/ai-grammar/active'
import { parseModeStrict } from '@/lib/ai-grammar/modes'
import { isSwitchKey } from '@/lib/ai-grammar/kinds'
import { normalizeBudgetCap } from '@/lib/ai-grammar/budget-cap'
import { isKeySlotId, resetSlot, setFirstSlot, setSlotCap, setSlotLabel } from '@/lib/ai-grammar/key-pool'
import { ageHoursSince } from '@/lib/ai-grammar/batch-age'
import { requireSettingsEditAction, requireSuperAdminAction } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS, resolveAuditContext } from '@/lib/audit-log'
import { getAdminContext } from '@/lib/auth'
import { readOwnProfileEmail } from '@/lib/own-profile-email'
import { sendEmail } from '@/lib/notifications/email'
import { buildDisciplineNudgeDigestEmail } from '@/lib/notifications/templates'
import { TEST_BANNER } from '@/lib/notifications/test-email'
import { APP_URL } from '@/lib/discipline/nudge-core'
import {
  UIR_SHARING_ENABLED_KEY,
  UIR_SHARING_MIN_ROLE_KEY,
} from '@/lib/uir/sharing-settings'
import {
  CI_SHARING_ENABLED_KEY,
  CI_SHARING_MIN_ROLE_KEY,
} from '@/lib/critical-incidents/sharing-settings'
import {
  INSPECTION_SHARING_ENABLED_KEY,
  INSPECTION_SHARING_MIN_ROLE_KEY,
} from '@/lib/inspections/sharing-settings'
import {
  DISCIPLINE_AUTONUDGE_ENABLED_KEY,
  DISCIPLINE_AUTONUDGE_DAYS_KEY,
  DISCIPLINE_ESCALATION_DAYS_KEY,
  parseAutonudgeEnabled,
  parseDayCount,
  DISCIPLINE_AUTONUDGE_DAYS_DEFAULT,
  DISCIPLINE_ESCALATION_DAYS_DEFAULT,
} from '@/lib/discipline/settings'
import {
  SA_PAYROLL_REGULAR_DUTY_HOURS_KEY,
  SA_PAYROLL_POINT_EVENT_CREDIT_MINS_KEY,
  SA_PAYROLL_IDLE_MIN_GAP_MINS_KEY,
  SA_PAYROLL_OPEN_DUTY_NUDGE_HOURS_KEY,
  SA_PAYROLL_IDLE_ANOMALY_PCT_KEY,
  parseRegularDutyHours,
  parsePointEventCreditMins,
  parseIdleMinGapMins,
  parseOpenDutyNudgeHours,
  parseIdleAnomalyPct,
} from '@/lib/sa-payroll/settings'
import { PAYROLL_PERIOD_GRACE_DAYS_KEY, parseGraceDaysSetting } from '@/lib/payroll/period-auto-close'
import { TARGET_KEYS } from '@/lib/uir-stats/targets'
import { TARGET_KEYS as CI_TARGET_KEYS, isRealCalendarDate } from '@/lib/ci-stats/targets'
import {
  SETTINGS_TAB_FIELD,
  SETTINGS_TAB_KEYS,
  BOOL_TOGGLE_KEYS,
  isSettingsFormTab,
} from './settings-tab-keys'
import { UUID_RE } from '@/lib/uuid'

const SETTINGS_PATH = '/dashboard/admin/settings'
/** Free-text keys stored trimmed. */
const TRIMMED_KEYS: readonly string[] = ['doc201_training_officer_name', 'doc201_training_officer_phone']
const TARGETS_PATH = '/dashboard/admin/settings/uir-stats-targets'
const CI_TARGETS_PATH = '/dashboard/admin/settings/ci-stats-targets'
const CI_STATS_PAGE_PATH = '/dashboard/reports/securityassistant/critical-incident/stats'

export async function saveSettings(
  _prevState: { error?: string; success?: boolean },
  formData: FormData
): Promise<{ error?: string; success?: boolean }> {
  const gate = await requireSettingsEditAction()
  if (!gate.ok) return { error: gate.error }

  // SettingsForm mounts only the active tab's fields, so write only that tab's keys — writing
  // the rest would blank them (see settings-tab-keys.ts).
  const tab = formData.get(SETTINGS_TAB_FIELD)
  if (!isSettingsFormTab(tab)) {
    return { error: 'Could not tell which settings tab was being saved. Reload the page and try again.' }
  }
  const tabKeys: readonly string[] = SETTINGS_TAB_KEYS[tab]
  if (tab === 'notifications') {
    // The training officer shown in the security licence notices: free text, so it is bounded here (empty is allowed = the Guard Guide contact).
    const name = String(formData.get('doc201_training_officer_name') ?? '').trim()
    const phone = String(formData.get('doc201_training_officer_phone') ?? '').trim()
    if (name.length > 80) return { error: 'The training officer name must be 80 characters or fewer.' }
    if (phone.length > 20 || !/^[0-9+ ]*$/.test(phone)) {
      return { error: 'The training officer phone may only hold digits, spaces and + (20 characters at most).' }
    }
  }
  const supabase = await createClient()

  // Read current values so we can audit which keys actually changed (names
  // only — never log secret values like the SMS API key / Viber token).
  const { data: existingRows } = await supabase
    .from('app_settings')
    .select('key, value')
    .in('key', [...tabKeys])
  const existing = Object.fromEntries(
    ((existingRows ?? []) as { key: string; value: string }[]).map((r) => [r.key, r.value]),
  )

  const updates = tabKeys.map((key) => {
    let value = (formData.get(key) as string) ?? ''
    if (TRIMMED_KEYS.includes(key)) value = value.trim()
    if (BOOL_TOGGLE_KEYS.includes(key)) value = value === 'on' || value === 'true' ? 'true' : 'false'
    return { key, value, updated_at: new Date().toISOString() }
  })
  const changedKeys = updates.filter((u) => (existing[u.key] ?? '') !== u.value).map((u) => u.key)

  const { error } = await supabase
    .from('app_settings')
    .upsert(updates, { onConflict: 'key' })

  if (error) return { error: error.message }
  if (changedKeys.length > 0) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.settings.updated,
      resourceType: 'app_settings',
      metadata: { changedKeys },
    })
  }
  revalidatePath(SETTINGS_PATH)
  return { success: true }
}

export async function saveUirSharingSettings(
  _prev: { error?: string; success?: boolean },
  formData: FormData,
): Promise<{ error?: string; success?: boolean }> {
  const gate = await requireSettingsEditAction()
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()
  const enabled = formData.get('uir_public_sharing_enabled') === 'on' ? 'true' : 'false'
  const minRole = formData.get('uir_public_sharing_min_role') === 'admin' ? 'admin' : 'sa'
  const updates = [
    { key: UIR_SHARING_ENABLED_KEY, value: enabled, updated_at: new Date().toISOString() },
    { key: UIR_SHARING_MIN_ROLE_KEY, value: minRole, updated_at: new Date().toISOString() },
  ]
  const { error } = await supabase.from('app_settings').upsert(updates, { onConflict: 'key' })
  if (error) return { error: error.message }
  await logAuditEvent({
    action: AUDIT_ACTIONS.settings.sharing_updated,
    resourceType: 'app_settings',
    metadata: { scope: 'uir', enabled, minRole },
  })
  revalidatePath(SETTINGS_PATH)
  return { success: true }
}

/**
 * The five UIR-statistics targets (spec §5). Written back in the SAME units the
 * seed migration used — the three shares as 0..1 decimals — because parseTargets
 * and every gauge read them raw.
 *
 * Validation rejects rather than falls back. parseTargets' per-key fallback is a
 * READ-side safety net for a row somebody edited in the SQL console; on the write
 * side, silently storing 2.0 because the admin typed "two" would be a lie told to
 * the person who is allowed to change it.
 */
export async function saveUirStatsTargets(
  _prev: { error?: string; success?: boolean },
  formData: FormData,
): Promise<{ error?: string; success?: boolean }> {
  const gate = await requireSettingsEditAction()
  if (!gate.ok) return { error: gate.error }

  const num = (name: string): number | null => {
    const raw = String(formData.get(name) ?? '').trim()
    if (!raw) return null
    const n = Number(raw)
    return Number.isFinite(n) ? n : null
  }

  const perGuardDay = num('per_guard_day')
  const within24h = num('within_24h_pct')
  const photoRate = num('photo_rate_pct')
  const agencyRb = num('agency_notified_rb_pct')
  const pendingAlert = num('pending_alert')

  if (perGuardDay === null || perGuardDay <= 0 || perGuardDay > 100) {
    return { error: 'UIRs per guard-day must be a number greater than 0 and no more than 100.' }
  }
  for (const [label, v] of [['Decided within 24 h', within24h], ['Reports with photos', photoRate], ['Red + Blue agency-notified', agencyRb]] as const) {
    if (v === null || v < 0 || v > 100) return { error: `${label} must be a percentage between 0 and 100.` }
  }
  if (pendingAlert === null || !Number.isInteger(pendingAlert) || pendingAlert < 1) {
    return { error: 'The pending alert level must be a whole number of 1 or more.' }
  }

  const now = new Date().toISOString()
  const updates = [
    { key: TARGET_KEYS.perGuardDay, value: String(perGuardDay), updated_at: now },
    // Stored 0..1, entered 0..100. Rounded to four places so 0.8 does not become
    // 0.8000000000000001 and make every later diff of this row look like an edit.
    { key: TARGET_KEYS.within24h, value: String(Number(((within24h as number) / 100).toFixed(4))), updated_at: now },
    { key: TARGET_KEYS.photoRate, value: String(Number(((photoRate as number) / 100).toFixed(4))), updated_at: now },
    { key: TARGET_KEYS.agencyNotifiedRb, value: String(Number(((agencyRb as number) / 100).toFixed(4))), updated_at: now },
    { key: TARGET_KEYS.pendingAlert, value: String(pendingAlert), updated_at: now },
  ]

  const supabase = await createClient()
  const { error } = await supabase.from('app_settings').upsert(updates, { onConflict: 'key' })
  if (error) return { error: error.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.settings.updated,
    resourceType: 'app_settings',
    metadata: { scope: 'uir_stats_targets', changedKeys: updates.map((u) => u.key) },
  })
  revalidatePath(SETTINGS_PATH)
  revalidatePath(TARGETS_PATH)
  return { success: true }
}

/**
 * The seven Critical Incident Statistics targets + the delivery-lag measurement
 * start date (spec, D17d in the AMENDMENTS file: mirror saveUirStatsTargets's
 * shape exactly, not saveUirSharingSettings). Six numeric fields are written
 * back in the SAME units the seed migration used — the five shares as 0..1
 * decimals, `resolve_days`/`email_days` as whole days — because loadCiTargets /
 * resolveTargets and every gauge read them raw. `delivery_lag_from` is a date
 * string, not a share, and is validated + stored as-is.
 */
export async function saveCiStatsTargets(
  _prev: { error?: string; success?: boolean },
  formData: FormData,
): Promise<{ error?: string; success?: boolean }> {
  const gate = await requireSettingsEditAction()
  if (!gate.ok) return { error: gate.error }

  const num = (name: string): number | null => {
    const raw = String(formData.get(name) ?? '').trim()
    if (!raw) return null
    const n = Number(raw)
    return Number.isFinite(n) ? n : null
  }

  const resolveDays = num('resolve_days')
  const resolvedWithinShare = num('resolved_within_share_pct')
  const emailDays = num('email_days')
  const filedWithin24h = num('filed_within_24h_pct')
  const cctvForm = num('cctv_form_pct')
  const photoRate = num('photo_rate_pct')
  const timeSpent = num('time_spent_pct')
  const delayFrom = String(formData.get('delivery_lag_from') ?? '').trim()

  if (resolveDays === null || !Number.isInteger(resolveDays) || resolveDays < 1 || resolveDays > 90) {
    return { error: 'Resolve within (days) must be a whole number between 1 and 90.' }
  }
  if (emailDays === null || !Number.isInteger(emailDays) || emailDays < 0 || emailDays > 30) {
    return { error: 'Email the client within (days) must be a whole number between 0 and 30.' }
  }
  for (const [label, v] of [
    ['Resolved within target', resolvedWithinShare], ['Filed within 24 h', filedWithin24h],
    ['CCTV request form on file', cctvForm], ['Photos attached', photoRate], ['Time spent filled', timeSpent],
  ] as const) {
    if (v === null || v < 0 || v > 100) return { error: `${label} must be a percentage between 0 and 100.` }
  }
  if (!isRealCalendarDate(delayFrom)) {
    return { error: 'Delivery-lag start must be a real date (YYYY-MM-DD).' }
  }

  const now = new Date().toISOString()
  // Rounded to four places so 0.8 does not become 0.8000000000000001 and make
  // every later diff of this row look like an edit (same reasoning as UIR's).
  const pct = (v: number) => String(Number((v / 100).toFixed(4)))
  const updates: { key: string; value: string; updated_at: string }[] = [
    { key: CI_TARGET_KEYS.resolve_days, value: String(resolveDays), updated_at: now },
    { key: CI_TARGET_KEYS.resolved_within_share, value: pct(resolvedWithinShare as number), updated_at: now },
    { key: CI_TARGET_KEYS.email_days, value: String(emailDays), updated_at: now },
    { key: CI_TARGET_KEYS.filed_within_24h, value: pct(filedWithin24h as number), updated_at: now },
    { key: CI_TARGET_KEYS.cctv_form, value: pct(cctvForm as number), updated_at: now },
    { key: CI_TARGET_KEYS.photo_rate, value: pct(photoRate as number), updated_at: now },
    { key: CI_TARGET_KEYS.time_spent, value: pct(timeSpent as number), updated_at: now },
    { key: CI_TARGET_KEYS.delivery_lag_from, value: delayFrom, updated_at: now },
  ]

  const supabase = await createClient()
  const { error } = await supabase.from('app_settings').upsert(updates, { onConflict: 'key' })
  if (error) return { error: error.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.settings.updated,
    resourceType: 'app_settings',
    metadata: { scope: 'ci_stats_targets', changedKeys: updates.map((u) => u.key) },
  })
  revalidatePath(SETTINGS_PATH)
  revalidatePath(CI_TARGETS_PATH)
  revalidatePath(CI_STATS_PAGE_PATH)
  return { success: true }
}
export async function saveInspectionSharingSettings(
  _prev: { error?: string; success?: boolean },
  formData: FormData,
): Promise<{ error?: string; success?: boolean }> {
  const gate = await requireSettingsEditAction()
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()
  const enabled = formData.get('inspection_public_sharing_enabled') === 'on' ? 'true' : 'false'
  const minRole = formData.get('inspection_public_sharing_min_role') === 'admin' ? 'admin' : 'sa'
  const updates = [
    { key: INSPECTION_SHARING_ENABLED_KEY, value: enabled, updated_at: new Date().toISOString() },
    { key: INSPECTION_SHARING_MIN_ROLE_KEY, value: minRole, updated_at: new Date().toISOString() },
  ]
  const { error } = await supabase.from('app_settings').upsert(updates, { onConflict: 'key' })
  if (error) return { error: error.message }
  await logAuditEvent({
    action: AUDIT_ACTIONS.settings.sharing_updated,
    resourceType: 'app_settings',
    metadata: { scope: 'inspection', enabled, minRole },
  })
  revalidatePath(SETTINGS_PATH)
  return { success: true }
}

export async function saveCiSharingSettings(
  _prev: { error?: string; success?: boolean },
  formData: FormData,
): Promise<{ error?: string; success?: boolean }> {
  const gate = await requireSettingsEditAction()
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()
  const enabled = formData.get('ci_public_sharing_enabled') === 'on' ? 'true' : 'false'
  const minRole = formData.get('ci_public_sharing_min_role') === 'admin' ? 'admin' : 'sa'
  const updates = [
    { key: CI_SHARING_ENABLED_KEY, value: enabled, updated_at: new Date().toISOString() },
    { key: CI_SHARING_MIN_ROLE_KEY, value: minRole, updated_at: new Date().toISOString() },
  ]
  const { error } = await supabase.from('app_settings').upsert(updates, { onConflict: 'key' })
  if (error) return { error: error.message }
  await logAuditEvent({
    action: AUDIT_ACTIONS.settings.sharing_updated,
    resourceType: 'app_settings',
    metadata: { scope: 'ci', enabled, minRole },
  })
  revalidatePath(SETTINGS_PATH)
  return { success: true }
}

export async function saveDisciplineAutonudgeSettings(
  _prev: { error?: string; success?: boolean },
  formData: FormData,
): Promise<{ error?: string; success?: boolean }> {
  const gate = await requireSettingsEditAction()
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()

  const enabled = parseAutonudgeEnabled(formData.get(DISCIPLINE_AUTONUDGE_ENABLED_KEY) as string | null)
  const autonudgeDays = parseDayCount(formData.get(DISCIPLINE_AUTONUDGE_DAYS_KEY) as string | null, DISCIPLINE_AUTONUDGE_DAYS_DEFAULT)
  const escalationDays = parseDayCount(formData.get(DISCIPLINE_ESCALATION_DAYS_KEY) as string | null, DISCIPLINE_ESCALATION_DAYS_DEFAULT)

  const now = new Date().toISOString()
  const updates = [
    { key: DISCIPLINE_AUTONUDGE_ENABLED_KEY, value: enabled ? 'true' : 'false', updated_at: now },
    { key: DISCIPLINE_AUTONUDGE_DAYS_KEY, value: String(autonudgeDays), updated_at: now },
    { key: DISCIPLINE_ESCALATION_DAYS_KEY, value: String(escalationDays), updated_at: now },
  ]
  const { error } = await supabase.from('app_settings').upsert(updates, { onConflict: 'key' })
  if (error) return { error: error.message }
  await logAuditEvent({
    action: AUDIT_ACTIONS.settings.updated,
    resourceType: 'app_settings',
    metadata: { changedKeys: updates.map((u) => u.key) },
  })
  revalidatePath(SETTINGS_PATH)
  return { success: true }
}

/** Send the CURRENT admin a sample stalled-case auto-nudge digest so they can
 *  verify the template + deliverability without waiting for a real stalled case.
 *  Diagnostic: bypasses the global email pause (ignorePause), logged as a test
 *  copy. Real nudge audience/prefs are NOT exercised — this is a rendering +
 *  delivery test to yourself only. */
export async function sendDisciplineNudgeTestEmail(): Promise<{ ok?: true; sentTo?: string; error?: string }> {
  try {
    const gate = await requireSettingsEditAction()
    if (!gate.ok) return { error: gate.error }
    if (process.env.EMAIL_NOTIFICATIONS_ENABLED !== 'true')
      return { error: 'Email notifications are disabled (EMAIL_NOTIFICATIONS_ENABLED is off).' }
    if (!process.env.RESEND_API_KEY)
      return { error: 'Email provider not configured (RESEND_API_KEY missing).' }

    const { userId } = await getAdminContext()
    const own = await readOwnProfileEmail(userId)
    if ('failed' in own) return { error: "Couldn't read your email address. Nothing was sent. Try again." }
    const email = own.email
    if (!email) return { error: 'Your account has no email address on file.' }

    const sample = [
      { guardName: 'Sample Guard A', blotter: 'IAS-SAMPLE-1' },
      { guardName: 'Sample Guard B', blotter: 'IAS-SAMPLE-2' },
    ]
    const { subject, html } = buildDisciplineNudgeDigestEmail(sample, {
      appUrl: APP_URL, recipientId: userId, actorName: 'Eaglewatch (test send)',
    })
    const res = await sendEmail({
      to: email, subject: `[TEST] ${subject}`, html: `${TEST_BANNER}${html}`,
      ignorePause: true,
      log: { source: 'test', kind: 'discipline.nudge.test_copy' },
    })
    if (!res.ok) return { error: res.error }

    await logAuditEvent({
      action: AUDIT_ACTIONS.discipline.email_test,
      resourceType: 'app_settings',
      metadata: { to: email, sampleCases: sample.length },
    }).catch(() => {})
    return { ok: true, sentTo: email }
  } catch (e) {
    const err = e as { digest?: string; message?: string }
    if (err?.digest?.startsWith('NEXT_REDIRECT')) throw e
    return { error: err?.message ?? 'Test send failed' }
  }
}

export async function saveSaPayrollSettings(
  _prev: { error?: string; success?: boolean },
  formData: FormData,
): Promise<{ error?: string; success?: boolean }> {
  const gate = await requireSettingsEditAction()
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()

  const updates = [
    {
      key: SA_PAYROLL_REGULAR_DUTY_HOURS_KEY,
      value: String(parseRegularDutyHours(formData.get(SA_PAYROLL_REGULAR_DUTY_HOURS_KEY) as string)),
    },
    {
      key: SA_PAYROLL_POINT_EVENT_CREDIT_MINS_KEY,
      value: String(parsePointEventCreditMins(formData.get(SA_PAYROLL_POINT_EVENT_CREDIT_MINS_KEY) as string)),
    },
    {
      key: SA_PAYROLL_IDLE_MIN_GAP_MINS_KEY,
      value: String(parseIdleMinGapMins(formData.get(SA_PAYROLL_IDLE_MIN_GAP_MINS_KEY) as string)),
    },
    {
      key: SA_PAYROLL_OPEN_DUTY_NUDGE_HOURS_KEY,
      value: String(parseOpenDutyNudgeHours(formData.get(SA_PAYROLL_OPEN_DUTY_NUDGE_HOURS_KEY) as string)),
    },
    {
      key: SA_PAYROLL_IDLE_ANOMALY_PCT_KEY,
      value: String(parseIdleAnomalyPct(formData.get(SA_PAYROLL_IDLE_ANOMALY_PCT_KEY) as string)),
    },
    {
      // Whole days 0-60; blank or invalid saves the documented default (5), like the parsers above.
      key: PAYROLL_PERIOD_GRACE_DAYS_KEY,
      value: String(parseGraceDaysSetting(formData.get(PAYROLL_PERIOD_GRACE_DAYS_KEY) as string | null)),
    },
  ].map((u) => ({ ...u, updated_at: new Date().toISOString() }))

  // Read the stored values first so the audit shows what changed and from what to what
  // (these six are plain numbers, not secrets, so values are safe to log here).
  const { data: existingRows, error: readError } = await supabase
    .from('app_settings')
    .select('key, value')
    .in('key', updates.map((u) => u.key))
  const existing = Object.fromEntries(
    ((existingRows ?? []) as { key: string; value: string }[]).map((r) => [r.key, r.value]),
  )
  // A failed read means we cannot tell what changed: list every key with an unknown old value.
  const changed = readError ? updates : updates.filter((u) => (existing[u.key] ?? null) !== u.value)

  // Write only the keys this save changed, each as a compare-and-swap against the value we read: a key
  // another admin changed since our read is reported as a conflict instead of overwritten, and the audit
  // below lists only rows we really replaced, so its "old" is always the value that was replaced.
  // A failed read cannot compare anything, so `changed` is every key and all are upserted (old unknown).
  let written = changed
  const conflicts: string[] = []
  let writeError: string | null = null
  if (changed.length > 0 && readError) {
    const { error } = await supabase.from('app_settings').upsert(changed, { onConflict: 'key' })
    if (error) return { error: error.message }
  } else if (changed.length > 0) {
    written = []
    for (const u of changed) {
      const old = existing[u.key] ?? null
      const row = { value: u.value, updated_at: u.updated_at }
      const res = old === null
        ? await supabase.from('app_settings').insert({ key: u.key, ...row }).select('key')
        : await supabase.from('app_settings').update(row).eq('key', u.key).eq('value', old).select('key')
      if (res.error) {
        // Another admin created the row first (unique violation) is a conflict; anything else is a failure.
        if (old === null && res.error.code === '23505') conflicts.push(u.key)
        else { writeError = res.error.message; break }
      } else if (old !== null && (res.data?.length ?? 0) === 0) {
        conflicts.push(u.key)
      } else {
        written.push(u)
      }
    }
  }

  if (written.length > 0) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.settings.updated,
      resourceType: 'app_settings',
      metadata: {
        changedKeys: written.map((u) => u.key),
        changes: Object.fromEntries(
          written.map((u) => [u.key, { old: readError ? null : (existing[u.key] ?? null), new: u.value }]),
        ),
        ...(readError ? { old_unknown: true } : {}),
      },
    })
  }
  if (writeError || conflicts.length > 0) {
    // Keys saved before the failure stay saved (and audited): say so, and refresh the page to show them.
    const saved = written.length > 0 ? ` Saved: ${written.map((u) => u.key).join(', ')}.` : ''
    revalidatePath(SETTINGS_PATH)
    return {
      error: writeError
        ? `${writeError}${saved}`
        : `Another admin changed ${conflicts.join(', ')} at the same time. Reload the page to see the current values, then try again.${saved}`,
    }
  }
  revalidatePath(SETTINGS_PATH)
  return { success: true }
}

/** AI grammar switch (spec D5/D7, §17.4.1): super admins only, audited.
 *  P1-1: `assertActiveAccount()` runs FIRST, before the role gate — an
 *  inactive account that still carries the super-admin role must never
 *  reach `requireSuperAdminAction()`, let alone the service-role write
 *  behind it (spec §17.4.6). Denials return { error } like the sibling
 *  actions in this file. */
export async function saveAiGrammarMode(key: string, mode: string): Promise<{ error?: string; success?: boolean }> {
  const active = await assertActiveAccount()
  if (!active.ok) return { error: active.error }
  const gate = await requireSuperAdminAction()
  if (!gate.ok) return { error: gate.error }
  if (!isSwitchKey(key)) return { error: 'Unknown switch.' }
  const parsed = parseModeStrict(mode)
  if (!parsed) return { error: 'Unknown mode.' }
  const r = await setGrammarMode(key, parsed, gate.userId)
  if (!r.ok) return { error: r.error }
  await logAuditEvent({
    action: AUDIT_ACTIONS.ai_grammar.switch,
    resourceType: 'ai_grammar_switches',
    metadata: { kind: key, before: r.before, after: parsed },
  })
  // No revalidatePath: the tab already shows the new mode optimistically, and
  // a full settings re-render per click is the slow-button trap (CLAUDE.md).
  // The page is dynamic, so the next navigation reads fresh data.
  return { success: true }
}

/** The audit context the pilot-tester RPCs record in the same transaction as the change. Resolved BEFORE the call; a session that
 *  cannot be resolved (or is not the gated caller) is refused here, definite and retriable, as the RPC refuses 'anonymous'/'system'. */
async function pilotTesterAudit(callerId: string): Promise<PilotTesterAudit | null> {
  const { actor, ip, userAgent } = await resolveAuditContext()
  const role = actor.role ?? 'system'
  if (role !== 'super_admin' || actor.id !== callerId) return null // a demotion since the gate resolves to another role: refuse
  return { actor_email: actor.email ?? null, actor_role: role, ip, user_agent: userAgent }
}
const PILOT_AUDIT_FAILED = 'Could not record the change. Please try again.'

/** Pilot-tester list (#2546): who gets 'pilot' switches besides super admins. Super admins only, audited; same gates and ordering as
 *  saveAiGrammarMode. Returns the fresh list (or its unavailable state) so the tab can repaint without a full page refresh. */
export async function addAiGrammarPilotTester(userId: string): Promise<{ error?: string; success?: boolean; roster?: PilotTesterRead }> {
  const active = await assertActiveAccount()
  if (!active.ok) return { error: active.error }
  const gate = await requireSuperAdminAction()
  if (!gate.ok) return { error: gate.error }
  if (typeof userId !== 'string' || !UUID_RE.test(userId)) return { error: 'Pick an account.' }
  const audit = await pilotTesterAudit(gate.userId)
  if (!audit) return { error: PILOT_AUDIT_FAILED }
  const r = await addPilotTester(userId, gate.userId, audit)
  if (!r.ok) return { error: r.error }
  return { success: true, roster: await getPilotTesters() }
}

/** Re-reads the roster: the tab calls it when it opens (the list is not revalidated), to retry an unavailable read and to recover after a rejected add/remove. */
export async function loadAiGrammarPilotTesters(): Promise<{ error?: string; roster?: PilotTesterRead }> {
  const active = await assertActiveAccount()
  if (!active.ok) return { error: active.error }
  const gate = await requireSuperAdminAction()
  if (!gate.ok) return { error: gate.error }
  return { roster: await getPilotTesters() }
}

export async function removeAiGrammarPilotTester(userId: string): Promise<{ error?: string; success?: boolean; roster?: PilotTesterRead }> {
  const active = await assertActiveAccount()
  if (!active.ok) return { error: active.error }
  const gate = await requireSuperAdminAction()
  if (!gate.ok) return { error: gate.error }
  if (typeof userId !== 'string' || !UUID_RE.test(userId)) return { error: 'Unknown account.' }
  const audit = await pilotTesterAudit(gate.userId)
  if (!audit) return { error: PILOT_AUDIT_FAILED }
  const r = await removePilotTester(userId, gate.userId, audit)
  if (!r.ok) return { error: r.error }
  return { success: true, roster: await getPilotTesters() }
}

/** Monthly budget cap (spec O1, §17.4.2): super admins only, audited.
 *  P1-1: same active-account-first ordering as saveAiGrammarMode. The value is
 *  validated HERE (finite, 0..MAX, rounded to cents) — never trust the client. */
export async function saveAiGrammarBudget(capUsd: number): Promise<{ error?: string; success?: boolean }> {
  const active = await assertActiveAccount()
  if (!active.ok) return { error: active.error }
  const gate = await requireSuperAdminAction()
  if (!gate.ok) return { error: gate.error }
  const v = normalizeBudgetCap(capUsd)
  if (!v.ok) return { error: v.error }
  const r = await setBudgetCap(v.capUsd, gate.userId)
  if (!r.ok) return { error: r.error }
  await logAuditEvent({ action: AUDIT_ACTIONS.ai_grammar.budget, resourceType: 'ai_grammar_budget', metadata: { before: r.before, after: v.capUsd } })
  revalidatePath(SETTINGS_PATH)
  return { success: true }
}

/** Monthly cap of one API account (plan Task 17): super admins only, audited; same gates and ordering as saveAiGrammarBudget. */
export async function saveAiGrammarSlotCap(slot: number, capUsd: number): Promise<{ error?: string; success?: boolean }> {
  const active = await assertActiveAccount()
  if (!active.ok) return { error: active.error }
  const gate = await requireSuperAdminAction()
  if (!gate.ok) return { error: gate.error }
  if (!isKeySlotId(slot)) return { error: 'Unknown account.' }
  const r = await setSlotCap(slot, capUsd, gate.userId)
  if (!r.ok) return { error: r.error }
  await logAuditEvent({ action: AUDIT_ACTIONS.ai_grammar.slot_cap, resourceType: 'ai_grammar_key_slots', metadata: { slot, before: r.before, after: Math.round(capUsd * 100) / 100 } })
  revalidatePath(SETTINGS_PATH)
  return { success: true }
}

/** Puts an exhausted API account back in rotation now (e.g. after topping it up): super admins only, audited. */
export async function resetAiGrammarSlot(slot: number): Promise<{ error?: string; success?: boolean }> {
  const active = await assertActiveAccount()
  if (!active.ok) return { error: active.error }
  const gate = await requireSuperAdminAction()
  if (!gate.ok) return { error: gate.error }
  if (!isKeySlotId(slot)) return { error: 'Unknown account.' }
  const r = await resetSlot(slot, gate.userId)
  if (!r.ok) return { error: r.error }
  await logAuditEvent({ action: AUDIT_ACTIONS.ai_grammar.slot_reset, resourceType: 'ai_grammar_key_slots', metadata: { slot } })
  revalidatePath(SETTINGS_PATH)
  return { success: true }
}

/** Which API account the AI check uses FIRST (the other becomes the fallback): super admins only, audited; same gates and ordering as saveAiGrammarSlotCap. */
export async function saveAiGrammarSlotFirst(slot: number): Promise<{ error?: string; success?: boolean }> {
  const active = await assertActiveAccount()
  if (!active.ok) return { error: active.error }
  const gate = await requireSuperAdminAction()
  if (!gate.ok) return { error: gate.error }
  if (!isKeySlotId(slot)) return { error: 'Unknown account.' }
  const r = await setFirstSlot(slot, gate.userId)
  if (!r.ok) return { error: r.error }
  await logAuditEvent({ action: AUDIT_ACTIONS.ai_grammar.slot_first, resourceType: 'ai_grammar_key_slots', metadata: { slot, before: r.before, after: r.after } })
  revalidatePath(SETTINGS_PATH)
  return { success: true }
}

/** Renames an API account (shown in Settings, the McDo progress panel and the "ran out of credit" notice): super admins only, audited; the name is validated server-side (1 to 40 characters). */
export async function saveAiGrammarSlotLabel(slot: number, label: string): Promise<{ error?: string; success?: boolean }> {
  const active = await assertActiveAccount()
  if (!active.ok) return { error: active.error }
  const gate = await requireSuperAdminAction()
  if (!gate.ok) return { error: gate.error }
  if (!isKeySlotId(slot)) return { error: 'Unknown account.' }
  const r = await setSlotLabel(slot, label, gate.userId)
  if (!r.ok) return { error: r.error }
  await logAuditEvent({ action: AUDIT_ACTIONS.ai_grammar.slot_label, resourceType: 'ai_grammar_key_slots', metadata: { slot, before: r.before, after: r.after } })
  revalidatePath(SETTINGS_PATH)
  return { success: true }
}

/** Manually release a batch stuck 'unknown' for > 48h after checking the
 *  Claude Console by hand (spec §17.4.3) — super admins only, audited.
 *  P1-1: active-account-first. P1-7: the ENTIRE eligibility check +
 *  zero-and-fail write is ONE call to `ai_grammar_release_unknown_batch` —
 *  never select-then-loop-then-update in TS, which would race the collect
 *  cron's adoption UPDATE. */
export async function releaseUnknownGrammarBatch(batchId: string): Promise<{ error?: string; success?: boolean; releasedUsd?: number; stale?: boolean; budget?: BudgetState; metrics?: GrammarMetrics; spendHistory?: GrammarSpendHistory }> {
  const active = await assertActiveAccount()
  if (!active.ok) return { error: active.error }
  const gate = await requireSuperAdminAction()
  if (!gate.ok) return { error: gate.error }
  if (typeof batchId !== 'string' || !UUID_RE.test(batchId)) return { error: 'Unknown batch.' }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = createAdminClient() as any
  // Best-effort read of the batch's state + age BEFORE the release, for the
  // audit trail. It never decides eligibility (the RPC does, atomically).
  const { data: batch } = await db.from('ai_grammar_batches').select('created_at, status').eq('id', batchId).maybeSingle()
  const { data: releasedUsd, error } = await db.rpc('ai_grammar_release_unknown_batch', { p_batch_id: batchId, p_actor: gate.userId })
  if (error) {
    if (error.code === '22023' || /not an eligible unknown batch/.test(error.message ?? '')) {
      // The list on screen is out of date — refresh it (this response carries the re-render).
      revalidatePath(SETTINGS_PATH)
      return { error: 'This batch was already settled or is too new to release.', stale: true }
    }
    return { error: 'Could not release this batch. Try again in a moment.' }
  }
  await logAuditEvent({
    action: AUDIT_ACTIONS.ai_grammar.batch_release, resourceType: 'ai_grammar_batches', resourceId: batchId,
    metadata: {
      released_by: gate.userId, released_usd: releasedUsd,
      batch_status: batch?.status ?? null,
      batch_created_at: batch?.created_at ?? null,
      batch_age_hours: batch?.created_at ? ageHoursSince(batch.created_at, Date.now()) : null,
    },
  })
  // No revalidatePath on success — the tab hides the row itself and takes the
  // budget line and the "Usage this month" rows from the values returned here;
  // the next navigation reads fresh data.
  // 2d (Codex #5): the released batch may belong to an EARLIER month, so the
  // client cannot subtract it from this month's spend — send the server's
  // current-month truth instead.
  // The release has already committed, so a failing budget read must not turn
  // it into an error: report success without `budget` and the tab keeps what it shows.
  // The release zeroes the batch's runs and marks them failed, so the usage rows
  // (spend, failures) and the month-end forecast changed too: read them again
  // (separately, so one failing read never costs the other). An unavailable
  // metrics read is omitted — the tab then keeps the rows it already shows.
  // The "Spend by month" table is refreshed the same way: the released batch may
  // belong to this month or an earlier one, and either row would otherwise keep
  // showing the pre-release cost until the next navigation.
  let budget: BudgetState | undefined
  try {
    const after = await getBudgetState()
    if (!after.unavailable) budget = after
  } catch { /* keep what the tab shows */ }
  let metrics: GrammarMetrics | undefined
  try {
    const after = await getGrammarMetricsThisMonth()
    if (after.available) metrics = after
  } catch { /* keep what the tab shows */ }
  let spendHistory: GrammarSpendHistory | undefined
  try {
    const after = await getGrammarSpendHistory()
    if (after.available) spendHistory = after
  } catch { /* keep what the tab shows */ }
  return { success: true, releasedUsd: Number(releasedUsd), ...(budget ? { budget } : {}), ...(metrics ? { metrics } : {}), ...(spendHistory ? { spendHistory } : {}) }
}
