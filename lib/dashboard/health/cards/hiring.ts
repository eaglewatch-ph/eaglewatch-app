// lib/dashboard/health/cards/hiring.ts
// Hiring Funnel card compute module (§3.4).
// Classification: 'operations'.
//
// Internal pipeline (no applicant data exists — spec confirmed):
//   Stage 1: for-interview → 'for_interview'
//   Stage 2: OJT/training → 'for_ojt'
//   Stage 3: AO-issued (training complete, awaiting post) → 'new_guard' + 'issued_assignment_order'
//   Stage 4: on-duty → 'on_duty' + 'borrowed'

import type { HiringFunnelData, HiringStage } from '../types'
import type { SupabaseClient } from '@supabase/supabase-js'
import { EMPLOYEE_ON_DUTY_COUNTED_STATUSES } from '@/lib/employee-statuses'

// Bucket definitions: each stage maps to 1..N employee statuses.
const STAGE_DEFS: Array<{ label: string; colorKey: string; statuses: string[] }> = [
  { label: 'For Interview',          colorKey: 'stage1', statuses: ['for_interview'] },
  { label: 'OJT / Training',         colorKey: 'stage2', statuses: ['for_ojt'] },
  { label: 'Assignment Order Issued', colorKey: 'stage3', statuses: ['new_guard', 'issued_assignment_order'] },
  { label: 'On Duty',                colorKey: 'stage4', statuses: [...EMPLOYEE_ON_DUTY_COUNTED_STATUSES] },
]

/** Pure helper — exported for unit tests. Maps per-stage counts → labeled stages
 *  (counts array index-aligned with STAGE_DEFS). */
export function buildHiringStages(counts: number[]): HiringStage[] {
  return STAGE_DEFS.map((def, i) => ({
    label:    def.label,
    colorKey: def.colorKey,
    count:    counts[i] ?? 0,
  }))
}

export async function computeHiring(ctx: {
  supabase: SupabaseClient
  today: string
}): Promise<HiringFunnelData> {
  // HEAD-COUNT QUERIES: the on-duty stage alone is ~7k rows — fetching rows just
  // to count them both wastes transfer AND trips PostgREST's 1000-row cap.
  // One { count: 'exact', head: true } query per stage, in parallel.
  try {
    const counts = await Promise.all(
      STAGE_DEFS.map(async def => {
        const { count, error } = await (ctx.supabase as any)
          .from('employees')
          .select('id', { count: 'exact', head: true })
          .eq('employee_type', 'guard')
          .in('status', def.statuses)
        if (error) throw error
        return count ?? 0
      }),
    )
    const stages = buildHiringStages(counts)
    const total = stages.reduce((s, st) => s + st.count, 0)
    return { stages, total, asOfMs: Date.now() }
  } catch {
    return { unavailable: true, asOfMs: Date.now(), stages: [], total: 0 }
  }
}
