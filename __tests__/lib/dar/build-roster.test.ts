import { describe, it, expect } from 'vitest';
import { buildRoster } from '@/lib/dar/build-roster';

const ALL_DAYS = ['monday','tuesday','wednesday','thursday','friday','saturday','sunday'] as const;

const areaNull = {
  area_id: null, area_name: null, area_sort: null, area_color: null,
  ds_start: null, ds_end: null, ns_start: null, ns_end: null,
};
const noWindows = { duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null };

describe('buildRoster', () => {
  it('emits one row per (post, shift) with shift_filter respected', () => {
    const { rows } = buildRoster({
      posts: [
        { id: 'p1', post_code: 'P1', post_name: 'DC',     shift_filter: 'DS',   command_role: 'dc',  days_active: [...ALL_DAYS], post_type: 'permanent', ...areaNull },
        { id: 'p2', post_code: 'P2', post_name: 'ADC',    shift_filter: 'NS',   command_role: 'adc', days_active: [...ALL_DAYS], post_type: 'permanent', ...areaNull },
        { id: 'p3', post_code: 'P3', post_name: 'Lobby',  shift_filter: 'BOTH', command_role: null,  days_active: [...ALL_DAYS], post_type: 'permanent', ...areaNull },
      ],
      activeMovements: [],
      existingEntries: [],
      todayDow: 'monday',
      idofPermanent: { DS: 99, NS: 99 },
      idofTotal: { DS: 99, NS: 99 },
      detachmentWindows: noWindows,
      assignments: [],
    });
    expect(rows.map(r => `${r.post_code}-${r.shift}`).sort())
      .toEqual(['P1-DS','P2-NS','P3-DS','P3-NS']);
  });

  it('marks status_code from active movement (VL today)', () => {
    const { rows } = buildRoster({
      posts: [{ id:'p1', post_code:'P1', post_name:'DC', shift_filter:'DS', command_role:'dc', days_active:[...ALL_DAYS], post_type:'permanent', ...areaNull }],
      activeMovements: [
        { guard_id: 'g1', movement_type: 'vacation_leave', effective_date: '2026-05-20', expected_return: '2026-05-25', id: 'm1' },
      ],
      existingEntries: [
        { post_id:'p1', shift:'DS', guard_id:'g1', status_code:'present', time_in:null, time_out:null, draft_or_submitted:'draft' },
      ],
      todayDow: 'monday',
      idofPermanent: { DS: 99, NS: 99 },
      idofTotal: { DS: 99, NS: 99 },
      detachmentWindows: noWindows,
      assignments: [],
    });
    expect(rows[0].suggested_status_code).toBe('VL');
    expect(rows[0].suggested_movement_id).toBe('m1');
  });

  it('preserves an already-saved DAR entry over the suggestion', () => {
    const { rows } = buildRoster({
      posts: [{ id:'p1', post_code:'P1', post_name:'DC', shift_filter:'DS', command_role:'dc', days_active:[...ALL_DAYS], post_type:'permanent', ...areaNull }],
      activeMovements: [],
      existingEntries: [
        { post_id:'p1', shift:'DS', guard_id:'g7', status_code:'present',
          time_in:'2026-05-20T07:01:00Z', time_out:'2026-05-20T19:02:00Z', draft_or_submitted:'submitted' },
      ],
      todayDow: 'monday',
      idofPermanent: { DS: 99, NS: 99 },
      idofTotal: { DS: 99, NS: 99 },
      detachmentWindows: noWindows,
      assignments: [],
    });
    expect(rows[0].guard_id).toBe('g7');
    expect(rows[0].status_code).toBe('present');
    expect(rows[0].draft_or_submitted).toBe('submitted');
  });

  it('filters posts by days_active for today', () => {
    const { rows } = buildRoster({
      posts: [
        { id:'p1', post_code:'P1', post_name:'Lobby', shift_filter:'DS', command_role:null,
          days_active:['monday','tuesday','wednesday','thursday','friday'],
          post_type:'permanent', ...areaNull },
        { id:'p2', post_code:'P2', post_name:'Weekend Roving', shift_filter:'DS', command_role:null,
          days_active:['saturday','sunday'],
          post_type:'permanent', ...areaNull },
      ],
      activeMovements: [],
      existingEntries: [],
      todayDow: 'wednesday',
      idofPermanent: { DS: 2, NS: 0 },
      idofTotal: { DS: 2, NS: 0 },
      detachmentWindows: noWindows,
      assignments: [],
    });
    expect(rows.map(r => r.post_code)).toEqual(['P1']);  // P2 filtered out (not active Wed)
  });

  it('post_type propagates from post to row', () => {
    const { rows } = buildRoster({
      posts: [
        { id:'p1', post_code:'P1', post_name:'Lobby', shift_filter:'DS', command_role:null,
          days_active:['monday','tuesday','wednesday','thursday','friday','saturday','sunday'],
          post_type:'temporary', ...areaNull },
      ],
      activeMovements: [],
      existingEntries: [],
      todayDow: 'monday',
      idofPermanent: { DS: 0, NS: 0 },
      idofTotal: { DS: 1, NS: 0 },
      detachmentWindows: noWindows,
      assignments: [],
    });
    expect(rows[0].post_type).toBe('temporary');
  });

  it('marks all rows as overshoot when permanent > idofPermanent', () => {
    const { rows } = buildRoster({
      posts: [
        { id:'p1', post_code:'P1', post_name:'A', shift_filter:'DS', command_role:null,
          days_active:['monday','tuesday','wednesday','thursday','friday','saturday','sunday'], post_type:'permanent', ...areaNull },
        { id:'p2', post_code:'P2', post_name:'B', shift_filter:'DS', command_role:null,
          days_active:['monday','tuesday','wednesday','thursday','friday','saturday','sunday'], post_type:'permanent', ...areaNull },
        { id:'p3', post_code:'P3', post_name:'C', shift_filter:'DS', command_role:null,
          days_active:['monday','tuesday','wednesday','thursday','friday','saturday','sunday'], post_type:'permanent', ...areaNull },
      ],
      activeMovements: [],
      existingEntries: [],
      todayDow: 'monday',
      idofPermanent: { DS: 2, NS: 0 },
      idofTotal: { DS: 2, NS: 0 },
      detachmentWindows: noWindows,
      assignments: [],
    });
    expect(rows.every(r => r.mismatchKind === 'overshoot')).toBe(true);
  });

  it('marks rows as shortfall when rendered < idofTotal', () => {
    const { rows } = buildRoster({
      posts: [
        { id:'p1', post_code:'P1', post_name:'A', shift_filter:'DS', command_role:null,
          days_active:['monday','tuesday','wednesday','thursday','friday','saturday','sunday'], post_type:'permanent', ...areaNull },
      ],
      activeMovements: [],
      existingEntries: [],
      todayDow: 'monday',
      idofPermanent: { DS: 1, NS: 0 },
      idofTotal: { DS: 5, NS: 0 },
      detachmentWindows: noWindows,
      assignments: [],
    });
    expect(rows[0].mismatchKind).toBe('shortfall');
  });

  it('stamps match when permanent equals idofPermanent and totals balance', () => {
    const { rows } = buildRoster({
      posts: [
        { id:'p1', post_code:'P1', post_name:'A', shift_filter:'DS', command_role:null,
          days_active:['monday','tuesday','wednesday','thursday','friday','saturday','sunday'], post_type:'permanent', ...areaNull },
        { id:'p2', post_code:'P2', post_name:'B', shift_filter:'DS', command_role:null,
          days_active:['monday','tuesday','wednesday','thursday','friday','saturday','sunday'], post_type:'permanent', ...areaNull },
      ],
      activeMovements: [],
      existingEntries: [],
      todayDow: 'monday',
      idofPermanent: { DS: 2, NS: 0 },
      idofTotal: { DS: 2, NS: 0 },
      detachmentWindows: noWindows,
      assignments: [],
    });
    expect(rows.every(r => r.mismatchKind === 'match')).toBe(true);
  });

  it('classifies DS and NS independently — overshoot on DS does not leak into NS', () => {
    const { rows } = buildRoster({
      posts: [
        // DS: 3 permanent posts, IDOF says 2 → overshoot
        { id:'d1', post_code:'D1', post_name:'A', shift_filter:'DS', command_role:null,
          days_active:['monday','tuesday','wednesday','thursday','friday','saturday','sunday'], post_type:'permanent', ...areaNull },
        { id:'d2', post_code:'D2', post_name:'B', shift_filter:'DS', command_role:null,
          days_active:['monday','tuesday','wednesday','thursday','friday','saturday','sunday'], post_type:'permanent', ...areaNull },
        { id:'d3', post_code:'D3', post_name:'C', shift_filter:'DS', command_role:null,
          days_active:['monday','tuesday','wednesday','thursday','friday','saturday','sunday'], post_type:'permanent', ...areaNull },
        // NS: 1 permanent post, IDOF says 1 → match
        { id:'n1', post_code:'N1', post_name:'X', shift_filter:'NS', command_role:null,
          days_active:['monday','tuesday','wednesday','thursday','friday','saturday','sunday'], post_type:'permanent', ...areaNull },
      ],
      activeMovements: [],
      existingEntries: [],
      todayDow: 'monday',
      idofPermanent: { DS: 2, NS: 1 },
      idofTotal: { DS: 2, NS: 1 },
      detachmentWindows: noWindows,
      assignments: [],
    });
    const dsRows = rows.filter(r => r.shift === 'DS');
    const nsRows = rows.filter(r => r.shift === 'NS');
    expect(dsRows.every(r => r.mismatchKind === 'overshoot')).toBe(true);
    expect(nsRows.every(r => r.mismatchKind === 'match')).toBe(true);
  });

  it('returns emptyPool=true when posts array is empty', () => {
    const result = buildRoster({
      posts: [],
      activeMovements: [],
      existingEntries: [],
      todayDow: 'monday',
      idofPermanent: { DS: 0, NS: 0 },
      idofTotal: { DS: 0, NS: 0 },
      detachmentWindows: noWindows,
      assignments: [],
    });
    expect(result.rows).toEqual([]);
    expect(result.emptyPool).toBe(true);
  });

  it('returns emptyPool=true when all posts filtered by days_active', () => {
    const result = buildRoster({
      posts: [
        { id:'p1', post_code:'P1', post_name:'Wkdays only', shift_filter:'DS', command_role:null,
          days_active:['monday','tuesday','wednesday','thursday','friday'], post_type:'permanent', ...areaNull },
      ],
      activeMovements: [],
      existingEntries: [],
      todayDow: 'saturday',
      idofPermanent: { DS: 0, NS: 0 },
      idofTotal: { DS: 0, NS: 0 },
      detachmentWindows: noWindows,
      assignments: [],
    });
    expect(result.rows).toEqual([]);
    expect(result.emptyPool).toBe(true);
  });
});
