// Shared types for the UIR → McDo Microsoft Form auto-send (plan
// docs/superpowers/plans/2026-11-12-uir-mcdo-autosend.md, spec D1–D20).
// Plain types and constants only: safe to import from client components.

import type { RiskCategory } from '@/types/reports'

/** Delivery state of one McDo UIR (`uir_mcdo_sends.state`). */
export type SendState =
  | 'received'
  | 'held'
  | 'skipped_repeat'
  | 'skipped_duplicate'
  | 'awaiting_ai'
  | 'queued'
  | 'sending'
  | 'sent'
  | 'uncertain'
  | 'not_eligible'
  | 'failed'
  | 'skipped_franchise'

export const SEND_STATES: readonly SendState[] = [
  'received',
  'held',
  'skipped_repeat',
  'skipped_duplicate',
  'awaiting_ai',
  'queued',
  'sending',
  'sent',
  'uncertain',
  'not_eligible',
  'failed',
  'skipped_franchise',
] as const

/** Rows in these states are never sent again automatically (plan "State rules"). */
export const LOCKED_STATES: readonly SendState[] = ['sent', 'skipped_duplicate', 'uncertain'] as const

export type Lane = 'new' | 'backlog'

export type HoldReason =
  | 'held_type'
  | 'no_classification'
  | 'no_store_link'
  | 'no_roving_pick'
  | 'store_incomplete'
  | 'store_closed'
  | 'pc_not_in_form'
  | 'form_changed'
  | 'too_long'
  | 'incident_time_suspect'
  | 'ai_failed'
  | 'incomplete_answers'

export const HOLD_REASONS: readonly HoldReason[] = [
  'held_type',
  'no_classification',
  'no_store_link',
  'no_roving_pick',
  'store_incomplete',
  'store_closed',
  'pc_not_in_form',
  'form_changed',
  'too_long',
  'incident_time_suspect',
  'ai_failed',
  'incomplete_answers',
] as const

/** McDo "STATUS OF INCIDENT" choice texts (byte-exact live text is re-read from the form). */
export type McdoStatus = 'FOR FOLLOW-UP' | 'PROGRESS REPORT TO FOLLOW' | 'CASE CLOSED'
export const MCDO_STATUSES: readonly McdoStatus[] = ['FOR FOLLOW-UP', 'PROGRESS REPORT TO FOLLOW', 'CASE CLOSED'] as const

/** McDo colour codes use the same four colours as our risk categories. */
export type McdoColour = RiskCategory
export const MCDO_COLOURS: readonly McdoColour[] = ['blue', 'red', 'orange', 'green'] as const

export type FormTarget = 'test' | 'mcdo'

export type StatusSource = 'sa' | 'rule'
export type AiTidy = 'pending' | 'applied' | 'no_fixes'

export type AttemptPhase = 'dispatching' | 'replied' | 'abandoned'
export type AttemptOutcome = 'sent' | 'rejected' | 'throttled' | 'uncertain'

export type ReceiptSource = 'sent' | 'manual' | 'duplicate' | 'import_resolved'

export type SendEventSource =
  | 'trigger'
  | 'classifier'
  | 'ai'
  | 'sender'
  | 'sa'
  | 'admin'
  | 'import'
  | 'sweep'
  | 'reconcile'

/** One `uir_mcdo_sends` row as read by the server (snake_case DB shape). */
export type SendRow = {
  uir_id: string
  lane: Lane
  state: SendState
  input_rev: number
  prepared_input_rev: number | null
  hold_reasons: HoldReason[]
  held_checked_at: string | null
  incident_day: string | null
  filed_at: string | null
  chain_group: string | null
  chain_generation: number | null
  ready_at: string | null
  approved_by: string | null
  mcdo_status: McdoStatus | null
  status_source: StatusSource | null
  override_mcdo_type: string | null
  override_by: string | null
  ai_suggested_type: string | null
  /** Set just before the AI type suggestion is requested; null = never asked (a budget or deadline skipped it). */
  ai_type_asked_at: string | null
  ai_tidy: AiTidy | null
  ai_op_id: string | null
  ai_failures: number
  chain_first_uir_id: string | null
  repeat_of_uir_id: string | null
  is_update: boolean
  force_send: boolean
  mapping_version: number | null
  store_hash: string | null
  definition_hash: string | null
  response_id: string | null
  sent_attempt_id: string | null
  sent_at: string | null
  duplicate_response_id: string | null
  duplicate_cleared_by: string | null
  claim_id: string | null
  claimed_at: string | null
  edited_after_send: boolean
  ineligible_after_send: boolean
  last_error_code: string | null
  next_attempt_at: string | null
  created_at: string
  updated_at: string
}

/** One `uir_mcdo_attempts` row (snake_case DB shape). */
export type AttemptRow = {
  id: string
  uir_id: string
  target: FormTarget
  claim_id: string | null
  lease_owner: string | null
  input_rev: number | null
  payload: Record<string, string>
  payload_hash: string
  definition_hash: string
  mapping_version: number | null
  phase: AttemptPhase
  outcome: AttemptOutcome | null
  http_status: number | null
  response_id: string | null
  started_at: string
  finished_at: string | null
  actor: string | null
}

/** One question of a live Microsoft Form definition (Task 3 parses, Task 4 resolves). */
export type FormQuestion = {
  id: string
  title: string
  type: string
  required: boolean
  order: number
  /** Live choice texts, byte-exact (trailing spaces and typos kept). */
  choices: string[]
  /** Per-choice branch targets (question id or null), parallel to `choices`. */
  branchInfo: Array<string | null>
}

export type FormDefinition = {
  formId: string
  title: string
  ownerTenantId: string
  ownerId: string
  isAnonymous: boolean
  requiresUniqueResponse: boolean
  hasCaptcha: boolean
  acceptingResponses: boolean
  startDate: string | null
  endDate: string | null
  questions: FormQuestion[]
}

export type FormTargetConfig = {
  target: FormTarget
  formId: string
  /** Response-page URL the id was read from (never logged). */
  formUrl: string
}

/** One answer on the wire: `{ questionId, answer1 }` (docs/agent-guide/mcdo-form-sender.md). */
export type Answer = { questionId: string; answer1: string }
