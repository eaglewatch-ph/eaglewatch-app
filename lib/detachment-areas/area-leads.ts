// lib/detachment-areas/area-leads.ts
// Pure: derive the per-area, per-shift lead POST from inspection_assignments.
import type { AreaAssignment, AreaLead, AreaLeadMap, AreaShift } from './types';

const SHIFTS: AreaShift[] = ['DS', 'NS'];

function leadFor(areaId: string, shift: AreaShift, assignments: AreaAssignment[]): AreaLead | null {
  const active = assignments.filter((a) => a.is_active && a.shift === shift);

  const dedicated = active
    .filter((a) => !a.covers_all && a.quadrant_ids.includes(areaId))
    .map((a) => a.supervisory_post_id)
    .sort();                                // deterministic tie-break: lowest id
  if (dedicated.length > 0) return { postId: dedicated[0], kind: 'dedicated' };

  const coversAll = active
    .filter((a) => a.covers_all)
    .map((a) => a.supervisory_post_id)
    .sort();
  if (coversAll.length > 0) return { postId: coversAll[0], kind: 'covers_all' };

  return null;
}

export function resolveAreaLeads(areaIds: string[], assignments: AreaAssignment[]): AreaLeadMap {
  const map: AreaLeadMap = new Map();
  for (const areaId of areaIds) {
    const perShift = { DS: null as AreaLead | null, NS: null as AreaLead | null };
    for (const shift of SHIFTS) {
      perShift[shift] = leadFor(areaId, shift, assignments);
    }
    map.set(areaId, perShift);
  }
  return map;
}
