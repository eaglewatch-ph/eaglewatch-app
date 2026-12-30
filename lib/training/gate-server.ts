import 'server-only'
import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { evaluateGate, toGateInputs, type GateDecision, type GateInputsRow } from './gate'
import { evaluateRetroGate, toRetroInputs, type RetroGateDecision } from './retro-gate'
import { getTrainingDashboardSettingsStrict, type TrainingGateMode } from './settings'

// One RPC per request, shared by both gate readers below. Two separate
// cache()'d closures each doing their own rpc() meant the training portal
// (gate state + retro locked-notice in one render tree) paid the RPC twice.
const getGateRow = cache(async (): Promise<(GateInputsRow & { retro?: unknown }) | null> => {
  const supabase = await createClient()
  const { data, error } = await (supabase as any).rpc('training_gate_inputs')
  if (error || !data) return null
  return ((Array.isArray(data) ? data[0] : data) ?? null) as (GateInputsRow & { retro?: unknown }) | null
})

// The current user's gate decision (used by the portal home + anywhere the
// server needs the same answer the middleware computed).
export const getTrainingGateState = cache(async (): Promise<GateDecision | null> => {
  const row = await getGateRow()
  if (!row) return null
  return evaluateGate(toGateInputs(row, Date.now()))
})

// The current user's retro-enforcement decision (portal locked-notice).
export const getRetroGateState = cache(async (): Promise<RetroGateDecision | null> => {
  const row = await getGateRow()
  if (!row) return null
  return evaluateRetroGate(toRetroInputs((row.retro ?? null) as any, row.employee_type, row.employee_status, Date.now()))
})

export interface GatedIncompleteCounts {
  inProcessIncomplete: number
  deployedIncomplete: number
  hasPublishedRequired: boolean
}

// Admin settings-card counts. Employee-independent aggregate via the counts RPC.
//
// Service-role admin client: training_gate_incomplete_counts is SECURITY
// DEFINER with no internal identity check, and its `authenticated` EXECUTE
// grant is revoked, so it can't be called over REST by a signed-in guard. The
// only caller is /dashboard/admin/training/compliance, whose parent layout
// already applies requireAdminSection('training') — that gate is the authz.
export async function countGatedIncomplete(): Promise<GatedIncompleteCounts> {
  const supabase = createAdminClient()
  const { data, error, status } = await (supabase as any).rpc('training_gate_incomplete_counts')
  // A lost read must not show "0 still incomplete"; an error-less status 0 reply is a network failure.
  if (error || status === 0) throw new Error('The completion gate counts did not load', { cause: error })
  const row = (Array.isArray(data) ? data[0] : data) ?? {}
  return {
    inProcessIncomplete: Number(row.in_process_incomplete ?? 0),
    deployedIncomplete: Number(row.deployed_incomplete ?? 0),
    hasPublishedRequired: Boolean(row.has_published_required ?? false),
  }
}

// The current gate mode (settings card initial value). THROWS when the settings do not load: the default is not the saved mode.
export async function getTrainingGateMode(): Promise<TrainingGateMode> {
  const sb: any = createAdminClient()
  const { gateMode } = await getTrainingDashboardSettingsStrict(sb)
  return gateMode
}
