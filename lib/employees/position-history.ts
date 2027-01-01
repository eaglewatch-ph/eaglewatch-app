// Everything the position history of one person shows, for the Supervisors tab and the employee profile. It reads under the
// caller's own session, and the caller gates the view.
import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { selectAllInChunks, selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { profileName } from '@/lib/profiles/profile-names'
import type { PositionHistoryRow } from './supervisor-periods'

export interface PersonHistory {
  periods: PositionHistoryRow[]
  joinedOn: string | null
  supervisorSince: string | null
  /** Names of the logins behind created_by / closed_by. */
  userNames: Record<string, string>
}

/** Every period of one person, on all sites, with the two dates shown beside them. A failed read throws. */
export async function loadPersonHistory(employeeId: string): Promise<PersonHistory> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = (await createClient()) as any
  const [periods, employee, profiles] = await Promise.all([
    selectAllInChunks<PositionHistoryRow>([employeeId], (chunk) =>
      supabase
        .from('supervisor_position_history')
        .select('id, employee_id, detachment_id, detachment_name, position, started_on, ended_on, reason, end_reason, source, '
          + 'merged_away, evidence_order_id, created_at, created_by, closed_by, detachments!detachment_id(name)')
        .in('employee_id', chunk)),
    supabase.from('employees').select('start_date').eq('id', employeeId).maybeSingle(),
    selectInChunksStrict<{ start_date: string | null }>([employeeId], (chunk) =>
      supabase.from('supervisor_profiles').select('employee_id, start_date').in('employee_id', chunk)),
  ])
  if (employee.error) throw new Error('Could not load the employee record.')
  const userIds = [...new Set(periods.flatMap((p) => [p.created_by, p.closed_by]).filter((v): v is string => !!v))]
  const users = await selectInChunksStrict<{ id: string; full_name: string | null; first_name: string | null; last_name: string | null }>(userIds, (chunk) =>
    supabase.from('profiles').select('id, full_name, first_name, last_name').in('id', chunk))
  return {
    periods,
    joinedOn: employee.data?.start_date ?? null,
    supervisorSince: profiles[0]?.start_date ?? null,
    userNames: Object.fromEntries(users.map((u) => [u.id, profileName(u) ?? `(account ${u.id.slice(0, 8)})`])),
  }
}
