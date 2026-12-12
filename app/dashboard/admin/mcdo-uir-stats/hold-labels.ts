// Client-safe wording for hold reasons (the server-only copy lives in lib/mcdo-form/progress.ts, which a client component cannot import).
import type { HoldReason } from '@/lib/mcdo-form/types'

export const HOLD_LABELS: Record<HoldReason, string> = {
  held_type: 'Type on hold',
  no_classification: 'No McDo type chosen',
  no_store_link: 'Store not linked',
  no_roving_pick: 'Store not picked (roving)',
  store_incomplete: 'Store details missing',
  store_closed: 'Store closed',
  pc_not_in_form: 'PC not on the form',
  form_changed: 'Form changed',
  too_long: 'Text too long',
  incident_time_suspect: 'Incident time looks wrong',
  ai_failed: 'AI tidy-up failed',
  incomplete_answers: 'Answers incomplete',
}
