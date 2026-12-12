// lib/awol/repeat-awol.ts
// Pure repeat-AWOL derivation (#10). "Real" prior AWOL = a CLOSED case whose
// outcome is returned or permanent. 'cleared' (false positive) and open cases
// do not count. No stored prior_case_count (drift — spec §18).
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'

export type CaseOutcomeRow = { id: string; employee_id?: string; outcome: string | null; closed_at: string | null }

const REAL_OUTCOMES = new Set(['returned', 'permanent'])

/** Number of the guard's prior real AWOL cases. Pass the OTHER cases (exclude
 *  the current one) for an at-confirm count, or all closed cases for history. */
export function countPriorRealAwol(rows: CaseOutcomeRow[]): number {
  return rows.filter(r => r.closed_at != null && r.outcome != null && REAL_OUTCOMES.has(r.outcome)).length
}

const SUFFIX = (n: number): string => {
  const t = n % 100
  if (t >= 11 && t <= 13) return 'th'
  switch (n % 10) { case 1: return 'st'; case 2: return 'nd'; case 3: return 'rd'; default: return 'th' }
}

/** Label for the CURRENT case given the count of prior real cases. */
export function ordinalAwol(priorCount: number): string {
  const n = priorCount + 1
  return `${n}${SUFFIX(n)} AWOL`
}

/** True when this is a repeat offender (>=1 prior real case). */
export function isRepeatOffender(priorCount: number): boolean {
  return priorCount >= 1
}

/** Loads prior-real-AWOL counts for a batch of guards in one shared query
 *  (chunked via `selectInChunksStrict` — never an unchunked `.in()` over 100+ ids).
 *  THROWS when a chunk read fails: an empty map would show a repeat-AWOL guard as a first-timer.
 *  Returns employeeId -> count of prior CLOSED real-outcome cases. Dedupes
 *  the input ids; empty input short-circuits to an empty Map. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadPriorAwolCounts(client: any, employeeIds: string[]): Promise<Map<string, number>> {
  const priorByGuard = new Map<string, number>()
  const ids = Array.from(new Set(employeeIds.filter(Boolean)))
  if (ids.length === 0) return priorByGuard

  const rows = await selectInChunksStrict<CaseOutcomeRow>(
    ids,
    (chunk) => client
      .from('awol_cases')
      .select('id, employee_id, outcome, closed_at')
      .in('employee_id', chunk)
      .not('closed_at', 'is', null),
  )

  const grouped = new Map<string, CaseOutcomeRow[]>()
  for (const r of rows) {
    if (!r.employee_id) continue
    const a = grouped.get(r.employee_id) ?? []
    a.push(r)
    grouped.set(r.employee_id, a)
  }
  for (const [gid, guardRows] of grouped) priorByGuard.set(gid, countPriorRealAwol(guardRows))

  return priorByGuard
}
