// A client's guard requirements and their per-detachment overrides: the column names (the same on `client_requirements` and `detachments`) and the
// units staff override. A detachment column that is NULL means "same as client"; lady guard and its LG height are ONE unit.

export const REQUIREMENT_COLUMNS = [
  'ojt_days',
  'ojt_allowance',
  'additional_req',
  'final_interview_by',
  'min_years_experience',
  'height_req',
  'lady_guard_required',
  'lg_height_req',
  'education_req',
  'uniform_type',
  'iot_required',
  'ppe_exposed',
] as const

export type RequirementColumn = (typeof REQUIREMENT_COLUMNS)[number]

export type RequirementValues = {
  ojt_days: number | null
  ojt_allowance: boolean | null
  additional_req: string | null
  final_interview_by: string | null
  min_years_experience: number | null
  height_req: string | null
  lady_guard_required: boolean | null
  lg_height_req: string | null
  education_req: string | null
  uniform_type: string | null
  iot_required: boolean | null
  ppe_exposed: boolean | null
}

export type RequirementUnitId = Exclude<RequirementColumn, 'lady_guard_required' | 'lg_height_req'> | 'lady_guard'

export const REQUIREMENT_UNITS: { id: RequirementUnitId; label: string; columns: RequirementColumn[] }[] = [
  { id: 'ojt_days', label: 'OJT days', columns: ['ojt_days'] },
  { id: 'ojt_allowance', label: 'OJT allowance', columns: ['ojt_allowance'] },
  { id: 'additional_req', label: 'Additional requirements interview', columns: ['additional_req'] },
  { id: 'final_interview_by', label: 'Final interview by', columns: ['final_interview_by'] },
  { id: 'min_years_experience', label: 'Minimum years of experience', columns: ['min_years_experience'] },
  { id: 'height_req', label: 'Height (SG)', columns: ['height_req'] },
  { id: 'lady_guard', label: 'Lady guard', columns: ['lady_guard_required', 'lg_height_req'] },
  { id: 'education_req', label: 'Education', columns: ['education_req'] },
  { id: 'uniform_type', label: 'Uniform', columns: ['uniform_type'] },
  { id: 'iot_required', label: 'IOT', columns: ['iot_required'] },
  { id: 'ppe_exposed', label: 'PPE / exposed post', columns: ['ppe_exposed'] },
]
