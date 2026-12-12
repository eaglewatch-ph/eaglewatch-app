// app/dashboard/reports/securityassistant/uir/share-actions.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireSaOrAdmin, assertSaUirAccess, type SaAccess } from '@/lib/auth'
import { isUirInOwnRowScope, UIR_OUTSIDE_YOUR_SITES } from '@/lib/uir/row-scope'
import { requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import { logAuditEvent } from '@/lib/audit-log'
import { issueShareToken, extendShareToken } from '@/lib/sharing/share-token-ops'
import {
  isShareTokenUsable,
  resolveShareExpiry,
} from '@/lib/uir/share-token'
import { ACTIVE_LOOKUP_FAILED } from '@/lib/sharing/share-token'
import { getUirSharingSettings, canRoleShare } from '@/lib/uir/sharing-settings'
import { SHARING_SETTINGS_UNAVAILABLE } from '@/lib/sharing/sharing-settings-core'
import { sendEmail } from '@/lib/notifications/email'
import { buildShareEmailHtml, isValidShareEmail } from '@/lib/uir/share-email'
import { gate as rateGate } from '@/lib/rate-limit/wrap'

type ShareLink = { token: string; url: string; expires_at: string; last_seen_at: string | null } | null
type Result<T> = { ok: true; data: T } | { ok: false; error: string }

function shareUrl(token: string): string {
  const base = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
  return `${base}/uir/share/${token}`
}

/** Gate: caller is SA/admin AND scoped to this UIR. Returns access for downstream use. Gates on the OWN row scope for every action,
 *  the active-link lookup included (R2-F1: it hands out the live public URL; the service-role reads here have no RLS policy behind them). */
async function gateUir(uirId: string): Promise<{ ok: true; access: SaAccess } | { ok: false; error: string }> {
  const access = await requireSaOrAdmin()
  const view = await requireSectionView('reports-sa')
  if (!view.ok) return { ok: false, error: view.error }
  const supabase = await createClient()
  const { data } = await supabase
    .from('guard_uirs')
    .select('id, store_id, detachment_id')
    .eq('id', uirId)
    .maybeSingle()
  if (!data) return { ok: false, error: 'UIR not found' }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const row = data as any
  if (!isUirInOwnRowScope(access, row.store_id, row.detachment_id))
    return { ok: false, error: assertSaUirAccess(access, row.store_id, row.detachment_id) ? UIR_OUTSIDE_YOUR_SITES : 'Forbidden' }
  return { ok: true, access }
}

/** True when the access object carries any admin-tier role. */
function isAdminAccess(access: SaAccess): boolean {
  return access.isAdmin
}

/** Kill-switch + min-role check, shared by generate/extend/email. */
async function assertSharingAllowed(
  access: SaAccess,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const settings = await getUirSharingSettings()
  if (!settings) return { ok: false, error: SHARING_SETTINGS_UNAVAILABLE }
  if (!settings.enabled) return { ok: false, error: 'Public sharing is disabled by your organization.' }
  if (!canRoleShare(settings, isAdminAccess(access)))
    return { ok: false, error: 'Only admins can create share links right now.' }
  return { ok: true }
}

/** Return the current live (unrevoked, unexpired) link for a UIR, or null. */
export async function getActiveUirShareLink(uirId: string): Promise<Result<ShareLink>> {
  const g = await gateUir(uirId)
  if (!g.ok) return { ok: false, error: g.error }
  const admin = createAdminClient()
  const { data, error } = await (admin as any)
    .from('uir_share_tokens')
    .select('token, expires_at, revoked_at, last_seen_at')
    .eq('uir_id', uirId)
    .is('revoked_at', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) {
    console.error('[share-link] active lookup failed', { scope: 'uir', uirId, error })
    return { ok: false, error: ACTIVE_LOOKUP_FAILED }
  }
  const row = data as { token: string; expires_at: string; revoked_at: string | null; last_seen_at: string | null } | null
  if (!row || !isShareTokenUsable(row, new Date())) return { ok: true, data: null }
  return { ok: true, data: { token: row.token, url: shareUrl(row.token), expires_at: row.expires_at, last_seen_at: row.last_seen_at } }
}

/** Create (no `replacing`) reuses a usable live link; Regenerate (`replacing` =
 *  the shown token) rotates it only if it is still the live one.
 *  `input` is a preset day count ({ days }) or an explicit custom date
 *  ({ expiresAt }); server-clamped to (now, now + 1 year]. */
export async function generateUirShareLink(
  uirId: string,
  input: { days?: number; expiresAt?: string; replacing?: string | null } = {},
): Promise<Result<NonNullable<ShareLink> & { minted: boolean }>> {
  const g = await gateUir(uirId)
  if (!g.ok) return { ok: false, error: g.error }

  const perm = await assertSharingAllowed(g.access)
  if (!perm.ok) return { ok: false, error: perm.error }
  // gateUir()/requireSaOrAdmin() proves the role; requireSectionEdit is the
  // classification axis on top — it returns { ok: true } for every non-admin
  // (SAs pass through untouched), so this only narrows an admin whose
  // classification is read-only on 'reports-sa', the section this page lives under.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { ok: false, error: gate.error }

  const expires_at = resolveShareExpiry(input, new Date())

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  const issued = await issueShareToken(
    { scope: 'uir', resourceId: uirId },
    { expiresAt: expires_at, createdBy: user?.id ?? null, replaceToken: input.replacing ?? null },
  )
  if (!issued.ok) return { ok: false, error: issued.error }
  const { token, minted } = issued.data

  // Audit only a real issue — a reuse (someone else's link) issued nothing.
  if (minted) {
    void logAuditEvent({
      action: 'uir.share_link_issued',
      resourceType: 'uir_share_tokens',
      resourceId: token,
      metadata: { uir_id: uirId, expires_at: issued.data.expiresAt },
    }).catch(() => {})
  }

  return {
    ok: true,
    data: { token, url: shareUrl(token), expires_at: issued.data.expiresAt, last_seen_at: issued.data.lastSeenAt, minted },
  }
}

/** Revoke the live link for a UIR (kills the public page immediately). */
export async function revokeUirShareLink(uirId: string): Promise<Result<{ revoked: number }>> {
  const g = await gateUir(uirId)
  if (!g.ok) return { ok: false, error: g.error }
  // See generateUirShareLink for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { ok: false, error: gate.error }
  const admin = createAdminClient()
  const { error, count } = await (admin as any)
    .from('uir_share_tokens')
    .update({ revoked_at: new Date().toISOString() }, { count: 'exact' })
    .eq('uir_id', uirId)
    .is('revoked_at', null)
  if (error) return { ok: false, error: error.message }

  void logAuditEvent({
    action: 'uir.share_link_revoked',
    resourceType: 'uir_share_tokens',
    resourceId: uirId,
  }).catch(() => {})

  return { ok: true, data: { revoked: count ?? 0 } }
}

/** Email the live share link to a client-typed recipient. Reuses the DMC
 *  sendEmail path and SURFACES the real send failure (Resend error / disabled
 *  feature flag) instead of swallowing it. Requires a live link to exist. */
export async function emailUirShareLink(
  uirId: string,
  recipient: string,
): Promise<Result<{ sent: true }>> {
  const g = await gateUir(uirId)
  if (!g.ok) return { ok: false, error: g.error }

  const perm = await assertSharingAllowed(g.access)
  if (!perm.ok) return { ok: false, error: perm.error }
  // See generateUirShareLink for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { ok: false, error: gate.error }

  if (!isValidShareEmail(recipient)) return { ok: false, error: 'Enter a valid email address.' }

  const rl = await rateGate('share_link_email', `user:${g.access.userId}`, { userId: g.access.userId, resourceType: 'uir_share_tokens', resourceId: uirId })
  if (!rl.allowed) return { ok: false, error: 'Too many share emails just now — please wait a moment and try again.' }

  const admin = createAdminClient()
  const { data, error } = await (admin as any)
    .from('uir_share_tokens')
    .select('token, expires_at, revoked_at')
    .eq('uir_id', uirId)
    .is('revoked_at', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) {
    console.error('[share-link] email lookup failed', { scope: 'uir', uirId, error })
    return { ok: false, error: ACTIVE_LOOKUP_FAILED }
  }
  const row = data as { token: string; expires_at: string; revoked_at: string | null } | null
  if (!row || !isShareTokenUsable(row, new Date()))
    return { ok: false, error: 'No live share link to send. Create one first.' }

  // uir_ref for the subject — best-effort, scope already enforced by gateUir.
  const supabase = await createClient()
  const { data: uir } = await (supabase as any)
    .from('guard_uirs')
    .select('uir_ref')
    .eq('id', uirId)
    .maybeSingle()

  const { subject, html } = buildShareEmailHtml({
    uirRef: (uir as { uir_ref: string | null } | null)?.uir_ref ?? null,
    url: shareUrl(row.token),
    expiresAt: row.expires_at,
  })

  const res = await sendEmail({ to: recipient.trim(), subject, html, log: { source: 'share', kind: 'uir.share_link' } })
  if (!res.ok) return { ok: false, error: res.error }

  void logAuditEvent({
    action: 'uir.share_link_emailed',
    resourceType: 'uir_share_tokens',
    resourceId: row.token,
    metadata: { uir_id: uirId, recipient: recipient.trim() },
  }).catch(() => {})

  return { ok: true, data: { sent: true } }
}

/** Extend the expiry of the current live share link for a UIR (no new token).
 *  The existing URL stays valid — only the expiry date changes. */
export async function extendUirShareLink(
  uirId: string,
  input: { days?: number; expiresAt?: string },
): Promise<Result<{ token: string; expires_at: string }>> {
  const g = await gateUir(uirId)
  if (!g.ok) return { ok: false, error: g.error }

  const perm = await assertSharingAllowed(g.access)
  if (!perm.ok) return { ok: false, error: perm.error }
  // See generateUirShareLink for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { ok: false, error: gate.error }

  const ext = await extendShareToken({ scope: 'uir', resourceId: uirId }, resolveShareExpiry(input, new Date()))
  if (!ext.ok) return { ok: false, error: ext.error }
  const { token: extendedToken, oldExpiresAt: old_expires_at, expiresAt: expires_at } = ext.data

  void logAuditEvent({
    action: 'uir.share_link_extended',
    resourceType: 'uir_share_tokens',
    resourceId: extendedToken,
    metadata: { uir_id: uirId, old_expires_at, expires_at },
  }).catch(() => {})

  return { ok: true, data: { token: extendedToken, expires_at } }
}
