'use client';

import { computeComplianceSummary } from '@/lib/dar/compliance-summary';
import type { DarDashboardRow } from '@/lib/dar/list-dar-rows';

export function DarComplianceBand({ rows }: { rows: DarDashboardRow[] }) {
  const s = computeComplianceSummary(rows);
  if (s.totalEnrolled === 0 && s.notEnrolledCount === 0) return null;

  return (
    <section className="rounded-lg bg-blue-50 border border-blue-200 px-4 py-3 text-sm text-blue-900 flex flex-wrap gap-x-6 gap-y-1">
      {s.totalEnrolled > 0 && (
        <span>
          <strong>{s.submittedCount}</strong> of <strong>{s.totalEnrolled}</strong> enrolled
          detachments submitted today
          {s.submittedPct !== null && <> (<strong>{s.submittedPct}%</strong>)</>}
        </span>
      )}
      {s.notEnrolledCount > 0 && (
        <span className="text-blue-700">
          {s.notEnrolledCount} not enrolled, excluded from stats
        </span>
      )}
      {s.overdueCount > 0 && (
        <span className="text-rose-700 font-medium">
          ⚠ {s.overdueCount} overdue
        </span>
      )}
    </section>
  );
}
