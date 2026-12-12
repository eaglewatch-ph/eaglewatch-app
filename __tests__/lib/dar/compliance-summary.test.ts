import { describe, it, expect } from 'vitest';
import { computeComplianceSummary } from '@/lib/dar/compliance-summary';
import type { DarDashboardRow } from '@/lib/dar/list-dar-rows';
import { computeDarReadiness } from '@/lib/dar/readiness';

function row(overrides: Partial<DarDashboardRow>): DarDashboardRow {
  return {
    detachment_id: 'd1', detachment_name: 'X', client_id: null, store_group: null, group_label: null, client_label: null,
    is_dar_enabled: true, dar_owns_hours_from: null, dar_hours_owned_today: false, batch_id: null, batch_number: null,
    payroll_period: null, dmc_deadline_label: '—', dmc_overdue: false,
    payroll_release_label: '—', dar_status: 'not_started',
    submitted_at: null, submitted_by_name: null, mismatch_ds: null, mismatch_ns: null,
    total_active_posts: 0, posts_in_roster: 0, hidden_posts_count: 0,
    supervisors_count: 1, active_coverage_count: 0, supervisor_warning: false,
    can_open_count: 1,
    readiness: computeDarReadiness({
      activePosts: 0,
      supervisors: [{ status: 'on_duty', user_id: 'u1', linked_user_ids: null }],
      coverers: [],
      hasDutyWindows: true,
    }),
    completion_pct: null, completion_mode: null, pool_integrity_days: null, days_without: null, days_without_state: 'not_counted', never_filed: false, parent_detachment_id: null,
    ...overrides,
  };
}

describe('computeComplianceSummary', () => {
  it('returns zeros for empty input', () => {
    const s = computeComplianceSummary([]);
    expect(s.totalEnrolled).toBe(0);
    expect(s.submittedCount).toBe(0);
    expect(s.notEnrolledCount).toBe(0);
    expect(s.overdueCount).toBe(0);
    expect(s.submittedPct).toBe(null);
  });

  it('counts enrolled + submitted + not enrolled + overdue', () => {
    const rows = [
      row({ detachment_id: 'a', is_dar_enabled: true,  dar_status: 'submitted' }),
      row({ detachment_id: 'b', is_dar_enabled: true,  dar_status: 'submitted' }),
      row({ detachment_id: 'c', is_dar_enabled: true,  dar_status: 'draft', dmc_overdue: true }),
      row({ detachment_id: 'd', is_dar_enabled: true,  dar_status: 'not_started' }),
      row({ detachment_id: 'e', is_dar_enabled: false }),
      row({ detachment_id: 'f', is_dar_enabled: false }),
    ];
    const s = computeComplianceSummary(rows);
    expect(s.totalEnrolled).toBe(4);
    expect(s.submittedCount).toBe(2);
    expect(s.notEnrolledCount).toBe(2);
    expect(s.overdueCount).toBe(1);
    expect(s.submittedPct).toBe(50);
  });
});
