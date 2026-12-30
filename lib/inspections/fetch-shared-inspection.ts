import 'server-only'
import { cache } from 'react'
import { createAdminClient } from '@/lib/supabase/admin'
import { signSharedMedia } from '@/lib/storage/media-signed'
import { isShareTokenUsable } from '@/lib/sharing/share-token'
import {
  minimizeInspectionSpForPublic,
  minimizeInspectionDetForPublic,
  type PublicInspectionSp,
  type PublicInspectionDet,
  type RawSharedSpRow,
  type RawSharedDetRow,
} from '@/lib/inspections/public-share'
import { getInspectionSharingSettings } from '@/lib/inspections/sharing-settings'
import { INSPECTION_KINDS, isInspectionKind, type InspectionKind } from '@/lib/inspections/share-kinds'
import { logAuditEvent } from '@/lib/audit-log'
import { logPublicShareFailure } from '@/lib/sharing/sharing-settings-core'

export type PublicInspection =
  | { shape: 'sp'; kind: InspectionKind; data: PublicInspectionSp }
  | { shape: 'det'; kind: InspectionKind; data: PublicInspectionDet }

// SP: store_id FK→detachments (CLAUDE.md invariant #4), so embed is detachments!store_id(...)
const SP_SELECT = `
  inspection_ref, overall_score, submitted_at, guard_name,
  travel_time_mins, time_spent_mins, visit_date, end_date, start_time, end_time, time_since_last_activity_mins,
  latitude, longitude, photo_url, submitted_by,
  bearing_rating, uniform_appearance_rating, alertness_rating, politeness_rating,
  cellphone_compliance_rating, uir_rating, critical_incident_rating, attendance_rating,
  logbook_rating, uniform_hygiene_deviations,
  travel_path_signed, travel_paths_completed_count,
  health_declaration_required, health_declaration_done,
  opening_closing_required, opening_closing_checklist_done,
  lfo_compliant, tickler_policy_compliant, bag_inspection_compliant,
  midnight_sales_violation, parking_overstaying, break_receipts_compliant,
  generator_set_ok, alarm_backdoor_ok, parking_monitored,
  drive_thru_present, drive_thru_checked,
  cctv_defective_count, dvr_defective_count, parking_slots_count,
  rm_mic_on_duty, rm_mic_name, rm_mic_concerns, sa_recommendation,
  security_assistants:employees!sa_id(full_name),
  detachments!store_id(name, clients(name, logo_url, logo_public))
`

const DET_SELECT = `
  submitted_at, visit_date, end_date, time_in, time_out, travel_time_mins, time_spent_mins,
  cellphone_policy_ok, firearms_policy_ok, uniform_haircut_ok, biometrics_ok,
  logbook_recording_ok, ddo_license_ok, guard_post_jd_ok, key_handling_ok,
  frisking_policy_ok, guard_mounting_ok, forecast_schedule_ok, accessibility_form_ok,
  manpower_tracker_ok, guard_list_ok, post_rotation_ok, shift_rotation_ok,
  mdbdo_ratio_ok, vehicle_stat_report_ok, viber_text_formats_ok, client_reports_ok,
  egts_chips_ok, motorcycle_standard_ok, agency_equipment_ok, client_equipment_ok,
  guard_appraisal_done,
  security_hazards_notes, total_violations, remarks,
  latitude, longitude, photo_url, submitted_by,
  security_assistants:employees!sa_id(full_name),
  detachments!detachment_id(name, clients(name, logo_url, logo_public))
`

/** Validate a share token via the service-role admin client and return the
 *  data-minimized Inspection (dispatched on kind/shape), or null if
 *  missing/expired/revoked/trashed/unknown-kind, 'disabled' if the org
 *  kill-switch is off, or 'unavailable' if a read failed (settings, token or
 *  report row) — fail closed, nothing is served. */
async function fetchSharedInspectionImpl(
  token: string,
): Promise<PublicInspection | null | 'disabled' | 'unavailable'> {
  // Master valve: kill-switch first, before any token validation.
  // A failed settings read is 'unavailable' (fail closed, honest copy), not 'disabled'.
  const s = await getInspectionSharingSettings({ publicPage: true })
  if (!s) return 'unavailable'
  if (!s.enabled) return 'disabled'

  const admin = createAdminClient()
  const { data: tok, error: tokErr } = await (admin as any)
    .from('inspection_share_tokens')
    .select('resource_kind, resource_id, expires_at, revoked_at, last_seen_at')
    .eq('token', token)
    .maybeSingle()

  if (tokErr) { logPublicShareFailure('[share-link] public token read failed (inspection)', tokErr.message); return 'unavailable' }
  const t = tok as {
    resource_kind: string
    resource_id: string
    expires_at: string
    revoked_at: string | null
    last_seen_at: string | null
  } | null
  if (!t || !isShareTokenUsable(t, new Date())) return null
  if (!isInspectionKind(t.resource_kind)) return null

  const kind = t.resource_kind

  // First-view audit: fire once when last_seen_at is NULL (anon actor on this public route).
  const firstView = t.last_seen_at == null
  const { table, shape } = INSPECTION_KINDS[kind]
  const select = shape === 'sp' ? SP_SELECT : DET_SELECT

  const { data, error: rowErr } = await (admin as any)
    .from(table)
    .select(select)
    .eq('id', t.resource_id)
    .is('deleted_at', null)
    .maybeSingle()
  if (rowErr) { logPublicShareFailure('[share-link] public report read failed (inspection)', rowErr.message); return 'unavailable' }
  if (!data) return null

  // Stamp the first view only now the report has loaded: a failed (or empty)
  // read must not consume the first-view audit — nothing was viewed.
  const { error: stampErr } = await (admin as any)
    .from('inspection_share_tokens')
    .update({ last_seen_at: new Date().toISOString() })
    .eq('token', token)
  // The report already loaded, so a failed stamp is logged, not 'unavailable'.
  // Skip the first-view audit too: last_seen_at stays NULL, so auditing here
  // would write a *.share_link_viewed row on every view while the write fails.
  if (stampErr) logPublicShareFailure('[share-link] public stamp failed (inspection)', stampErr.message)

  if (firstView && !stampErr) {
    void logAuditEvent({
      action: 'inspection.share_link_viewed',
      resourceType: 'inspection_share_tokens',
      resourceId: token,
      metadata: { resource_kind: kind, resource_id: t.resource_id },
    }).catch(() => {})
  }

  const row = data as unknown as { photo_url: string | null; submitted_by: string | null }
  const [photo] = await signSharedMedia({
    values: [row.photo_url], bucket: 'photos', ownerId: row.submitted_by, staffUploaderAllowed: true,
    // Planet Sports photos uploaded before 2026-05-07 sit in the general folder of the same shape.
    allowedFolders: [table.replace(/_/g, '-'), `sa-inspections-${shape}`],
  })
  if (shape === 'sp') {
    return { shape: 'sp', kind, data: { ...minimizeInspectionSpForPublic(data as unknown as RawSharedSpRow), photo_path: photo } }
  }
  return { shape: 'det', kind, data: { ...minimizeInspectionDetForPublic(data as unknown as RawSharedDetRow), photo_path: photo } }
}

// cache()-wrapped: generateMetadata and the page both call this in one
// request; dedupe keeps the first-view audit + last_seen_at side effects
// firing once.
export const fetchSharedInspection = cache(fetchSharedInspectionImpl)
