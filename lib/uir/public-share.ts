// Data-minimization allowlist for the PUBLIC, no-login UIR share view.
// SECURITY GATE: only the fields below ever reach a client. Adding a field
// here exposes it publicly — change with review. See plan Phase 7.

/** A raw guard_uirs row as fetched for the public reader (loosely typed). */
export type RawSharedUirRow = {
  uir_ref: string | null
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
  agency_notified: boolean | null
  latitude: number | null
  longitude: number | null
  photo_urls: string[] | null
  guards: { full_name: string | null } | null
  stores: { name: string | null; clients?: { name: string | null; logo_url: string | null; logo_public: boolean | null } | null } | null
  detachments: { name: string | null; clients?: { name: string | null; logo_url: string | null; logo_public: boolean | null } | null } | null
}

/** Exactly the fields a client may see. No internal id, status, reviewer,
 *  guard code, controllability, email recipients, or scope ids. */
export type PublicUir = {
  uir_ref: string | null
  incident_type: string | null
  risk_category: string | null
  incident_date: string | null
  created_at: string | null
  location_name: string | null
  guard_name: string | null
  who_text: string | null
  what_text: string | null
  when_text: string | null
  where_text: string | null
  why_text: string | null
  how_text: string | null
  actions_taken: string | null
  agency_notified: boolean | null
  latitude: number | null
  longitude: number | null
  photo_paths: string[]
  client_name: string | null
  client_logo_url: string | null
}

export function minimizeUirForPublic(row: RawSharedUirRow): PublicUir {
  // Co-brand: detachment-wins coalescing (mirrors location_name). Gate BOTH on consent.
  const client = row.detachments?.clients ?? row.stores?.clients ?? null
  const consented = !!client?.logo_public
  return {
    uir_ref: row.uir_ref ?? null,
    incident_type: row.incident_type ?? null,
    risk_category: row.risk_category ?? null,
    incident_date: row.incident_date ?? null,
    created_at: row.created_at ?? null,
    location_name: row.detachments?.name ?? row.stores?.name ?? null,
    guard_name: row.guards?.full_name ?? null, // NAME ONLY — no guard_code
    who_text: row.who_text ?? null,
    what_text: row.what_text ?? null,
    when_text: row.when_text ?? null,
    where_text: row.where_text ?? null,
    why_text: row.why_text ?? null,
    how_text: row.how_text ?? null,
    actions_taken: row.actions_taken ?? null,
    agency_notified: row.agency_notified ?? null,
    latitude: row.latitude ?? null,
    longitude: row.longitude ?? null,
    photo_paths: Array.isArray(row.photo_urls) ? row.photo_urls : [],
    client_name: consented ? (client?.name ?? null) : null,
    client_logo_url: consented && client?.logo_url ? client.logo_url : null,
  }
}

/** Resolve a stored photo path to a public URL (photos bucket is public).
 *  Absolute URLs pass through. `supabaseUrl` = NEXT_PUBLIC_SUPABASE_URL. */
export function publicPhotoUrl(path: string, supabaseUrl: string): string {
  if (path.startsWith('http')) return path
  return `${supabaseUrl.replace(/\/$/, '')}/storage/v1/object/public/photos/${path}`
}
