// lib/sa-payroll/corrections/target-state.ts  (SERVER-ONLY)
//
// Is this sound-off an open duty RIGHT NOW, and is its SA simply still on shift? Same canonical row set and the
// same engine path as the preview, so the Fix dialog's options and the preview can never disagree.
// "On duty now" is the engine's structural verdict (pairableOpenIdx via splitOnDutyNow), never an age check
// on the latest Start. A failed read is `unavailable`, never `not_open`.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadContext, loadEngineInputs, openDutyOf, windowLedgers } from './canonical'
import type { OpenKind, SoundoffRow } from './types'

export type TargetState =
  | { state: 'open'; kind: OpenKind; onDutyNow: boolean; target: SoundoffRow }
  | { state: 'not_open'; target: SoundoffRow | null }
  | { state: 'unavailable' }

export async function classifyTargetOpenDuty(admin: SupabaseClient, soundoffId: string, nowMs: number): Promise<TargetState> {
  const c = await loadContext(admin, { soundoffId, proposedAt: null })
  if (c.state === 'unavailable') return { state: 'unavailable' }
  if (c.state === 'not_open') return { state: 'not_open', target: c.target }
  try {
    const open = openDutyOf(windowLedgers(c.ctx, await loadEngineInputs(admin, c.ctx), c.ctx.all), c.ctx.target.id, nowMs)
    return open ? { state: 'open', ...open, target: c.ctx.target } : { state: 'not_open', target: c.ctx.target }
  } catch (error) {
    console.error('[sa-payroll/corrections] target classification read failed', { error })
    return { state: 'unavailable' }
  }
}
