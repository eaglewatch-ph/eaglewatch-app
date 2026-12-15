'use server'

import { createClient } from '@/lib/supabase/server'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import type { EpisodeWithContext } from './types'
import { sortEpisodesForTimeline } from './sort'
import { readFailed } from '@/app/dashboard/admin/human-resources/employees/[id]/read-status'

/**
 * Load all episodes for the employee at `employeeId` AND all episodes from
 * any sibling employees row sharing the same person_group_id.  This is
 * what makes the timeline show the typo-pair case correctly (e.g., when
 * the same person has two employees rows linked via person_group_id, both
 * sets of episodes render in one timeline).
 *
 * For OPEN episodes, ep.detachment_id is NULL by design; fall back to
 * employees.detachment_id's name.
 *
 * Returned in display order (open first, then by start_date DESC).
 * null = a read failed (the caller says so; [] would read as "no history").
 */
export async function loadEmployeeEpisodes(
  employeeId: string,
): Promise<EpisodeWithContext[] | null> {
  if (!employeeId) return []

  // Had no check of any kind. Both call sites are the HR employee profile
  // (page.tsx and the Work Experience tab), but as a 'use server' export it was
  // its own endpoint: any signed-in account could pass an arbitrary employeeId
  // and read that person's employment history — exit_reason and notes included,
  // plus the same for every person_group_id sibling. The table's own RLS is
  // `is_active_user() AND true`, i.e. any active account, so it did not scope
  // this at all; note the WRITE side of the same table is admin-only
  // (`episodes: admin write`), which is the asymmetry that gave this away.
  const access = await getAdminAccess()
  if (!canViewSection(access, 'human-resources')) return []

  const supabase = await createClient()

  // The cross-person_group_id JOIN is awkward in PostgREST embed syntax,
  // so we do two trips: (1) get the employee's person_group_id, (2) fetch
  // all episodes whose employee_id is in the set of person_group siblings.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const empRes = await (supabase as any)
    .from('employees')
    .select('person_group_id')
    .eq('id', employeeId)
    .maybeSingle()
  if (readFailed(empRes)) {
    console.error('[employee-episodes] person-group read failed', empRes?.error)
    return null
  }
  const emp = empRes?.data
  const pgid: string | null = emp?.person_group_id ?? null

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let siblingIdsQuery = (supabase as any)
    .from('employees')
    .select('id, full_name, detachment_id, position')
  siblingIdsQuery = pgid
    ? siblingIdsQuery.eq('person_group_id', pgid)
    : siblingIdsQuery.eq('id', employeeId)
  const siblingsRes = await siblingIdsQuery
  if (readFailed(siblingsRes)) {
    console.error('[employee-episodes] sibling employees read failed', siblingsRes?.error)
    return null
  }
  const siblings = siblingsRes?.data
  const siblingRows = (siblings ?? []) as Array<{
    id: string
    full_name: string | null
    detachment_id: string | null
    position: string | null
  }>
  const siblingIds = siblingRows.map((r) => r.id)
  const empByIdMap = new Map(siblingRows.map((r) => [r.id, r]))

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const episodesRes = await (supabase as any)
    .from('employee_employment_episodes')
    .select('*, detachments:detachment_id(name)')
    .in('employee_id', siblingIds)
  if (readFailed(episodesRes)) {
    console.error('[employee-episodes] episodes read failed', episodesRes?.error)
    return null
  }
  const episodes = episodesRes?.data

  // Fetch detachment names for the current-detachment fallback (open episodes)
  const detIds = Array.from(
    new Set(
      siblingRows
        .map((r) => r.detachment_id)
        .filter((id): id is string => Boolean(id)),
    ),
  )
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: currentDets } = detIds.length
    ? await (supabase as any).from('detachments').select('id, name').in('id', detIds)
    : { data: [] }
  const detNameById = new Map(
    ((currentDets ?? []) as Array<{ id: string; name: string }>).map((d) => [d.id, d.name]),
  )

  const rows = ((episodes ?? []) as Array<{
    id: string
    employee_id: string
    guard_code: string | null
    start_date: string | null
    end_date: string | null
    exit_reason: EpisodeWithContext['exit_reason']
    detachment_id: string | null
    position: string | null
    source: EpisodeWithContext['source']
    notes: string | null
    created_at: string
    created_by: string | null
    detachments: { name: string } | null
  }>).map<EpisodeWithContext>((r) => {
    const empRow = empByIdMap.get(r.employee_id)
    const isOpen = r.exit_reason === null
    return {
      id: r.id,
      employee_id: r.employee_id,
      guard_code: r.guard_code,
      start_date: r.start_date,
      end_date: r.end_date,
      exit_reason: r.exit_reason,
      detachment_id: r.detachment_id,
      position: r.position ?? (isOpen ? empRow?.position ?? null : null),
      source: r.source,
      notes: r.notes,
      created_at: r.created_at,
      created_by: r.created_by,
      detachment_name:
        r.detachments?.name
        ?? (isOpen && empRow?.detachment_id
              ? detNameById.get(empRow.detachment_id) ?? null
              : null),
      episode_for_name: empRow?.full_name ?? '—',
    }
  })

  return sortEpisodesForTimeline(rows)
}
