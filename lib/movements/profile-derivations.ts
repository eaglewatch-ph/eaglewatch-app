// Derived/auto-fill helpers for the guard-movement forms. Server-side only.

import { createClient } from '@/lib/supabase/server'

const LEAVE_TYPES_REQUIRING_3RD_DAY = [
  'on_sick_leave',
  'on_emergency_leave',
  'on_paternity_leave',
  'on_maternity_leave',
] as const

// Latest acknowledged SL/EL/Pat/Mat movement for a guard that has not yet
// been "closed" by a follow-up assignment_order / request_back_to_duty /
// awol_confirmed / exit movement. Returns null if no active leave exists.
// (Admin AO returns are 'deployed', never 'acknowledged' — the closer check
// below accepts both applied states so a redeployed guard reads as closed.)
export async function findActiveLeaveMovement(guardId: string): Promise<
  | { id: string; movement_type: string; effective_date: string; expected_return: string | null }
  | null
> {
  if (!guardId) return null
  const supabase = await createClient()
  const { data } = await (supabase as any)
    .from('guard_movement_reports')
    .select('id, movement_type, effective_date, expected_return, created_at')
    .eq('guard_id', guardId)
    .eq('review_status', 'acknowledged')
    .in('movement_type', LEAVE_TYPES_REQUIRING_3RD_DAY)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (!data) return null

  // Confirm no later closer exists.
  const { data: closer } = await (supabase as any)
    .from('guard_movement_reports')
    .select('id')
    .eq('guard_id', guardId)
    .in('review_status', ['acknowledged', 'deployed'])
    .gt('created_at', data.created_at)
    .in('movement_type', [
      'assignment_order','request_back_to_duty','awol_confirmed',
      'resigned','dismissed','deceased','backout',
    ])
    .limit(1)
    .maybeSingle()
  if (closer) return null

  return {
    id: data.id,
    movement_type: data.movement_type,
    effective_date: data.effective_date,
    expected_return: data.expected_return,
  }
}

// Number of 3rd-day call logs filed against a parent leave movement.
export async function getThirdDayUpdateCount(parentMovementId: string): Promise<number> {
  if (!parentMovementId) return 0
  const supabase = await createClient()
  const { count } = await (supabase as any)
    .from('leave_3rd_day_status')
    .select('id', { count: 'exact', head: true })
    .eq('parent_movement_id', parentMovementId)
  return count ?? 0
}

// Most recent acknowledged Vacation Leave for the guard (used by
// `VacationLeaveForm` ProfileFacts panel — but we keep a server version too
// so server actions can read it without a client roundtrip).
export async function getLastVacationLeaveDate(guardId: string): Promise<string | null> {
  if (!guardId) return null
  const supabase = await createClient()
  const { data } = await (supabase as any)
    .from('guard_movement_reports')
    .select('effective_date')
    .eq('guard_id', guardId)
    .eq('movement_type', 'on_vacation_leave')
    .eq('review_status', 'acknowledged')
    .order('effective_date', { ascending: false })
    .limit(1)
    .maybeSingle()
  return data?.effective_date ?? null
}
