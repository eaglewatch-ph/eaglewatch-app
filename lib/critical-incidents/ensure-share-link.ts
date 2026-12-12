import 'server-only'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { getCiSharingSettings } from '@/lib/critical-incidents/sharing-settings'
import { issueShareToken } from '@/lib/sharing/share-token-ops'
import { isShareTokenUsable, resolveShareExpiry } from '@/lib/sharing/share-token'
import { ciShareUrl } from '@/lib/critical-incidents/share-url'
import { logAuditEvent } from '@/lib/audit-log'

export type EnsuredShareLink = { url: string; expiresAt: string; minted: boolean }

/**
 * Get a usable public share link for an incident, minting one only if needed.
 *
 * Called from the incident-email send path when client contacts are on the
 * email — they have no app accounts, so the authed report page is a dead end
 * for them.
 *
 * Differs from `generateCiShareLink` (the manual dialog) in two ways that
 * matter: it **reuses** a live token instead of revoking and re-minting (so a
 * link already sent to a client keeps working across a resend), and it never
 * extends an existing expiry.
 *
 * Returns null — never throws — when sharing is off, the service-role key is
 * absent, or the issue fails. The email still sends; it just carries only the
 * authed link, exactly as it did before this path existed.
 *
 * `mintIfMissing: false` reuses a live link but never creates one — for
 * diagnostic sends, which must not leave a real public token behind.
 *
 * It checks `enabled` but not the min-role: every client-audience incident
 * send is admin-tier only (`updateIncidentStatus` lets non-admins only toggle
 * unresolved↔resolved; `resendIncidentEmail`, `resendIncidentEmailToLastRecipients`,
 * `bulkUpdateIncidentStatus` and `bulkResendIncidentEmail` all require
 * `isAdminRole`), and `canRoleShare` is always true for an admin, so a
 * min-role check here would be a no-op. Revisit if a non-admin path ever sends
 * to clients.
 */
export async function ensureCiShareLinkForEmail(
  incidentId: string,
  userId: string | null,
  opts: { mintIfMissing?: boolean } = {},
): Promise<EnsuredShareLink | null> {
  const { mintIfMissing = true } = opts
  try {
    // Kill-switch first — an org that has disabled public sharing must not get
    // links minted behind its back by an email send.
    const s = await getCiSharingSettings()
    if (!s || !s.enabled) return null
    if (!hasAdminClient()) return null

    if (!mintIfMissing) {
      // Diagnostic sends: reuse a live link but never create one.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await (createAdminClient() as any)
        .from('ci_share_tokens')
        .select('token, expires_at, revoked_at')
        .eq('critical_incident_id', incidentId)
        .is('revoked_at', null)
        .maybeSingle()
      if (error) {
        console.error('[share-link] ensure: lookup failed', { incidentId, error })
        return null
      }
      const live = data as { token: string; expires_at: string; revoked_at: string | null } | null
      return live && isShareTokenUsable(live, new Date())
        ? { url: ciShareUrl(live.token), expiresAt: live.expires_at, minted: false }
        : null
    }

    const issued = await issueShareToken(
      { scope: 'ci', resourceId: incidentId },
      { expiresAt: resolveShareExpiry({}, new Date()), createdBy: userId, replaceToken: null },
    )
    if (!issued.ok) {
      console.error('[share-link] ensure: issue failed', { incidentId, error: issued.error })
      return null
    }
    const { token, expiresAt, minted } = issued.data
    if (minted) {
      void logAuditEvent({
        action: 'critical_incident.share_link_issued',
        resourceType: 'ci_share_tokens',
        resourceId: token,
        metadata: { critical_incident_id: incidentId, expires_at: expiresAt, source: 'incident_email' },
      }).catch(() => {})
    }
    return { url: ciShareUrl(token), expiresAt, minted }
  } catch (e) {
    console.error('[share-link] ensure: threw', { incidentId, error: e })
    return null
  }
}
