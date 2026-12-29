import 'server-only'
import { cache } from 'react'
import { createAdminClient } from '@/lib/supabase/admin'
import { signSharedMedia } from '@/lib/storage/media-signed'
import { isShareTokenUsable } from '@/lib/sharing/share-token'
import { minimizeCiForPublic, type PublicCi, type RawSharedCiRow } from '@/lib/critical-incidents/public-share'
import { getCiSharingSettings } from '@/lib/critical-incidents/sharing-settings'
import { logAuditEvent } from '@/lib/audit-log'
import { logPublicShareFailure } from '@/lib/sharing/sharing-settings-core'

const PUBLIC_CI_SELECT = `
  incident_ref, incident_type, risk_category, incident_date, created_at,
  who_text, what_text, when_text, where_text, why_text, how_text,
  actions_taken, recommendation, investigation_result, agency_notified,
  is_resolved, resolved_at, resolution_notes, cctv_requested, cctv_given_to_police,
  latitude, longitude, photo_urls, video_urls, submitted_by,
  security_assistants:employees(full_name),
  stores(name, clients(name, logo_url, logo_public)),
  detachments!detachment_id(name, clients(name, logo_url, logo_public))
`

/** Validate a share token via the service-role admin client and return the
 *  data-minimized Critical Incident, or null if missing/expired/revoked/trashed,
 *  'disabled' if the org kill-switch is off, or 'unavailable' if a read failed
 *  (settings, token or report row) — fail closed, nothing is served. */
async function fetchSharedCiImpl(token: string): Promise<PublicCi | null | 'disabled' | 'unavailable'> {
  // Master valve: kill-switch first, before any token validation. Admin client → no session needed.
  // A failed settings read is 'unavailable' (fail closed, honest copy), not 'disabled'.
  const s = await getCiSharingSettings({ publicPage: true })
  if (!s) return 'unavailable'
  if (!s.enabled) return 'disabled'

  const admin = createAdminClient()
  const { data: tok, error: tokErr } = await (admin as any)
    .from('ci_share_tokens')
    .select('critical_incident_id, expires_at, revoked_at, last_seen_at')
    .eq('token', token)
    .maybeSingle()
  if (tokErr) { logPublicShareFailure('[share-link] public token read failed (ci)', tokErr.message); return 'unavailable' }
  const t = tok as { critical_incident_id: string; expires_at: string; revoked_at: string | null; last_seen_at: string | null } | null
  if (!t || !isShareTokenUsable(t, new Date())) return null

  // First-view audit: fire once when last_seen_at is NULL (anon actor on this public route).
  const firstView = t.last_seen_at == null
  const { data, error: rowErr } = await (admin as any)
    .from('sa_critical_incidents')
    .select(PUBLIC_CI_SELECT)
    .eq('id', t.critical_incident_id)
    .is('deleted_at', null) // never serve a trashed incident
    .maybeSingle()
  if (rowErr) { logPublicShareFailure('[share-link] public report read failed (ci)', rowErr.message); return 'unavailable' }
  if (!data) return null

  // Stamp the first view only now the report has loaded: a failed (or empty)
  // read must not consume the first-view audit — nothing was viewed.
  const { error: stampErr } = await (admin as any)
    .from('ci_share_tokens')
    .update({ last_seen_at: new Date().toISOString() })
    .eq('token', token)
  // The report already loaded, so a failed stamp is logged, not 'unavailable'.
  // Skip the first-view audit too: last_seen_at stays NULL, so auditing here
  // would write a *.share_link_viewed row on every view while the write fails.
  if (stampErr) logPublicShareFailure('[share-link] public stamp failed (ci)', stampErr.message)

  if (firstView && !stampErr) {
    void logAuditEvent({
      action: 'critical_incident.share_link_viewed',
      resourceType: 'ci_share_tokens',
      resourceId: token,
      metadata: { critical_incident_id: t.critical_incident_id },
    }).catch(() => {})
  }

  const row = data as unknown as RawSharedCiRow & { submitted_by: string | null }
  const ci = minimizeCiForPublic(row)
  const shared = async (values: string[], bucket: 'photos' | 'videos', folder: string) =>
    (await signSharedMedia({ values, bucket, allowedFolders: [folder], ownerId: row.submitted_by, staffUploaderAllowed: true }))
      .filter((url): url is string => url !== null)
  const [photo_paths, video_paths] = await Promise.all([
    shared(ci.photo_paths ?? [], 'photos', 'incidents'),
    shared(ci.video_paths ?? [], 'videos', 'incidents/video'),
  ])
  return { ...ci, photo_paths, video_paths }
}

// cache()-wrapped: generateMetadata and the page both call this in one
// request; dedupe keeps the first-view audit + last_seen_at side effects
// firing once.
export const fetchSharedCi = cache(fetchSharedCiImpl)
