// lib/dar/coverage.ts
// Read/write helpers for dar_supervisor_coverage. Pure functions live here;
// DB calls live in server actions (Task 15).

export type CoverageRow = {
  id: string;
  detachment_id: string;
  covering_employee_id: string;
  covering_from: string;     // 'YYYY-MM-DD'
  covering_until: string;
  revoked_at: string | null;
};

/**
 * Returns true iff this coverage row covers the given work date.
 * Range is inclusive at both ends. Revoked rows never cover.
 */
export function isCovering(row: CoverageRow, workDate: string): boolean {
  if (row.revoked_at !== null) return false;
  return workDate >= row.covering_from && workDate <= row.covering_until;
}
