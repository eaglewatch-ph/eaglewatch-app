// Data-minimization allowlist for the PUBLIC, no-login Critical Incident share view.
// SECURITY GATE: only the fields below ever reach a client. Adding a field here
// exposes it publicly — change with review. This allowlist is PER-RESOURCE (it is
// NOT the UIR allowlist). See docs/superpowers/specs/2026-06-23-ci-public-share-design.md §5.

/** A raw sa_critical_incidents row as fetched for the public reader (loosely typed). */
export type RawSharedCiRow = {
  incident_ref: string | null
  incident_type: string | null
  risk_category: string | null
  incident_date: string | null
  created_at: string | null
  who_text: string | null
  what_text: string | null
  when_text: string | null
  where_text: string | null
  why_text: string | null
  how_text: string | null
  actions_taken: string | null
  recommendation: string | null
  investigation_result: string | null
  agency_notified: boolean | null
  is_resolved: boolean | null
  resolved_at: string | null
  resolution_notes: string | null
  cctv_requested: boolean | null
  cctv_given_to_police: boolean | null
  latitude: number | null
  longitude: number | null
  photo_urls: string[] | null
  video_urls: string[] | null
  security_assistants: { full_name: string | null } | null
  stores: { name: string | null; clients?: { name: string | null; logo_url: string | null; logo_public: boolean | null } | null } | null
  detachments: { name: string | null; clients?: { name: string | null; logo_url: string | null; logo_public: boolean | null } | null } | null
}

/** Exactly the fields a client may see. No internal id, review/approval chain,
 *  guard-controllable flag, internal numeric ratings, email audit, or scope ids. */
export type PublicCi = {
  incident_ref: string | null
  incident_type: string | null
  risk_category: string | null
  incident_date: string | null
  created_at: string | null
  location_name: string | null
  sa_name: string | null
  who_text: string | null
  what_text: string | null
  when_text: string | null
  where_text: string | null
  why_text: string | null
  how_text: string | null
  actions_taken: string | null
  recommendation: string | null
  investigation_result: string | null
  agency_notified: boolean | null
  is_resolved: boolean | null
  resolved_at: string | null
  resolution_notes: string | null
  cctv_requested: boolean | null
  cctv_given_to_police: boolean | null
  latitude: number | null
  longitude: number | null
  photo_paths: string[]
  video_paths: string[]
  client_name: string | null
  client_logo_url: string | null
}

export function minimizeCiForPublic(row: RawSharedCiRow): PublicCi {
  // Co-brand: detachment-wins coalescing (mirrors location_name). Gate BOTH on consent.
  const client = row.detachments?.clients ?? row.stores?.clients ?? null
  const consented = !!client?.logo_public
  return {
    incident_ref: row.incident_ref ?? null,
    incident_type: row.incident_type ?? null,
    risk_category: row.risk_category ?? null,
    incident_date: row.incident_date ?? null,
    created_at: row.created_at ?? null,
    location_name: row.detachments?.name ?? row.stores?.name ?? null,
    sa_name: row.security_assistants?.full_name ?? null, // NAME ONLY — no code
    who_text: row.who_text ?? null,
    what_text: row.what_text ?? null,
    when_text: row.when_text ?? null,
    where_text: row.where_text ?? null,
    why_text: row.why_text ?? null,
    how_text: row.how_text ?? null,
    actions_taken: row.actions_taken ?? null,
    recommendation: row.recommendation ?? null,
    investigation_result: row.investigation_result ?? null,
    agency_notified: row.agency_notified ?? null,
    is_resolved: row.is_resolved ?? null,
    resolved_at: row.resolved_at ?? null,
    resolution_notes: row.resolution_notes ?? null,
    cctv_requested: row.cctv_requested ?? null,
    cctv_given_to_police: row.cctv_given_to_police ?? null,
    latitude: row.latitude ?? null,
    longitude: row.longitude ?? null,
    photo_paths: Array.isArray(row.photo_urls) ? row.photo_urls : [],
    video_paths: Array.isArray(row.video_urls) ? row.video_urls : [],
    client_name: consented ? (client?.name ?? null) : null,
    client_logo_url: consented && client?.logo_url ? client.logo_url : null,
  }
}

/** Resolve a stored media path to a public URL (photos bucket is public; videos
 *  live in the same bucket). Absolute URLs pass through. `supabaseUrl` = NEXT_PUBLIC_SUPABASE_URL. */
export function publicCiPhotoUrl(path: string, supabaseUrl: string): string {
  if (path.startsWith('http')) return path
  return `${supabaseUrl.replace(/\/$/, '')}/storage/v1/object/public/photos/${path}`
}
