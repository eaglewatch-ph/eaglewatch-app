// lib/detachment-areas/area-summary.ts
// Pure: bucket roster rows into ordered area groups + per-area/grand counts.
import type { AreaShift } from './types';

export type SummaryRow = {
  area_id: string | null;
  area_name: string | null;
  area_sort: number | null;
  area_color: string | null;
  shift: AreaShift;
  guard_id: string | null;
};

export type AreaSummary = {
  area_id: string | null;
  area_name: string | null;
  area_sort: number | null;
  area_color: string | null;
  ds: number;
  ns: number;
  unmanned: number;
  postCount: number;   // distinct rows in the group (posts×shifts)
};

export type AreasSummary = {
  areas: AreaSummary[];
  grand: { ds: number; ns: number; unmanned: number };
};

const UNGROUPED_KEY = '__ungrouped__';

export function summariseAreas(rows: SummaryRow[]): AreasSummary {
  const byArea = new Map<string, AreaSummary>();

  for (const r of rows) {
    const key = r.area_id ?? UNGROUPED_KEY;
    let g = byArea.get(key);
    if (!g) {
      g = {
        area_id: r.area_id, area_name: r.area_name, area_sort: r.area_sort, area_color: r.area_color,
        ds: 0, ns: 0, unmanned: 0, postCount: 0,
      };
      byArea.set(key, g);
    }
    if (r.shift === 'DS') g.ds += 1; else g.ns += 1;
    if (!r.guard_id) g.unmanned += 1;
    g.postCount += 1;
  }

  const areas = [...byArea.values()].sort((a, b) => {
    // ungrouped (null sort) first, then by area_sort asc
    if (a.area_sort === null && b.area_sort === null) return 0;
    if (a.area_sort === null) return -1;
    if (b.area_sort === null) return 1;
    return a.area_sort - b.area_sort;
  });

  const grand = areas.reduce(
    (acc, a) => ({ ds: acc.ds + a.ds, ns: acc.ns + a.ns, unmanned: acc.unmanned + a.unmanned }),
    { ds: 0, ns: 0, unmanned: 0 },
  );

  return { areas, grand };
}
