// lib/dar/compliance-summary.ts
// Pure aggregation over DarDashboardRow[]. Used by the band above the table.

import type { DarDashboardRow } from '@/lib/dar/list-dar-rows';

export type ComplianceSummary = {
  totalEnrolled: number;
  submittedCount: number;
  notEnrolledCount: number;
  overdueCount: number;
  submittedPct: number | null;
};

export function computeComplianceSummary(rows: DarDashboardRow[]): ComplianceSummary {
  const enrolled = rows.filter(r => r.is_dar_enabled);
  const notEnrolledCount = rows.length - enrolled.length;
  const submittedCount = enrolled.filter(r => r.dar_status === 'submitted').length;
  const overdueCount = enrolled.filter(r => r.dmc_overdue).length;
  const submittedPct = enrolled.length === 0
    ? null
    : Math.round(100 * submittedCount / enrolled.length);
  return {
    totalEnrolled: enrolled.length,
    submittedCount,
    notEnrolledCount,
    overdueCount,
    submittedPct,
  };
}
