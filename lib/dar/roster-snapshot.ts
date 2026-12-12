/**
 * Pure roster-snapshot computation. NOT currently wired — the production
 * snapshot is computed inline by the SQL function `compute_dar_roster_snapshot`
 * (see `supabase/migrations/20260520_021300_*.sql`). This helper exists as a
 * placeholder for when P3 adds the regular/reliever distinction to employees
 * (today the schema only has employee_type guard/sa/supervisor — no way to
 * tell which guards are relievers per-detachment). When that lands, switch
 * the cron RPC to use this helper for parity with the test fixtures.
 */
import { equitableN } from './md-bdo';

export type EmployeeForSnapshot = { id: string; employee_type: string };

export function computeRosterSnapshot(employees: EmployeeForSnapshot[]) {
  let regular_count = 0;
  let reliever_count = 0;
  for (const e of employees) {
    if (e.employee_type === 'regular') regular_count++;
    else if (e.employee_type === 'reliever') reliever_count++;
  }
  return {
    regular_count,
    reliever_count,
    equitable_n: equitableN(regular_count, reliever_count),
  };
}
