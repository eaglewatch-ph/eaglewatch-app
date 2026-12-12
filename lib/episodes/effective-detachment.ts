// lib/episodes/effective-detachment.ts
//
// "Last detachment of a terminal employee" — TS twin of THE pinned SQL
// ordering. Keep byte-identical with: 20260610170000 backfill,
// v_employees_with_effective_detachment, get_terminal_employees_by_last_detachment,
// v_dtr_noncompliance_summary, 20260610230000 null-migration assert:
//   WHERE exit_reason IS NOT NULL AND detachment_id IS NOT NULL
//   ORDER BY end_date DESC NULLS LAST, start_date DESC NULLS LAST, created_at DESC
//
// ⚠ HIDDEN DEPENDENCY — `exit_reason IS NOT NULL` is NOT a "this stint ended"
// test. 862 episodes carry `exit_reason = 'unknown_legacy'` and are not stints
// at all: they are prior-guard-code markers (a guard's old code from before the
// episodes system), deliberately holding NULL start_date and NULL end_date. See
// docs/superpowers/specs/2026-07-27-episode-date-integrity-design.md §1.3.
//
// This selector is correct today ONLY because those rows happen to carry a NULL
// `detachment_id`, so the second condition filters them out. Backfilling a
// detachment onto them — or relaxing that condition — would make a guard's
// "last detachment" resolve to a prior-code placeholder, silently and with no
// error. If either ever changes, add `AND source <> 'legacy_array'` here and to
// all five SQL twins listed above.

type ClosedEpisodeKey = {
  end_date: string | null
  start_date: string | null
  created_at: string
  exit_reason: string | null
  detachment_id: string | null
}

function cmpDateDescNullsLast(a: string | null, b: string | null): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  return a < b ? 1 : -1
}

export function compareClosedEpisodesDesc(a: ClosedEpisodeKey, b: ClosedEpisodeKey): number {
  return (
    cmpDateDescNullsLast(a.end_date, b.end_date) ||
    cmpDateDescNullsLast(a.start_date, b.start_date) ||
    cmpDateDescNullsLast(a.created_at, b.created_at)
  )
}

export function pickLastClosedDetachment<T extends ClosedEpisodeKey>(episodes: T[]): T | null {
  // `detachment_id !== null` is doing double duty: it also excludes the 862
  // prior-code markers (exit_reason='unknown_legacy'), which are NOT stints.
  // See the ⚠ note at the top of this file before loosening either condition.
  const closed = episodes.filter((e) => e.exit_reason !== null && e.detachment_id !== null)
  if (closed.length === 0) return null
  return [...closed].sort(compareClosedEpisodesDesc)[0]
}

export type LastClosedDetachment = { detachmentId: string; detachmentName: string | null }

// Batch lookup for surfaces that don't already hold the employee's episodes
// (employee search, getEmployeeById). Chunked .in() — never 100+ UUIDs in one
// PostgREST URL (CLAUDE.md gotcha).
export async function getLastClosedDetachments(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  employeeIds: string[],
): Promise<Map<string, LastClosedDetachment>> {
  const out = new Map<string, LastClosedDetachment>()
  if (employeeIds.length === 0) return out
  const CHUNK = 100
  for (let i = 0; i < employeeIds.length; i += CHUNK) {
    const ids = employeeIds.slice(i, i + CHUNK)
    const { data, error } = await supabase
      .from('employee_employment_episodes')
      .select('employee_id, detachment_id, end_date, start_date, created_at, exit_reason, detachments:detachment_id(name)')
      .in('employee_id', ids)
      // Both filters are required. `detachment_id IS NOT NULL` is what keeps the
      // prior-code markers out — see the ⚠ note at the top of this file.
      .not('exit_reason', 'is', null)
      .not('detachment_id', 'is', null)
    if (error) throw error
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const byEmployee = new Map<string, any[]>()
    for (const row of (data ?? [])) {
      const list = byEmployee.get(row.employee_id) ?? []
      list.push(row)
      byEmployee.set(row.employee_id, list)
    }
    for (const [empId, rows] of byEmployee) {
      const latest = pickLastClosedDetachment(rows)
      if (latest?.detachment_id) {
        out.set(empId, { detachmentId: latest.detachment_id, detachmentName: latest.detachments?.name ?? null })
      }
    }
  }
  return out
}
