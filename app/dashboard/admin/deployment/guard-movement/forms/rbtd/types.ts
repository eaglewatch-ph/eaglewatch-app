// Shared types for the Request Back to Duty form tabs (Phase 1 split).
//
// `detachment_id` and `durationDays` are extensions over what the form
// originally tracked — Phase 3 needs them for detachment-scoped pickers
// and a duration-based compliance helper, so they're surfaced here as
// part of the Phase 1 plumbing.

export type ActiveLeave = {
  id: string
  movement_type: string
  effective_date: string
  expected_return: string | null
  detachment_id: string | null
  durationDays: number
} | null
