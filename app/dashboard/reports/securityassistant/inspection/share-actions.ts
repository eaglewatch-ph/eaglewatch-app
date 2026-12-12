// app/dashboard/reports/securityassistant/inspection/share-actions.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireSaOrAdmin, type SaAccess } from '@/lib/auth'
import { requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import { logAuditEvent } from '@/lib/audit-log'
import { issueShareToken, extendShareToken } from '@/lib/sharing/share-token-ops'
import { isShareTokenUsable, resolveShareExpiry, ACTIVE_LOOKUP_FAILED } from '@/lib/sharing/share-token'
import { getInspectionSharingSettings, canRoleShare } from '@/lib/inspections/sharing-settings'
import { SHARING_SETTINGS_UNAVAILABLE } from '@/lib/sharing/sharing-settings-core'
import { INSPECTION_KINDS, isInspectionKind, type InspectionKind } from '@/lib/inspections/share-kinds'
import { sendEmail } from '@/lib/notifications/email'
import { buildInspectionShareEmailHtml, isValidShareEmail } from '@/lib/inspections/share-email'
import { gate as rateGate } from '@/lib/rate-limit/wrap'

type ShareLink = { token: string; url: string; expires_at: string; last_seen_at: string | null } | null
type Result<T> = { ok: true; data: T } | { ok: false; error: string }

function shareUrl(token: string): string {
  const base = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
  return `${base}/inspection/share/${token}`
}

/** Gate: caller is admin, the inspection's owner, or the detachment's ORDINARY SA. Returns access for downstream use.
 *
 *  Deliberately NOT `assertSaUirAccess`: `requireSaOrAdmin` now carries a head SA's whole-client scope, and
 *  generate / extend / email / revoke (revoke writes with the service role) must never let a head SA share or
 *  kill a PEER's inspection link. Head scope adds nobody here — only the people who could share before it. */
async function gateInspection(
  kind: InspectionKind,
  id: string,
): Promise<{ ok: true; access: SaAccess } | { ok: false; error: string }> {
  if (!isInspectionKind(kind)) return { ok: false, error: 'Unknown inspection type' }
  const access = await requireSaOrAdmin()
  const view = await requireSectionView('reports-sa')
  if (!view.ok) return { ok: false, error: view.error }
  const supabase = await createClient()
  const { table, shape } = INSPECTION_KINDS[kind]
  // SP: store_id FK→detachments (CLAUDE.md invariant #4); DET: detachment_id FK→detachments.
  const scopeCol = shape === 'sp' ? 'store_id' : 'detachment_id'
  const { data } = await (supabase as any)
    .from(table)
    .select(`id, submitted_by, sa_id, ${scopeCol}`)
    .eq('id', id)
    .is('deleted_at', null)
    .maybeSingle()
  if (!data) return { ok: false, error: 'Inspection not found' }
  const row = data as { submitted_by: string | null; sa_id: string | null; store_id?: string | null; detachment_id?: string | null }
  // Both SP.store_id and DET.detachment_id reference detachments (CLAUDE.md #4).
  const detId = (shape === 'sp' ? row.store_id : row.detachment_id) ?? null
  const isOwner = row.submitted_by === access.userId || (!!access.employeeId && row.sa_id === access.employeeId)
  // Ordinary assignment only — head-SA scope never authorises sharing a peer's inspection.
  const inOwnScope = !!detId && access.ownDetachmentIds.includes(detId)
  if (!(access.isAdmin || isOwner || inOwnScope)) return { ok: false, error: 'Forbidden' }
  return { ok: true, access }
}

/** Kill-switch + min-role check, shared by generate/extend/email. */
async function assertSharingAllowed(
  access: SaAccess,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const settings = await getInspectionSharingSettings()
  if (!settings) return { ok: false, error: SHARING_SETTINGS_UNAVAILABLE }
  if (!settings.enabled) return { ok: false, error: 'Public sharing is disabled by your organization.' }
  if (!canRoleShare(settings, access.isAdmin))
    return { ok: false, error: 'Only admins can create share links right now.' }
  return { ok: true }
}

/** Return the current live (unrevoked, unexpired) link for an inspection, or null. */
export async function getActiveInspectionShareLink(
  kind: InspectionKind,
  id: string,
): Promise<Result<ShareLink>> {
  const g = await gateInspection(kind, id)
  if (!g.ok) return { ok: false, error: g.error }
  const admin = createAdminClient()
  const { data, error } = await (admin as any)
    .from('inspection_share_tokens')
    .select('token, expires_at, revoked_at, last_seen_at')
    .eq('resource_kind', kind)
    .eq('resource_id', id)
    .is('revoked_at', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) {
    console.error('[share-link] active lookup failed', { scope: 'inspection', kind, id, error })
    return { ok: false, error: ACTIVE_LOOKUP_FAILED }
  }
  const row = data as { token: string; expires_at: string; revoked_at: string | null; last_seen_at: string | null } | null
  if (!row || !isShareTokenUsable(row, new Date())) return { ok: true, data: null }
  return {
    ok: true,
    data: { token: row.token, url: shareUrl(row.token), expires_at: row.expires_at, last_seen_at: row.last_seen_at },
  }
}

/** Create (no `replacing`) reuses a usable live link for (kind, id); Regenerate
 *  (`replacing` = the shown token) rotates it only if it is still the live one. */
export async function generateInspectionShareLink(
  kind: InspectionKind,
  id: string,
  input: { days?: number; expiresAt?: string; replacing?: string | null } = {},
): Promise<Result<NonNullable<ShareLink> & { minted: boolean }>> {
  const g = await gateInspection(kind, id)
  if (!g.ok) return { ok: false, error: g.error }
  const perm = await assertSharingAllowed(g.access)
  if (!perm.ok) return { ok: false, error: perm.error }
  // gateInspection()/requireSaOrAdmin() proves the role; requireSectionEdit is
  // the classification axis on top — it returns { ok: true } for every non-admin
  // (SAs pass through untouched), so this only narrows an admin whose
  // classification is read-only on 'reports-sa', the section this page lives under.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { ok: false, error: gate.error }

  const expires_at = resolveShareExpiry(input, new Date())
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  const issued = await issueShareToken(
    { scope: 'inspection', resourceId: id, resourceKind: kind },
    { expiresAt: expires_at, createdBy: user?.id ?? null, replaceToken: input.replacing ?? null },
  )
  if (!issued.ok) return { ok: false, error: issued.error }
  const { token, minted } = issued.data

  // Audit only a real issue — a reuse (someone else's link) issued nothing.
  if (minted) {
    void logAuditEvent({
      action: 'inspection.share_link_issued',
      resourceType: 'inspection_share_tokens',
      resourceId: token,
      metadata: { resource_kind: kind, resource_id: id, expires_at: issued.data.expiresAt },
    }).catch(() => {})
  }

  return {
    ok: true,
    data: { token, url: shareUrl(token), expires_at: issued.data.expiresAt, last_seen_at: issued.data.lastSeenAt, minted },
  }
}

/** Revoke the live link for (kind, id) (kills the public page immediately). */
export async function revokeInspectionShareLink(
  kind: InspectionKind,
  id: string,
): Promise<Result<{ revoked: number }>> {
  const g = await gateInspection(kind, id)
  if (!g.ok) return { ok: false, error: g.error }
  // See generateInspectionShareLink for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { ok: false, error: gate.error }
  const admin = createAdminClient()
  const { error, count } = await (admin as any)
    .from('inspection_share_tokens')
    .update({ revoked_at: new Date().toISOString() }, { count: 'exact' })
    .eq('resource_kind', kind)
    .eq('resource_id', id)
    .is('revoked_at', null)
  if (error) return { ok: false, error: error.message }
  void logAuditEvent({
    action: 'inspection.share_link_revoked',
    resourceType: 'inspection_share_tokens',
    resourceId: id,
    metadata: { resource_kind: kind, resource_id: id },
  }).catch(() => {})
  return { ok: true, data: { revoked: count ?? 0 } }
}

/** Email the live share link to a client-typed recipient. SURFACES the real send failure. */
export async function emailInspectionShareLink(
  kind: InspectionKind,
  id: string,
  recipient: string,
): Promise<Result<{ sent: true }>> {
  const g = await gateInspection(kind, id)
  if (!g.ok) return { ok: false, error: g.error }
  const perm = await assertSharingAllowed(g.access)
  if (!perm.ok) return { ok: false, error: perm.error }
  // See generateInspectionShareLink for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { ok: false, error: gate.error }
  if (!isValidShareEmail(recipient)) return { ok: false, error: 'Enter a valid email address.' }

  const rl = await rateGate('share_link_email', `user:${g.access.userId}`, { userId: g.access.userId, resourceType: 'inspection_share_tokens', resourceId: id })
  if (!rl.allowed) return { ok: false, error: 'Too many share emails just now — please wait a moment and try again.' }

  const admin = createAdminClient()
  const { data, error } = await (admin as any)
    .from('inspection_share_tokens')
    .select('token, expires_at, revoked_at')
    .eq('resource_kind', kind)
    .eq('resource_id', id)
    .is('revoked_at', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) {
    console.error('[share-link] email lookup failed', { scope: 'inspection', kind, id, error })
    return { ok: false, error: ACTIVE_LOOKUP_FAILED }
  }
  const row = data as { token: string; expires_at: string; revoked_at: string | null } | null
  if (!row || !isShareTokenUsable(row, new Date()))
    return { ok: false, error: 'No live share link to send. Create one first.' }

  // For SP kinds fetch inspection_ref; DET has no inspection_ref column.
  let inspectionRef: string | null = null
  const { shape, table } = INSPECTION_KINDS[kind]
  if (shape === 'sp') {
    const supabase = await createClient()
    const { data: insp } = await (supabase as any)
      .from(table)
      .select('inspection_ref')
      .eq('id', id)
      .maybeSingle()
    inspectionRef = (insp as { inspection_ref: string | null } | null)?.inspection_ref ?? null
  }

  const { subject, html } = buildInspectionShareEmailHtml({
    inspectionRef,
    url: shareUrl(row.token),
    expiresAt: row.expires_at,
  })

  const res = await sendEmail({ to: recipient.trim(), subject, html, log: { source: 'share', kind: 'inspection.share_link' } })
  if (!res.ok) return { ok: false, error: res.error }

  void logAuditEvent({
    action: 'inspection.share_link_emailed',
    resourceType: 'inspection_share_tokens',
    resourceId: row.token,
    metadata: { resource_kind: kind, resource_id: id, recipient: recipient.trim() },
  }).catch(() => {})

  return { ok: true, data: { sent: true } }
}

/** Extend the expiry of the current live share link for (kind, id) (no new token; forward-only). */
export async function extendInspectionShareLink(
  kind: InspectionKind,
  id: string,
  input: { days?: number; expiresAt?: string },
): Promise<Result<{ token: string; expires_at: string }>> {
  const g = await gateInspection(kind, id)
  if (!g.ok) return { ok: false, error: g.error }
  const perm = await assertSharingAllowed(g.access)
  if (!perm.ok) return { ok: false, error: perm.error }
  // See generateInspectionShareLink for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { ok: false, error: gate.error }

  const ext = await extendShareToken({ scope: 'inspection', resourceId: id, resourceKind: kind }, resolveShareExpiry(input, new Date()))
  if (!ext.ok) return { ok: false, error: ext.error }
  const { token: extendedToken, oldExpiresAt: old_expires_at, expiresAt: expires_at } = ext.data

  void logAuditEvent({
    action: 'inspection.share_link_extended',
    resourceType: 'inspection_share_tokens',
    resourceId: extendedToken,
    metadata: { resource_kind: kind, resource_id: id, old_expires_at, expires_at },
  }).catch(() => {})

  return { ok: true, data: { token: extendedToken, expires_at } }
}
