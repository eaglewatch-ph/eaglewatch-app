// The fixed CSV column order (spec §12) and the JSON schema block. Pure.
export const CI_CSV_COLUMNS = [
  'ref', 'incident_at', 'filed_at', 'resolved_at', 'first_emailed_at', 'last_emailed_at', 'stage', 'review_status', 'risk', 'type',
  'criticality', 'agency_response', 'guard_controllability', 'client', 'area', 'city', 'region', 'pc', 'site', 'sa', 'owner', 'resolver',
  'cctv_requested', 'cctv_requested_at', 'cctv_form', 'cctv_form_uploaded_at', 'cctv_given', 'cctv_given_at',
  'photo_count', 'video_count', 'gps', 'time_spent_mins', 'delivery_status', 'resent', 'days_to_resolve', 'days_resolved_to_emailed', 'filing_lag_hours',
  'who', 'what', 'when', 'where', 'why', 'how', 'actions_taken', 'investigation_result', 'recommendation', 'resolution_notes',
] as const
export const CI_TS_COLUMNS = new Set(['incident_at', 'filed_at', 'resolved_at', 'first_emailed_at', 'last_emailed_at', 'cctv_requested_at', 'cctv_form_uploaded_at', 'cctv_given_at'])
export const CI_SCHEMA = {
  // v2 (3d-2): the JSON export's current.by_sa rows may carry ai_* keys (see ai_keys). v1 had none; nothing was removed or renamed.
  version: 2,
  summary: 'now = public.ci_stats_now(p); current = public.ci_stats(p); previous = the immediately preceding window when cmp=1.',
  csv_columns: CI_CSV_COLUMNS,
  ai_keys: 'Added in version 2: each current.by_sa row of the JSON export may carry ai_checked, ai_proposed and ai_accepted, raw counts of AI-checked reports, proposed corrections and accepted corrections for that SA over the export range (null when the SA has no checked report). The keys are omitted entirely for a viewer outside the AI-rates audience. The CSV column order is unchanged.',
  timestamps: 'ISO 8601 with offset in JSON; PHT wall-clock in the CSV; bucket keys are PHT calendar dates (first day of the period).',
  definitions: 'Each figure is computed by the public.ci_stats(p) and public.ci_stats_now(p) database functions; csv_columns lists the export columns in order.',
}
