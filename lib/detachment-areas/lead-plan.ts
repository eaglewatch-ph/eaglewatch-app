// lib/detachment-areas/lead-plan.ts
// Pure: compute the writes needed to make a supervisory post the DEDICATED
// lead of an area+shift (or to clear the dedicated lead). No I/O — the
// caller (a server action) executes the plan against inspection_assignments.

export type LeadAssignmentRow = {
  id: string;
  supervisory_post_id: string;
  shift: 'DS' | 'NS';
  covers_all: boolean;
  quadrant_ids: string[];
  is_active: boolean;
};

export type LeadPlan = {
  /** assignments to UPDATE with new quadrant_ids */
  updates: { id: string; quadrant_ids: string[] }[];
  /** assignment ids to DELETE (a dedicated assignment whose quadrant_ids became empty) */
  deletes: string[];
  /** a brand-new dedicated assignment to INSERT (null if none needed) */
  create: { supervisory_post_id: string; shift: 'DS' | 'NS'; quadrant_ids: string[] } | null;
  /** validation error — when set, caller must NOT write anything */
  error?: string;
};

/**
 * Compute the writes to make `targetPostId` the DEDICATED lead of `areaId` on `shift`
 * (or, when targetPostId is null, to CLEAR the dedicated lead for that area+shift).
 * Only ACTIVE assignments on the given `shift` are considered.
 * This never flips an existing covers_all assignment (that would change inspection
 * scope) — if the target already has a covers_all assignment on this shift, it is
 * already the effective lead via fallback, so return an informative error instead.
 */
export function planSetAreaLead(
  assignments: LeadAssignmentRow[],
  areaId: string,
  shift: 'DS' | 'NS',
  targetPostId: string | null,
): LeadPlan {
  const active = assignments.filter((a) => a.is_active && a.shift === shift);

  // Validate target first (before computing removals).
  if (targetPostId) {
    const target = active.find((a) => a.supervisory_post_id === targetPostId);
    if (target && target.covers_all === true) {
      return {
        updates: [],
        deletes: [],
        create: null,
        error:
          'That post already inspects all areas on this shift, so it is already the lead. Remove its “covers all” assignment on the inspection settings page to make it a single-area lead.',
      };
    }
  }

  const updates: { id: string; quadrant_ids: string[] }[] = [];
  const deletes: string[] = [];

  for (const a of active) {
    if (a.covers_all) continue;
    if (!a.quadrant_ids.includes(areaId)) continue;
    if (targetPostId !== null && a.supervisory_post_id === targetPostId) continue;
    const next = a.quadrant_ids.filter((q) => q !== areaId);
    if (next.length === 0) {
      deletes.push(a.id);
    } else {
      updates.push({ id: a.id, quadrant_ids: next });
    }
  }

  if (targetPostId === null) {
    return { updates, deletes, create: null };
  }

  const target = active.find((a) => a.supervisory_post_id === targetPostId);
  let create: LeadPlan['create'] = null;
  if (target) {
    if (!target.quadrant_ids.includes(areaId)) {
      updates.push({ id: target.id, quadrant_ids: [...target.quadrant_ids, areaId] });
    }
  } else {
    create = { supervisory_post_id: targetPostId, shift, quadrant_ids: [areaId] };
  }

  return { updates, deletes, create };
}
