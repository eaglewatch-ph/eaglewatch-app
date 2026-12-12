// app/dashboard/reports/securityassistant/critical-incident/share-actions.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireSaOrAdmin, type SaAccess } from '@/lib/auth'
import { requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import { logAuditEvent } from '@/lib/audit-log'
import { issueShareToken, extendShareToken } from '@/lib/sharing/share-token-ops'
import { isShareTokenUsable, resolveShareExpiry, ACTIVE_LOOKUP_FAILED } from '@/lib/sharing/share-token'
import { getCiSharingSettings, canRoleShare } from '@/lib/critical-incidents/sharing-settings'
import { SHARING_SETTINGS_UNAVAILABLE } from '@/lib/sharing/sharing-settings-core'
import { ciShareUrl } from '@/lib/critical-incidents/share-url'
import { sendEmail } from '@/lib/notifications/email'
import { buildCiShareEmailHtml, isValidShareEmail } from '@/lib/critical-incidents/share-email'
import { gate as rateGate } from '@/lib/rate-limit/wrap'

type ShareLink = { token: string; url: string; expires_at: string; last_seen_at: string | null } | null
type Result<T> = { ok: true; data: T } | { ok: false; error: string }

const shareUrl = ciShareUrl

/** Gate: caller is admin, the incident's owner, or the store's / detachment's ORDINARY SA. Returns access for downstream use.
 *
 *  Deliberately NOT `assertSaUirAccess`: `requireSaOrAdmin` now carries a head SA's whole-client scope, but a
 *  critical incident is an SA-filed submission and a peer's own submissions stay read-only for a head SA
 *  (spec §1.2) — head scope must never let one share or revoke a peer's link. Same rule as the inspection gate. */
async function gateCi(ciId: string): Promise<{ ok: true; access: SaAccess } | { ok: false; error: string }> {
  const access = await requireSaOrAdmin()
  const view = await requireSectionView('reports-sa')
  if (!view.ok) return { ok: false, error: view.error }
  const supabase = await createClient()
  const { data } = await supabase
    .from('sa_critical_incidents')
    .select('id, submitted_by, sa_id, store_id, detachment_id')
    .eq('id', ciId)
    .is('deleted_at', null)
    .maybeSingle()
  if (!data) return { ok: false, error: 'Critical incident not found' }
  const row = data as unknown as {
    submitted_by: string | null; sa_id: string | null; store_id: string | null; detachment_id: string | null
  }
  const isOwner = row.submitted_by === access.userId || (!!access.employeeId && row.sa_id === access.employeeId)
  // Ordinary assignment only. sa_critical_incidents.store_id references stores, detachment_id detachments.
  const inOwnScope =
    (!!row.store_id && access.ownStoreIds.includes(row.store_id)) ||
    (!!row.detachment_id && access.ownDetachmentIds.includes(row.detachment_id))
  if (!(access.isAdmin || isOwner || inOwnScope)) return { ok: false, error: 'Forbidden' }
  return { ok: true, access }
}

/** Kill-switch + min-role check, shared by generate/extend/email. */
async function assertSharingAllowed(access: SaAccess): Promise<{ ok: true } | { ok: false; error: string }> {
  const settings = await getCiSharingSettings()
  if (!settings) return { ok: false, error: SHARING_SETTINGS_UNAVAILABLE }
  if (!settings.enabled) return { ok: false, error: 'Public sharing is disabled by your organization.' }
  if (!canRoleShare(settings, access.isAdmin))
    return { ok: false, error: 'Only admins can create share links right now.' }
  return { ok: true }
}

/** Return the current live (unrevoked, unexpired) link for a CI, or null. */
export async function getActiveCiShareLink(ciId: string): Promise<Result<ShareLink>> {
  const g = await gateCi(ciId)
  if (!g.ok) return { ok: false, error: g.error }
  const admin = createAdminClient()
  const { data, error } = await (admin as any)
    .from('ci_share_tokens')
    .select('token, expires_at, revoked_at, last_seen_at')
    .eq('critical_incident_id', ciId)
    .is('revoked_at', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) {
    console.error('[share-link] active lookup failed', { scope: 'ci', ciId, error })
    return { ok: false, error: ACTIVE_LOOKUP_FAILED }
  }
  const row = data as { token: string; expires_at: string; revoked_at: string | null; last_seen_at: string | null } | null
  if (!row || !isShareTokenUsable(row, new Date())) return { ok: true, data: null }
  return { ok: true, data: { token: row.token, url: shareUrl(row.token), expires_at: row.expires_at, last_seen_at: row.last_seen_at } }
}

/**
 * Create (no `replacing`) reuses a usable live link; Regenerate (`replacing` =
 * the shown token) rotates it only if it is still the live one.
 */
export async function generateCiShareLink(
  ciId: string,
  input: { days?: number; expiresAt?: string; replacing?: string | null } = {},
): Promise<Result<NonNullable<ShareLink> & { minted: boolean }>> {
  const g = await gateCi(ciId)
  if (!g.ok) return { ok: false, error: g.error }
  const perm = await assertSharingAllowed(g.access)
  if (!perm.ok) return { ok: false, error: perm.error }
  // gateCi()/requireSaOrAdmin() proves the role; requireSectionEdit is the
  // classification axis on top — it returns { ok: true } for every non-admin
  // (SAs pass through untouched), so this only narrows an admin whose
  // classification is read-only on 'reports-sa', the section this page lives under.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { ok: false, error: gate.error }

  const expires_at = resolveShareExpiry(input, new Date())
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  const issued = await issueShareToken(
    { scope: 'ci', resourceId: ciId },
    { expiresAt: expires_at, createdBy: user?.id ?? null, replaceToken: input.replacing ?? null },
  )
  if (!issued.ok) return { ok: false, error: issued.error }
  const { token, minted } = issued.data

  // Audit only a real issue — a reuse (someone else's link) issued nothing.
  if (minted) {
    void logAuditEvent({
      action: 'critical_incident.share_link_issued',
      resourceType: 'ci_share_tokens',
      resourceId: token,
      metadata: { critical_incident_id: ciId, expires_at: issued.data.expiresAt },
    }).catch(() => {})
  }

  return {
    ok: true,
    data: { token, url: shareUrl(token), expires_at: issued.data.expiresAt, last_seen_at: issued.data.lastSeenAt, minted },
  }
}

/** Revoke the live link for a CI (kills the public page immediately). */
export async function revokeCiShareLink(ciId: string): Promise<Result<{ revoked: number }>> {
  const g = await gateCi(ciId)
  if (!g.ok) return { ok: false, error: g.error }
  // See generateCiShareLink for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { ok: false, error: gate.error }
  const admin = createAdminClient()
  const { error, count } = await (admin as any)
    .from('ci_share_tokens')
    .update({ revoked_at: new Date().toISOString() }, { count: 'exact' })
    .eq('critical_incident_id', ciId)
    .is('revoked_at', null)
  if (error) return { ok: false, error: error.message }
  void logAuditEvent({
    action: 'critical_incident.share_link_revoked',
    resourceType: 'ci_share_tokens',
    resourceId: ciId,
  }).catch(() => {})
  return { ok: true, data: { revoked: count ?? 0 } }
}

/** Email the live share link to a client-typed recipient. SURFACES the real send failure. */
export async function emailCiShareLink(ciId: string, recipient: string): Promise<Result<{ sent: true }>> {
  const g = await gateCi(ciId)
  if (!g.ok) return { ok: false, error: g.error }
  const perm = await assertSharingAllowed(g.access)
  if (!perm.ok) return { ok: false, error: perm.error }
  // See generateCiShareLink for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { ok: false, error: gate.error }
  if (!isValidShareEmail(recipient)) return { ok: false, error: 'Enter a valid email address.' }

  const rl = await rateGate('share_link_email', `user:${g.access.userId}`, { userId: g.access.userId, resourceType: 'ci_share_tokens', resourceId: ciId })
  if (!rl.allowed) return { ok: false, error: 'Too many share emails just now — please wait a moment and try again.' }

  const admin = createAdminClient()
  const { data, error } = await (admin as any)
    .from('ci_share_tokens')
    .select('token, expires_at, revoked_at')
    .eq('critical_incident_id', ciId)
    .is('revoked_at', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) {
    console.error('[share-link] email lookup failed', { scope: 'ci', ciId, error })
    return { ok: false, error: ACTIVE_LOOKUP_FAILED }
  }
  const row = data as { token: string; expires_at: string; revoked_at: string | null } | null
  if (!row || !isShareTokenUsable(row, new Date()))
    return { ok: false, error: 'No live share link to send. Create one first.' }

  const supabase = await createClient()
  const { data: ci } = await (supabase as any)
    .from('sa_critical_incidents')
    .select('incident_ref')
    .eq('id', ciId)
    .maybeSingle()

  const { subject, html } = buildCiShareEmailHtml({
    incidentRef: (ci as { incident_ref: string | null } | null)?.incident_ref ?? null,
    url: shareUrl(row.token),
    expiresAt: row.expires_at,
  })

  const res = await sendEmail({ to: recipient.trim(), subject, html, log: { source: 'share', kind: 'ci.share_link' } })
  if (!res.ok) return { ok: false, error: res.error }

  void logAuditEvent({
    action: 'critical_incident.share_link_emailed',
    resourceType: 'ci_share_tokens',
    resourceId: row.token,
    metadata: { critical_incident_id: ciId, recipient: recipient.trim() },
  }).catch(() => {})

  return { ok: true, data: { sent: true } }
}

/** Extend the expiry of the current live share link (no new token; forward-only). */
export async function extendCiShareLink(
  ciId: string,
  input: { days?: number; expiresAt?: string },
): Promise<Result<{ token: string; expires_at: string }>> {
  const g = await gateCi(ciId)
  if (!g.ok) return { ok: false, error: g.error }
  const perm = await assertSharingAllowed(g.access)
  if (!perm.ok) return { ok: false, error: perm.error }
  // See generateCiShareLink for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { ok: false, error: gate.error }

  const ext = await extendShareToken({ scope: 'ci', resourceId: ciId }, resolveShareExpiry(input, new Date()))
  if (!ext.ok) return { ok: false, error: ext.error }
  const { token: extendedToken, oldExpiresAt: old_expires_at, expiresAt: expires_at } = ext.data

  void logAuditEvent({
    action: 'critical_incident.share_link_extended',
    resourceType: 'ci_share_tokens',
    resourceId: extendedToken,
    metadata: { critical_incident_id: ciId, old_expires_at, expires_at },
  }).catch(() => {})

  return { ok: true, data: { token: extendedToken, expires_at } }
}
