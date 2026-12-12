import { describe, it, expect } from 'vitest';
import { buildRoster, type RosterPost } from '../build-roster';
import type { AreaAssignment } from '@/lib/detachment-areas/types';

const base: Omit<RosterPost, 'id' | 'post_code' | 'post_name' | 'shift_filter' | 'command_role'> = {
  days_active: ['monday','tuesday','wednesday','thursday','friday','saturday','sunday'] as any,
  post_type: 'permanent',
  area_id: null, area_name: null, area_sort: null, area_color: null,
  ds_start: null, ds_end: null, ns_start: null, ns_end: null,
};

describe('buildRoster area + hours', () => {
  const det = { duty_ds_start: '06:00', duty_ds_end: '18:00', duty_ns_start: '18:00', duty_ns_end: '06:00' };
  const assignments: AreaAssignment[] = [
    { supervisory_post_id: 'p-t1s', shift: 'DS', covers_all: false, quadrant_ids: ['a1'], is_active: true },
  ];
  const posts: RosterPost[] = [
    { ...base, id: 'p-t1s', post_code: 'T1S', post_name: 'Tower 1 Supervisor', shift_filter: 'DS', command_role: null,
      area_id: 'a1', area_name: 'Tower 1', area_sort: 10, area_color: '#2563eb' },
    { ...base, id: 'p-p2', post_code: 'P2', post_name: 'Lobby', shift_filter: 'BOTH', command_role: null,
      area_id: 'a1', area_name: 'Tower 1', area_sort: 10, area_color: '#2563eb',
      ds_start: '10:00', ds_end: '22:00' },  // per-post DS override
  ];

  it('stamps area fields onto every row', () => {
    const { rows } = buildRoster({
      posts, activeMovements: [], existingEntries: [], todayDow: 'monday',
      idofPermanent: { DS: 0, NS: 0 }, idofTotal: { DS: 0, NS: 0 },
      detachmentWindows: det, assignments,
    } as any);
    expect(rows.every((r) => r.area_id === 'a1' && r.area_name === 'Tower 1' && r.area_sort === 10)).toBe(true);
  });

  it('marks the area lead row for its shift', () => {
    const { rows } = buildRoster({
      posts, activeMovements: [], existingEntries: [], todayDow: 'monday',
      idofPermanent: { DS: 0, NS: 0 }, idofTotal: { DS: 0, NS: 0 },
      detachmentWindows: det, assignments,
    } as any);
    const t1sDs = rows.find((r) => r.post_id === 'p-t1s' && r.shift === 'DS')!;
    expect(t1sDs.is_area_lead).toBe(true);
    expect(t1sDs.lead_kind).toBe('dedicated');
    const p2Ds = rows.find((r) => r.post_id === 'p-p2' && r.shift === 'DS')!;
    expect(p2Ds.is_area_lead).toBe(false);
    // area_lead_post_id is stamped on EVERY row of the area+shift (so the
    // grouped header can name the lead even when the lead post isn't in this
    // area's own rows) — both the lead row and a non-lead row carry it.
    expect(t1sDs.area_lead_post_id).toBe('p-t1s');
    expect(p2Ds.area_lead_post_id).toBe('p-t1s');
    // a1 has no NS lead (no dedicated NS assignment, no covers_all) -> null.
    const p2Ns = rows.find((r) => r.post_id === 'p-p2' && r.shift === 'NS')!;
    expect(p2Ns.area_lead_post_id).toBeNull();
  });

  it('pre-fills empty draft cells from the effective window (override wins)', () => {
    const { rows } = buildRoster({
      posts, activeMovements: [], existingEntries: [], todayDow: 'monday',
      idofPermanent: { DS: 0, NS: 0 }, idofTotal: { DS: 0, NS: 0 },
      detachmentWindows: det, assignments,
    } as any);
    const p2Ds = rows.find((r) => r.post_id === 'p-p2' && r.shift === 'DS')!;
    expect(p2Ds.sched_time_in).toBe('10:00');   // per-post override
    expect(p2Ds.sched_time_out).toBe('22:00');
    expect(p2Ds.time_in).toBe('10:00');          // pre-filled into the empty draft cell
    expect(p2Ds.time_prefilled).toBe(true);
    const p2Ns = rows.find((r) => r.post_id === 'p-p2' && r.shift === 'NS')!;
    expect(p2Ns.sched_time_in).toBe('18:00');    // inherits detachment NS default
  });

  it('never clobbers a saved/submitted time', () => {
    const { rows } = buildRoster({
      posts, activeMovements: [],
      existingEntries: [{ post_id: 'p-p2', shift: 'DS', guard_id: 'g1', status_code: 'PRESENT',
        time_in: '11:11', time_out: '20:00', draft_or_submitted: 'submitted' }],
      todayDow: 'monday', idofPermanent: { DS: 0, NS: 0 }, idofTotal: { DS: 0, NS: 0 },
      detachmentWindows: det, assignments,
    } as any);
    const p2Ds = rows.find((r) => r.post_id === 'p-p2' && r.shift === 'DS')!;
    expect(p2Ds.time_in).toBe('11:11');           // saved value preserved
    expect(p2Ds.time_prefilled).toBe(false);
  });
});
