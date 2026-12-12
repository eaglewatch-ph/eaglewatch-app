// lib/post-inspections/types.ts
//
// Row shapes for the Post Inspections settings tables (PR1). Hand-written —
// the generated Database type is stale (see CLAUDE.md); queries cast
// (supabase as any) and narrow to these.

export type InspectionShift = 'DS' | 'NS'

export type InspectionConfig = {
  id: string
  detachment_id: string
  enabled: boolean
  target_pct: number
  // Per-detachment findings detector thresholds (defaults 200/5/20/45).
  distance_threshold_m: number
  backfill_min_count: number
  backfill_window_min: number
  backfill_near_end_min: number
  // Concurrency token for the round-windows editor (bumped by replace_inspection_round_windows).
  round_windows_rev: number
  created_at: string
  updated_at: string
}

export type InspectionQuadrant = {
  id: string
  detachment_id: string
  name: string
  sort_order: number
  updated_at: string
}

export type InspectionQuadrantPost = {
  quadrant_id: string
  post_id: string
}

export type InspectionAssignment = {
  id: string
  detachment_id: string
  supervisory_post_id: string
  shift: InspectionShift
  covers_all: boolean
  quadrant_ids: string[]
  rounds_per_shift: number
  required_checks_per_shift: number
  is_active: boolean
  updated_at: string
}

export type InspectionRoundWindow = {
  id: string
  detachment_id: string
  shift: InspectionShift
  round_no: number
  start_time: string // 'HH:MM:SS' from Postgres time
  end_time: string
}

// The slice of detachment_posts the settings surface needs (mirrors
// RosterPost in lib/dar/build-roster.ts plus is_active/display_order).
export type PoolPost = {
  id: string
  post_code: string
  post_name: string
  shift_filter: 'DS' | 'NS' | 'BOTH' | null
  command_role: 'dc' | 'adc' | null
  post_type: 'permanent' | 'temporary'
  is_active: boolean
  display_order: number
}

export type InspectionSettingsBundle = {
  detachment: { id: string; name: string }
  config: InspectionConfig | null
  quadrants: InspectionQuadrant[]
  quadrantPosts: InspectionQuadrantPost[]
  assignments: InspectionAssignment[]
  roundWindows: InspectionRoundWindow[]
  posts: PoolPost[]
}

// — PR2: form builder rows —

import type { FlagRule, QuestionType } from './form'

export type InspectionTemplate = {
  id: string
  detachment_id: string
  name: string
  status: 'active' | 'archived'
  current_version_id: string | null
  created_at: string
  updated_at: string
}

export type InspectionTemplateVersion = {
  id: string
  template_id: string
  version_no: number
  published_at: string | null
  created_at: string
  updated_at: string
}

export type InspectionQuestionRow = {
  id: string
  version_id: string
  question_key: string
  section_label: string
  label: string
  type: QuestionType
  options: string[]
  required: boolean
  flag_rule: FlagRule | null
  sort_order: number
}

// — PR3: filing rows —

export type InspectionSubmission = {
  id: string
  detachment_id: string
  post_id: string
  post_name_snapshot: string
  quadrant_id: string | null
  shift: InspectionShift
  round_no: number | null
  inspection_date: string // 'YYYY-MM-DD'
  template_version_id: string
  submitted_by: string
  submitted_by_employee_id: string | null
  guard_id: string | null
  guard_name_snapshot: string | null
  dar_entry_id: string | null
  filed_at: string
  latitude: number | null
  longitude: number | null
  accuracy_m: number | null
  distance_m: number | null
  status: 'submitted' | 'amended'
  created_at: string
  updated_at: string
}

export type InspectionAnswer = {
  submission_id: string
  question_id: string
  question_key: string
  value_text: string | null
  value_number: number | null
  value_time: string | null
  value_choice: string | null
  photo_url: string | null
  flagged: boolean
  flag_severity: 'warning' | 'serious' | null
}

/** The slice of a submission the home page / progress math needs. */
export type SubmissionLite = {
  id: string
  post_id: string
  shift: InspectionShift
  round_no: number | null
  filed_at: string
}
