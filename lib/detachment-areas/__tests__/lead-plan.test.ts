import { describe, it, expect } from 'vitest';
import { planSetAreaLead } from '../lead-plan';
import type { LeadAssignmentRow } from '../lead-plan';

const AREA_A = 'area-a';
const AREA_B = 'area-b';

const POST_A = 'post-a';
const POST_B = 'post-b';
const POST_C = 'post-c';

function row(overrides: Partial<LeadAssignmentRow>): LeadAssignmentRow {
  return {
    id: 'assign-' + Math.random().toString(36).slice(2),
    supervisory_post_id: POST_A,
    shift: 'DS',
    covers_all: false,
    quadrant_ids: [],
    is_active: true,
    ...overrides,
  };
}

describe('planSetAreaLead', () => {
  it('sets a brand-new lead where the target has no existing assignment', () => {
    const assignments: LeadAssignmentRow[] = [];
    const plan = planSetAreaLead(assignments, AREA_A, 'DS', POST_B);
    expect(plan.error).toBeUndefined();
    expect(plan.updates).toEqual([]);
    expect(plan.deletes).toEqual([]);
    expect(plan.create).toEqual({ supervisory_post_id: POST_B, shift: 'DS', quadrant_ids: [AREA_A] });
  });

  it('sets a lead where the target already has a dedicated assignment (adds areaId to its array)', () => {
    const existing = row({ id: 'a1', supervisory_post_id: POST_B, quadrant_ids: [AREA_B] });
    const plan = planSetAreaLead([existing], AREA_A, 'DS', POST_B);
    expect(plan.error).toBeUndefined();
    expect(plan.create).toBeNull();
    expect(plan.deletes).toEqual([]);
    expect(plan.updates).toEqual([{ id: 'a1', quadrant_ids: [AREA_B, AREA_A] }]);
  });

  it('setting a lead the target already has for the area is a no-op on the target (no duplicate)', () => {
    const existing = row({ id: 'a1', supervisory_post_id: POST_B, quadrant_ids: [AREA_A] });
    const plan = planSetAreaLead([existing], AREA_A, 'DS', POST_B);
    expect(plan.error).toBeUndefined();
    expect(plan.create).toBeNull();
    expect(plan.deletes).toEqual([]);
    expect(plan.updates).toEqual([]);
  });

  it('switching the lead from post A to post B removes areaId from A, deletes A if it only led that area', () => {
    const a = row({ id: 'a1', supervisory_post_id: POST_A, quadrant_ids: [AREA_A] });
    const plan = planSetAreaLead([a], AREA_A, 'DS', POST_B);
    expect(plan.error).toBeUndefined();
    expect(plan.deletes).toEqual(['a1']);
    expect(plan.create).toEqual({ supervisory_post_id: POST_B, shift: 'DS', quadrant_ids: [AREA_A] });
    expect(plan.updates).toEqual([]);
  });

  it('switching the lead from post A to post B: if A also led another area, A goes to updates with the remaining id', () => {
    const a = row({ id: 'a1', supervisory_post_id: POST_A, quadrant_ids: [AREA_A, AREA_B] });
    const plan = planSetAreaLead([a], AREA_A, 'DS', POST_B);
    expect(plan.error).toBeUndefined();
    expect(plan.deletes).toEqual([]);
    expect(plan.updates).toEqual([{ id: 'a1', quadrant_ids: [AREA_B] }]);
    expect(plan.create).toEqual({ supervisory_post_id: POST_B, shift: 'DS', quadrant_ids: [AREA_A] });
  });

  it('clearing (targetPostId null) removes areaId from the current dedicated lead', () => {
    const a = row({ id: 'a1', supervisory_post_id: POST_A, quadrant_ids: [AREA_A, AREA_B] });
    const plan = planSetAreaLead([a], AREA_A, 'DS', null);
    expect(plan.error).toBeUndefined();
    expect(plan.create).toBeNull();
    expect(plan.deletes).toEqual([]);
    expect(plan.updates).toEqual([{ id: 'a1', quadrant_ids: [AREA_B] }]);
  });

  it('clearing deletes the assignment entirely if it only led that one area', () => {
    const a = row({ id: 'a1', supervisory_post_id: POST_A, quadrant_ids: [AREA_A] });
    const plan = planSetAreaLead([a], AREA_A, 'DS', null);
    expect(plan.error).toBeUndefined();
    expect(plan.create).toBeNull();
    expect(plan.deletes).toEqual(['a1']);
    expect(plan.updates).toEqual([]);
  });

  it('targeting a covers_all post returns the error and empty writes', () => {
    const coversAll = row({ id: 'a1', supervisory_post_id: POST_C, covers_all: true, quadrant_ids: [] });
    const plan = planSetAreaLead([coversAll], AREA_A, 'DS', POST_C);
    expect(plan.error).toBeTruthy();
    expect(plan.updates).toEqual([]);
    expect(plan.deletes).toEqual([]);
    expect(plan.create).toBeNull();
  });

  it('ignores inactive assignments when computing removals and when finding the target', () => {
    const inactive = row({ id: 'a1', supervisory_post_id: POST_A, quadrant_ids: [AREA_A], is_active: false });
    const plan = planSetAreaLead([inactive], AREA_A, 'DS', POST_A);
    expect(plan.error).toBeUndefined();
    // POST_A is not found among active rows -> treated as brand-new target
    expect(plan.create).toEqual({ supervisory_post_id: POST_A, shift: 'DS', quadrant_ids: [AREA_A] });
    expect(plan.updates).toEqual([]);
    expect(plan.deletes).toEqual([]);
  });

  it('ignores assignments on the other shift', () => {
    const nsRow = row({ id: 'a1', supervisory_post_id: POST_A, shift: 'NS', quadrant_ids: [AREA_A] });
    const plan = planSetAreaLead([nsRow], AREA_A, 'DS', POST_B);
    expect(plan.error).toBeUndefined();
    // DS has no rows at all -> POST_B is brand-new, and the NS row is untouched
    expect(plan.create).toEqual({ supervisory_post_id: POST_B, shift: 'DS', quadrant_ids: [AREA_A] });
    expect(plan.updates).toEqual([]);
    expect(plan.deletes).toEqual([]);
  });

  it('a covers_all assignment is never included in removals even if somehow it had quadrant_ids', () => {
    // Defensive: covers_all rows should be skipped by the removal loop regardless of quadrant_ids content.
    const coversAll = row({ id: 'a1', supervisory_post_id: POST_C, covers_all: true, quadrant_ids: [AREA_A] });
    const plan = planSetAreaLead([coversAll], AREA_A, 'DS', POST_B);
    expect(plan.error).toBeUndefined();
    expect(plan.updates).toEqual([]);
    expect(plan.deletes).toEqual([]);
    expect(plan.create).toEqual({ supervisory_post_id: POST_B, shift: 'DS', quadrant_ids: [AREA_A] });
  });
});
