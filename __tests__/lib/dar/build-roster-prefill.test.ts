import { describe, it, expect } from 'vitest';
import { buildRoster } from '@/lib/dar/build-roster';

// These tests pin the pre-fill activation in build-roster.ts line 119:
//   status_code: existing?.status_code ?? suggested.code ?? 'present'
// They guard against a future refactor silently dropping the
// suggested.code fallback, which would force admins to manually
// re-pick VL / EL / SL etc. for every guard already on a movement.

const ALL_DAYS = ['monday','tuesday','wednesday','thursday','friday','saturday','sunday'] as const;

const areaNull = {
  area_id: null, area_name: null, area_sort: null, area_color: null,
  ds_start: null, ds_end: null, ns_start: null, ns_end: null,
};
const noWindows = { duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null };

describe('buildRoster pre-fill activation', () => {
  it('uses suggested.code from active movement when existing has no status_code', () => {
    // Realistic prod shape: a row exists in dar_entries with the guard
    // assigned but status_code is still null (admin hasn't filled it
    // in yet). The fallback chain should surface VL from the active
    // vacation_leave movement.
    const { rows } = buildRoster({
      posts: [{
        id: 'p1', post_code: 'P1', post_name: 'Gate',
        shift_filter: 'DS', command_role: null,
        days_active: [...ALL_DAYS],
        post_type: 'permanent',
        ...areaNull,
      }],
      existingEntries: [{
        post_id: 'p1', shift: 'DS', guard_id: 'g1',
        // Cast through any because the TS type says string-nullable but
        // the DB column allows NULL — the activation only fires when
        // status_code is falsy at runtime.
        status_code: null as any,
        time_in: null, time_out: null,
        draft_or_submitted: 'draft',
      }],
      activeMovements: [{
        id: 'mv1', guard_id: 'g1', movement_type: 'vacation_leave',
        effective_date: '2026-05-27', expected_return: '2026-05-30',
      }],
      todayDow: 'wednesday',
      idofPermanent: { DS: 1, NS: 0 },
      idofTotal: { DS: 1, NS: 0 },
      detachmentWindows: noWindows,
      assignments: [],
    });
    const row = rows.find(r => r.post_id === 'p1' && r.shift === 'DS');
    expect(row?.status_code).toBe('VL');
    expect(row?.suggested_status_code).toBe('VL');
  });

  it('respects existing status_code over suggested', () => {
    const { rows } = buildRoster({
      posts: [{
        id: 'p1', post_code: 'P1', post_name: 'Gate',
        shift_filter: 'DS', command_role: null,
        days_active: [...ALL_DAYS],
        post_type: 'permanent',
        ...areaNull,
      }],
      existingEntries: [{
        post_id: 'p1', shift: 'DS', guard_id: 'g1',
        status_code: 'present',
        time_in: '06:00', time_out: '18:00',
        draft_or_submitted: 'submitted',
      }],
      activeMovements: [{
        id: 'mv1', guard_id: 'g1', movement_type: 'vacation_leave',
        effective_date: '2026-05-27', expected_return: '2026-05-30',
      }],
      todayDow: 'wednesday',
      idofPermanent: { DS: 1, NS: 0 },
      idofTotal: { DS: 1, NS: 0 },
      detachmentWindows: noWindows,
      assignments: [],
    });
    const row = rows.find(r => r.post_id === 'p1' && r.shift === 'DS');
    expect(row?.status_code).toBe('present');
    // The suggestion is still surfaced separately so the UI can warn
    // about the conflict (admin marked present but guard is on VL).
    expect(row?.suggested_status_code).toBe('VL');
  });

  it('falls back to default present when no existing entry and no movement', () => {
    const { rows } = buildRoster({
      posts: [{
        id: 'p1', post_code: 'P1', post_name: 'Gate',
        shift_filter: 'DS', command_role: null,
        days_active: [...ALL_DAYS],
        post_type: 'permanent',
        ...areaNull,
      }],
      existingEntries: [],
      activeMovements: [],
      todayDow: 'wednesday',
      idofPermanent: { DS: 1, NS: 0 },
      idofTotal: { DS: 1, NS: 0 },
      detachmentWindows: noWindows,
      assignments: [],
    });
    const row = rows.find(r => r.post_id === 'p1' && r.shift === 'DS');
    expect(row?.status_code).toBe('present');
    expect(row?.guard_id).toBeNull();
    expect(row?.suggested_status_code).toBeUndefined();
  });
});
