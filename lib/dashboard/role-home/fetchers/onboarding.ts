import { createClient } from '@/lib/supabase/server'

export type OnboardingSummary = { total: number; newGuard: number; ojt: number; interview: number }

const ONBOARDING_STATUSES = ['new_guard', 'for_ojt', 'for_interview'] as const

const chunk = <T,>(a: T[], n = 50): T[][] =>
  Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n))

/** Pipeline counts (new_guard / for_ojt / for_interview) for guards whose home detachment is in scope. */
export async function getOnboardingForDetachments(detIds: string[]): Promise<OnboardingSummary> {
  if (detIds.length === 0) return { total: 0, newGuard: 0, ojt: 0, interview: 0 }
  const supabase = await createClient()
  let newGuard = 0, ojt = 0, interview = 0
  for (const ids of chunk(detIds)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabase as any)
      .from('employees').select('status')
      .in('detachment_id', ids)
      .in('status', ONBOARDING_STATUSES as readonly string[])
    for (const r of (data ?? [])) {
      if (r.status === 'new_guard') newGuard++
      else if (r.status === 'for_ojt') ojt++
      else if (r.status === 'for_interview') interview++
    }
  }
  return { total: newGuard + ojt + interview, newGuard, ojt, interview }
}
