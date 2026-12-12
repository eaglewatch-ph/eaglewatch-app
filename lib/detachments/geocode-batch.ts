// Session-less geocode batch worker. Extracted from the 'use server'
// geocode-actions.ts so BOTH the manual admin action AND the stale-geocode
// auto-retry cron run the SAME Places-first select + write logic. This is a
// PLAIN server module (NOT 'use server') so it can export the worker + its
// types freely — a 'use server' module can't export non-action values, and an
// `export … from` re-export there breaks Next's server-action transform (the
// PR7b build-break). GeocodeScope is imported from the pure ./geocode-scope, NOT
// re-exported.
import 'server-only'
import type { createAdminClient } from '@/lib/supabase/admin'
import { isUngeocodable, type GeocodePrecision } from '@/lib/detachments/geocode-query'
import {
  summarizeGeocodeResults,
  type GeocodeReport,
  type GeocodeResultRow,
} from '@/lib/detachments/geocode-report'
import { resolveLocation } from '@/lib/detachments/resolve-location'
import {
  type GeocodeScope,
  filterByScope,
} from '@/app/dashboard/admin/clients/detachments/geocode-scope'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { notifyAdmins } from '@/lib/notifications/admin-notify'

type AdminClient = ReturnType<typeof createAdminClient>

export type ActiveRow = {
  id: string; name: string; address_1: string | null; city: string | null; area: string | null
  geocode_source: 'google' | 'places' | 'manual' | null
  geocode_precision: string | null
  latitude: number | null
  geocode_stale: boolean | null
}

// A Places candidate that failed the confidence guard — surfaced (with coords)
// so the admin can one-click confirm it as a manual pin.
export type LowConfidenceSuggestion = {
  id: string; name: string; placeName: string; placeAddress: string; lat: number; lng: number
}

export type GeocodeBatchRun = {
  report: GeocodeReport
  committed: boolean
  writeErrors: number
  lowConfidence: LowConfidenceSuggestion[]
  keptExisting: number
  processed: number
  capped: boolean
}

// Select active, non-manual detachments to (re)geocode for the chosen scope.
// Manual pins are always excluded (locked) — filtered in JS, NOT via
// `.neq('geocode_source','manual')`: PostgREST `!=` drops NULLs, and every
// ungeocoded row starts with geocode_source = NULL (would select nothing).
async function selectPending(admin: AdminClient, scope: GeocodeScope): Promise<ActiveRow[]> {
  const { data } = await admin
    .from('detachments')
    .select('id, name, address_1, city, area, geocode_source, geocode_precision, latitude, geocode_stale')
    .in('status', ['operational', 'single_post'])
  const rows = ((data ?? []) as unknown as ActiveRow[]).filter((r) => r.geocode_source !== 'manual')
  return filterByScope(rows, scope)
}

// Resolve + (unless dryRun) persist one detachment's coordinates. Returns a
// low-confidence suggestion when Places found a candidate the guard rejected.
async function geocodeAndWrite(
  admin: AdminClient, d: ActiveRow, dryRun: boolean,
): Promise<{ row: GeocodeResultRow; writeError: boolean; suggestion?: LowConfidenceSuggestion; kept?: boolean }> {
  const out = await resolveLocation(d)

  // Safety: a no-coordinate failure must NEVER blank an existing pin. When both
  // providers return nothing — a transient outage or a misconfigured/denied key
  // — for a row that ALREADY has coordinates, keep the old pin instead of nulling
  // it. (Genuinely ungeocodable roving posts have no coords to protect, so they
  // still record 'failed'.) This is what stops a key hiccup from wiping the map.
  const lookupFailed = out.precision === 'failed' && out.lat == null
  if (lookupFailed && d.latitude != null && !isUngeocodable(d)) {
    return {
      row: {
        id: d.id, name: d.name,
        precision: (d.geocode_precision as GeocodePrecision | null) ?? 'failed',
        source: (d.geocode_source as GeocodeResultRow['source']) ?? undefined,
      },
      writeError: false, kept: true,
    }
  }

  let writeError = false
  if (!dryRun) {
    const { error } = await admin.from('detachments').update({
      latitude: out.lat ?? null, longitude: out.lng ?? null,
      geocode_precision: out.precision, geocode_source: out.source,
      geocoded_at: new Date().toISOString(), geocode_stale: false,
      geocode_query: out.query,
    } as never).eq('id', d.id)
    if (error) { writeError = true; console.error('[geocode] write failed', { detachmentId: d.id, error }) }
  }
  const suggestion = out.rejectedPlace
    ? { id: d.id, name: d.name, placeName: out.rejectedPlace.placeName, placeAddress: out.rejectedPlace.formattedAddress, lat: out.rejectedPlace.lat, lng: out.rejectedPlace.lng }
    : undefined
  return { row: { id: d.id, name: d.name, precision: out.precision, source: out.source }, writeError, suggestion }
}

// Geocode the chosen scope of active detachments. dryRun=true computes WITHOUT
// writing. `limit` caps the per-run row count (the cron passes 100 to bound the
// up-to-2-Google-calls-per-row, unthrottled, sequential loop); the manual action
// passes no limit (unchanged behavior). `capped` is true when more rows matched
// than were processed — overflow is handled on the next run.
export async function runGeocodeBatch(
  admin: AdminClient,
  opts: { scope?: GeocodeScope; dryRun?: boolean; limit?: number } = {},
): Promise<GeocodeBatchRun> {
  const scope = opts.scope ?? 'attention'
  const dryRun = opts.dryRun ?? false
  const all = await selectPending(admin, scope)
  const capped = opts.limit != null && all.length > opts.limit
  const pending = opts.limit != null ? all.slice(0, opts.limit) : all

  const results: GeocodeResultRow[] = []
  const lowConfidence: LowConfidenceSuggestion[] = []
  let writeErrors = 0
  let keptExisting = 0
  for (const d of pending) {
    const { row, writeError, suggestion, kept } = await geocodeAndWrite(admin, d, dryRun)
    results.push(row)
    if (writeError) writeErrors++
    if (suggestion) lowConfidence.push(suggestion)
    if (kept) keptExisting++
  }

  return {
    report: summarizeGeocodeResults(results),
    committed: !dryRun, writeErrors, lowConfidence, keptExisting,
    processed: pending.length, capped,
  }
}

// f1 — durable per-run trail. logAuditEvent supports actor_role 'system'; pass it
// explicitly (a cron has no session, which would otherwise resolve to 'anonymous').
// No migration: writes to the existing audit_log table.
export async function recordGeocodeCronRun(run: GeocodeBatchRun): Promise<void> {
  await logAuditEvent({
    action: AUDIT_ACTIONS.detachment.geocode_cron_run,
    resourceType: 'detachments',
    actor: { role: 'system' },
    metadata: {
      processed: run.processed, committed: run.committed, writeErrors: run.writeErrors,
      lowConfidence: run.lowConfidence.length, keptExisting: run.keptExisting, capped: run.capped,
    },
  })
}

export async function notifyStaleGeocodeErrors(run: GeocodeBatchRun): Promise<void> {
  if (run.writeErrors <= 0) return
  // Registry-gated (kind detachment.geocode_cron_errors): honors the Settings
  // off-switch, channels, and configured audience. Fire-and-forget — never fails the cron.
  await notifyAdmins({
    allFailed: 'queue',
    type: 'detachment.geocode_cron_errors',
    priority: 'high',
    title: `Geocode auto-retry: ${run.writeErrors} write error(s)`,
    body: `The nightly stale-geocode retry processed ${run.processed} site(s) and hit ${run.writeErrors} write error(s). Check the geocoding tool and Google API key/billing.`,
    payload: { processed: run.processed, writeErrors: run.writeErrors, committed: run.committed },
  })
}
