// app/dashboard/admin/notifications/settings/actions.ts
'use server'
import { revalidatePath } from 'next/cache'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { ADMIN_CLASSIFICATIONS } from '@/lib/admin-rbac/sections'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { validateRegistryPatch, type RegistryPatch } from '@/lib/notifications/registry-validate'
import type { NotificationSource, NotificationMetaRow } from '@/lib/notifications/registry-types'
import { getAdminContext } from '@/lib/auth'
import { readOwnProfileEmail } from '@/lib/own-profile-email'
import { sendEmail } from '@/lib/notifications/email'
import { buildTestEmail } from '@/lib/notifications/test-email'
import { invalidateRegistryMemo } from '@/lib/notifications/registry'
import {
  EMAIL_PAUSED_KEY, EMAIL_PAUSED_UNTIL_KEY, computePausedUntil, getEmailPauseState,
  type PauseWindow,
} from '@/lib/notifications/email-pause'

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'

async function requireRegistryEditor() {
  const access = await getAdminAccess()
  if (!access) return { ok: false as const, error: 'Not authenticated.' }
  if (access.isSuperAdmin || access.isDepartmentManager) return { ok: true as const, access }
  return { ok: false as const, error: 'Only the Owner or a Department Manager can change notification settings.' }
}

export async function updateNotificationRegistry(
  source: NotificationSource, key: string, patch: RegistryPatch,
): Promise<{ ok?: true; error?: string }> {
  try {
    const gate = await requireRegistryEditor()
    if (!gate.ok) return { error: gate.error }
    const v = validateRegistryPatch(patch)
    if (!v.ok) return { error: v.error }

    const admin = createAdminClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: prevRow } = await (admin as any).from('notification_registry')
      .select('enabled, channels').eq('source', source).eq('key', key).maybeSingle()

    // Maintain disabled_at across enabled flips (drives the "disabled >30d"
    // anomaly): set on true→false, clear on false→true, untouched otherwise.
    const disabledPatch =
      patch.enabled === false && prevRow?.enabled !== false ? { disabled_at: new Date().toISOString() }
      : patch.enabled === true ? { disabled_at: null }
      : {}

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (admin as any).from('notification_registry')
      .update({ ...patch, ...disabledPatch, updated_at: new Date().toISOString() })
      .eq('source', source).eq('key', key)
    if (error) return { error: error.message }

    // Drop the 30s TTL memo (lib/notifications/registry.ts) so this edit
    // takes effect immediately in THIS process — cron routes / dispatchers
    // reading getNotificationMeta right after a Settings save must see the
    // new value, not a stale cached row.
    invalidateRegistryMemo()

    void logAuditEvent({
      action: AUDIT_ACTIONS.notification_registry.update,
      resourceType: 'notification_registry', resourceId: `${source}:${key}`,
      metadata: {
        patch,
        before: prevRow ? { enabled: prevRow.enabled, channels: prevRow.channels } : null,
      },
    }).catch(() => {})
    revalidatePath('/dashboard/admin/notifications/settings')
    return { ok: true }
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e
    return { error: e?.message ?? 'Update failed' }
  }
}

export async function setEmailPaused(
  input: { paused: boolean; window?: PauseWindow },
): Promise<{ ok?: true; error?: string }> {
  try {
    const gate = await requireRegistryEditor()
    if (!gate.ok) return { error: gate.error }

    const before = await getEmailPauseState()
    const until = input.paused ? computePausedUntil(input.window ?? 'indefinite', Date.now()) : null

    const admin = createAdminClient()
    const updatedAt = new Date().toISOString()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (admin as any).from('app_settings').upsert([
      { key: EMAIL_PAUSED_KEY, value: input.paused ? 'true' : 'false', updated_at: updatedAt },
      { key: EMAIL_PAUSED_UNTIL_KEY, value: until ?? '', updated_at: updatedAt },
    ], { onConflict: 'key' })
    if (error) return { error: error.message }

    void logAuditEvent({
      action: AUDIT_ACTIONS.notification_registry.email_pause,
      resourceType: 'app_settings', resourceId: EMAIL_PAUSED_KEY,
      metadata: { paused: input.paused, until, before },
    }).catch(() => {})

    revalidatePath('/dashboard/admin/notifications/settings')
    revalidatePath('/dashboard/admin', 'layout') // refresh the app-wide banner
    return { ok: true }
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e
    return { error: e?.message ?? 'Update failed' }
  }
}

export async function setManagerClassifications(
  userId: string, classifications: string[],
): Promise<{ ok?: true; error?: string }> {
  try {
    const access = await getAdminAccess()
    if (!access?.isSuperAdmin) return { error: 'Only the Owner can assign department managers.' }
    const clean = classifications.filter(c => (ADMIN_CLASSIFICATIONS as readonly string[]).includes(c))
    const admin = createAdminClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (admin as any).from('profiles')
      .update({ manager_classifications: clean }).eq('id', userId)
    if (error) return { error: error.message }
    void logAuditEvent({
      action: AUDIT_ACTIONS.user.profile.set_manager_classifications,
      resourceType: 'profiles', resourceId: userId, metadata: { classifications: clean },
    }).catch(() => {})
    revalidatePath('/dashboard/admin/settings/admin-classifications')
    return { ok: true }
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e
    return { error: e?.message ?? 'Update failed' }
  }
}

/** Gate the infra flags ourselves so the UI gets an actionable message (not a silent no-op). */
function emailInfraError(): string | null {
  if (process.env.EMAIL_NOTIFICATIONS_ENABLED !== 'true')
    return 'Email notifications are disabled (EMAIL_NOTIFICATIONS_ENABLED is off).'
  if (!process.env.RESEND_API_KEY)
    return 'Email provider not configured (RESEND_API_KEY missing).'
  return null
}

export async function sendTestNotificationEmail(
  source: NotificationSource, key: string,
): Promise<{ ok?: true; sentTo?: string; error?: string }> {
  try {
    const gate = await requireRegistryEditor()
    if (!gate.ok) return { error: gate.error }
    const infra = emailInfraError()
    if (infra) return { error: infra }

    const { userId } = await getAdminContext()
    const own = await readOwnProfileEmail(userId)
    if ('failed' in own) return { error: "Couldn't read your email address. Nothing was sent. Try again." }
    const email = own.email
    if (!email) return { error: 'Your account has no email address on file.' }

    const admin = createAdminClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: row } = await (admin as any).from('notification_registry')
      .select('*').eq('source', source).eq('key', key).maybeSingle()
    if (!row) return { error: 'Unknown notification type.' }

    const { subject, html } = buildTestEmail(row as NotificationMetaRow, userId, APP_URL)
    const res = await sendEmail({ to: email, subject, html, ignorePause: true, log: { source: 'test', kind: 'notification.test_copy' } })
    if (!res.ok) return { error: res.error }
    return { ok: true, sentTo: email }
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e
    return { error: e?.message ?? 'Test send failed' }
  }
}

export async function sendAllTestEmails(): Promise<{ ok?: true; sentCount?: number; failures?: { key: string; error: string }[]; error?: string }> {
  try {
    const gate = await requireRegistryEditor()
    if (!gate.ok) return { error: gate.error }
    const infra = emailInfraError()
    if (infra) return { error: infra }

    const { userId } = await getAdminContext()
    const own = await readOwnProfileEmail(userId)
    if ('failed' in own) return { error: "Couldn't read your email address. Nothing was sent. Try again." }
    const email = own.email
    if (!email) return { error: 'Your account has no email address on file.' }

    const admin = createAdminClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (admin as any).from('notification_registry')
      .select('*').eq('enabled', true).contains('channels', ['email'])
    const rows = (data ?? []) as NotificationMetaRow[]

    let sentCount = 0
    const failures: { key: string; error: string }[] = []
    for (const r of rows) {
      const { subject, html } = buildTestEmail(r, userId, APP_URL)
      const res = await sendEmail({ to: email, subject, html, ignorePause: true, log: { source: 'test', kind: 'notification.test_copy_all' } })
      if (res.ok) sentCount++
      else failures.push({ key: `${r.source}:${r.key}`, error: res.error })
    }
    return { ok: true, sentCount, failures }
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e
    return { error: e?.message ?? 'Batch test send failed' }
  }
}
