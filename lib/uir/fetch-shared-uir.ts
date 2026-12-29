import { signSharedMedia } from '@/lib/storage/media-signed'
import 'server-only'
import { cache } from 'react'
import { createAdminClient } from '@/lib/supabase/admin'
import { isShareTokenUsable } from '@/lib/uir/share-token'
import { minimizeUirForPublic, type PublicUir, type RawSharedUirRow } from '@/lib/uir/public-share'
import { getUirSharingSettings } from '@/lib/uir/sharing-settings'
import { logAuditEvent } from '@/lib/audit-log'
import { logPublicShareFailure } from '@/lib/sharing/sharing-settings-core'

const PUBLIC_UIR_SELECT = `
  uir_ref, incident_type, risk_category, incident_date, created_at,
  who_text, what_text, when_text, where_text, why_text, how_text,
  actions_taken, agency_notified, latitude, longitude, photo_urls, submitted_by,
  guards:employees!guard_id(full_name),
  stores(name, clients(name, logo_url, logo_public)),
  detachments!detachment_id(name, clients(name, logo_url, logo_public))
`

/** Validate a share token via the service-role admin client and return the
 *  data-minimized UIR, or null if the token is missing/expired/revoked,
 *  'disabled' if the org kill-switch is off, or 'unavailable' if a read failed
 *  (settings, token or report row) — fail closed, nothing is served.
 *
 *  cache()-wrapped: generateMetadata and the page both call this in one
 *  request; dedupe keeps the first-view audit + last_seen_at side effects
 *  firing once. */
async function fetchSharedUirImpl(token: string): Promise<PublicUir | null | 'disabled' | 'unavailable'> {
  // Master valve: kill-switch checked first, before any token validation.
  // Uses the admin client so no authenticated session is required.
  // A failed settings read is 'unavailable' (fail closed, honest copy), not 'disabled'.
  const s = await getUirSharingSettings({ publicPage: true })
  if (!s) return 'unavailable'
  if (!s.enabled) return 'disabled'

  const admin = createAdminClient()
  const { data: tok, error: tokErr } = await (admin as any)
    .from('uir_share_tokens')
    .select('uir_id, expires_at, revoked_at, last_seen_at')
    .eq('token', token)
    .maybeSingle()
  if (tokErr) { logPublicShareFailure('[share-link] public token read failed (uir)', tokErr.message); return 'unavailable' }
  const t = tok as { uir_id: string; expires_at: string; revoked_at: string | null; last_seen_at: string | null } | null
  if (!t || !isShareTokenUsable(t, new Date())) return null

  // First-view audit (fold-in #3): fire once when last_seen_at is NULL.
  // logAuditEvent uses the admin client and resolves the actor from session;
  // on this public route there is no session, so it logs actor_role='anonymous'.
  const firstView = t.last_seen_at == null

  const { data, error: rowErr } = await (admin as any)
    .from('guard_uirs')
    .select(PUBLIC_UIR_SELECT)
    .eq('id', t.uir_id)
    .maybeSingle()
  if (rowErr) { logPublicShareFailure('[share-link] public report read failed (uir)', rowErr.message); return 'unavailable' }
  if (!data) return null

  // Stamp the first view only now the report has loaded: a failed (or empty)
  // read must not consume the first-view audit — nothing was viewed.
  const { error: stampErr } = await (admin as any)
    .from('uir_share_tokens')
    .update({ last_seen_at: new Date().toISOString() })
    .eq('token', token)
  // The report already loaded, so a failed stamp is logged, not 'unavailable'.
  // Skip the first-view audit too: last_seen_at stays NULL, so auditing here
  // would write a *.share_link_viewed row on every view while the write fails.
  if (stampErr) logPublicShareFailure('[share-link] public stamp failed (uir)', stampErr.message)

  if (firstView && !stampErr) {
    void logAuditEvent({
      action: 'uir.share_link_viewed',
      resourceType: 'uir_share_tokens',
      resourceId: token,
      metadata: { uir_id: t.uir_id },
    }).catch(() => {})
  }

  const row = data as unknown as RawSharedUirRow & { submitted_by: string | null }
  const uir = minimizeUirForPublic(row)
  const photos = await signSharedMedia({ values: uir.photo_paths ?? [], bucket: 'photos', allowedFolders: ['uir'], ownerId: row.submitted_by, staffUploaderAllowed: false })
  return { ...uir, photo_paths: photos.filter((url): url is string => url !== null) }
}

export const fetchSharedUir = cache(fetchSharedUirImpl)
