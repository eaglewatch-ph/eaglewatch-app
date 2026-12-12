// lib/ias/types.ts
//
// Shared types for IAS records. Safe for both client and server imports —
// no DB or framework dependencies.

export type IasPostSuspensionAction = 'return' | 'do_not_return'
export type IasActionTaken =
  | 'warning'
  | 'suspension'
  | 'defer_suspension'
  | 'stagger_suspension'
  | 'dismissal'

export type IasRecordDraft = {
  // Linkage (server fills these on insert)
  parent_movement_id?: string
  guard_id: string
  detachment_id?: string | null

  // Header
  deviation?: string | null
  understanding_acceptance?: string | null
  length_of_stay_months?: number | null
  time_observed?: string | null

  // A. Incident Report
  incident_who?: string | null
  incident_what?: string | null
  incident_where?: string | null
  incident_when?: string | null
  incident_why?: string | null

  // B. Supervisor's Recommendation
  offense?: string | null
  demerits_offense?: number | null
  demerits_total_6mo?: number | null
  penalty_days?: number | null
  deferred_punishment_days?: number | null
  ask_to_resign?: boolean | null
  post_suspension_action?: IasPostSuspensionAction | null
  commander_printed_name?: string | null
  commander_signed_at?: string | null

  // Section C — filled by Discipline staff.
  // discipline_officer_id + discipline_officer_signed_at are set by the
  // server action, not the form draft.
  action_taken?: string | null
  suspension_no_days?: number | null
  suspension_duration?: string | null  // e.g. "5 days"; free-text for cases where days alone don't capture the structure
  rtb_date?: string | null              // YYYY-MM-DD
}

export type IasRecord = IasRecordDraft & {
  id: string
  blotter_case_no: string
  filed_by: string
  filed_at: string
  guard_signed_at?: string | null
  discipline_officer_id?: string | null
  discipline_officer_signed_at?: string | null
  voided_at?: string | null
  void_reason?: string | null
  created_at: string
  updated_at: string
}
