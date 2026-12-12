// app/dashboard/admin/human-resources/experience/subreason-worklist/data.ts
// Shared loader for the sub-reason capture worklist page + its CSV route —
// one query definition so the two can never disagree about the population.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { NOT_UNDATED_EXIT_OR_FILTER } from '@/lib/experience/constants'
import {
  buildSubReasonWorklist, type SubReasonWorklist, type SubReasonWorklistEpisode,
} from '@/lib/experience/subreason-worklist'

/** Exit reasons worth chasing an interview for. Deceased is excluded by
 *  design (no sub-reason exists); the taxonomy CHECK enforces the same. */
const CHASEABLE_EXIT_REASONS = ['resigned', 'dismissed', 'backout', 'awol_permanent']

function trailing12Start(today: string): string {
  const [y, m] = today.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1 - 11, 1, 12)).toISOString().slice(0, 10)
}

export async function loadSubReasonWorklist(
  admin: SupabaseClient,
): Promise<SubReasonWorklist & { today: string }> {
  const today = getRequestTodayPHT()
  const since = trailing12Start(today)

  // Placeholder-dated bulk-close episodes are excluded like every other
  // Experience surface: their exit "date" is the 2026-05-27 import stamp, so
  // "days since exit" would be fiction — and none of them have a movement to
  // record against anyway.
  const episodes = await fetchAllRows<SubReasonWorklistEpisode>(() =>
    (admin as any)
      .from('employee_employment_episodes')
      .select('id, employee_id, end_date, exit_reason, detachment_id, exit_movement_id')
      .in('exit_reason', CHASEABLE_EXIT_REASONS)
      .is('exit_sub_reason', null)
      .gte('end_date', since)
      .or(NOT_UNDATED_EXIT_OR_FILTER)
      .order('end_date', { ascending: false }),
  )

  // A linked movement can be VOIDED after the episode closed (acknowledged →
  // cancelled is a legal transition, and the reopen branch creates a NEW
  // episode without unlinking the old one). Its sub-reason editor is
  // read-only by design, so a "Record →" link would dead-end — demote those
  // rows to the unrecordable bucket instead of handing HR a broken task.
  const linkedIds = [...new Set(episodes.map(e => e.exit_movement_id).filter((v): v is string => v != null))]
  const voidMovements = new Set<string>()
  for (let i = 0; i < linkedIds.length; i += 50) {
    const { data } = await (admin as any)
      .from('guard_movement_reports')
      .select('id, review_status')
      .in('id', linkedIds.slice(i, i + 50))
    for (const m of (data ?? []) as { id: string; review_status: string }[]) {
      if (m.review_status === 'cancelled' || m.review_status === 'withdrawn') voidMovements.add(m.id)
    }
  }
  const liveEpisodes = episodes.map(e =>
    e.exit_movement_id && voidMovements.has(e.exit_movement_id) ? { ...e, exit_movement_id: null } : e,
  )

  const [detRes, guardMeta] = await Promise.all([
    (admin as any).from('detachments').select('id, name'),
    (async () => {
      const meta = new Map<string, { name: string; code: string | null }>()
      const ids = [...new Set(episodes.map(e => e.employee_id))]
      const CHUNK = 40
      const chunks: string[][] = []
      for (let i = 0; i < ids.length; i += CHUNK) chunks.push(ids.slice(i, i + CHUNK))
      const results = await Promise.all(chunks.map(slice =>
        (admin as any).from('employees').select('id, full_name, guard_code').in('id', slice),
      ))
      for (const { data } of results) {
        for (const r of (data ?? []) as { id: string; full_name: string; guard_code: string | null }[]) {
          meta.set(r.id, { name: r.full_name, code: r.guard_code })
        }
      }
      return meta
    })(),
  ])
  const detNames = new Map(((detRes.data ?? []) as { id: string; name: string }[]).map(d => [d.id, d.name]))

  const name = (id: string) => guardMeta.get(id)?.name ?? 'Unknown'
  const code = (id: string) => guardMeta.get(id)?.code ?? null
  const det = (id: string | null) => (id ? detNames.get(id) ?? 'Unknown' : 'Unassigned')

  return { today, ...buildSubReasonWorklist(liveEpisodes, today, name, code, det) }
}
