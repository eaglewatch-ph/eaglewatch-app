// app/dashboard/admin/human-resources/employees/[id]/service-awards/queries.ts
// Sibling of ../prior-employment/queries.ts — same shape: server-client read,
// throws on error (the profile page.tsx caller .catch()es it to an empty
// array so a transient failure never takes the whole profile down).
import { createClient } from '@/lib/supabase/server'
import type { AwardTransition, MilestoneAwardStatus, ServiceAwardRow } from '@/lib/experience/types'

type RawAwardRow = {
  id: string
  milestone_years: number
  anniversary_date: string
  status: string
  prepared_at: string | null
  prepared_by: string | null
  prepared_note: string | null
  awarded_at: string | null
  awarded_by: string | null
  awarded_note: string | null
  skipped_at: string | null
  skipped_by: string | null
  skipped_note: string | null
}

export async function listServiceAwards(employeeId: string): Promise<ServiceAwardRow[]> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('experience_milestone_awards')
    .select(
      'id, milestone_years, anniversary_date, status, ' +
      'prepared_at, prepared_by, prepared_note, ' +
      'awarded_at, awarded_by, awarded_note, ' +
      'skipped_at, skipped_by, skipped_note',
    )
    .eq('employee_id', employeeId)
    .order('anniversary_date', { ascending: false })
  if (error) throw error

  const rows = (data ?? []) as RawAwardRow[]
  if (rows.length === 0) return []

  // Resolve the *_by actor display names (small set — at most 3 stamps per
  // row, and a guard has at most a handful of milestone rows ever).
  const byIds = [...new Set(
    rows.flatMap(r => [r.prepared_by, r.awarded_by, r.skipped_by]).filter((v): v is string => v != null),
  )]
  const byName = new Map<string, string>()
  if (byIds.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: profRows } = await (supabase as any)
      .from('profiles')
      .select('id, full_name')
      .in('id', byIds)
    for (const p of (profRows ?? []) as { id: string; full_name: string | null }[]) {
      if (p.full_name) byName.set(p.id, p.full_name)
    }
  }

  const transition = (at: string | null, by: string | null, note: string | null): AwardTransition | null =>
    at == null ? null : { at, by: by ? byName.get(by) ?? null : null, note }

  return rows.map(r => {
    const status = r.status as MilestoneAwardStatus
    const latest =
      status === 'awarded' ? transition(r.awarded_at, r.awarded_by, r.awarded_note)
      : status === 'prepared' ? transition(r.prepared_at, r.prepared_by, r.prepared_note)
      : transition(r.skipped_at, r.skipped_by, r.skipped_note)
    return {
      id: r.id,
      milestoneYears: r.milestone_years,
      anniversaryDate: r.anniversary_date,
      status,
      latest,
    }
  })
}
