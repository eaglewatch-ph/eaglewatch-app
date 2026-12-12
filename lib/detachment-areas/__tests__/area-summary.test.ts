import { describe, it, expect } from 'vitest';
import { summariseAreas, type SummaryRow } from '../area-summary';

const rows: SummaryRow[] = [
  // Tower 1 (sort 10): 2 DS, 1 NS, all manned
  { area_id: 'a1', area_name: 'Tower 1', area_sort: 10, area_color: '#2563eb', shift: 'DS', guard_id: 'g1' },
  { area_id: 'a1', area_name: 'Tower 1', area_sort: 10, area_color: '#2563eb', shift: 'DS', guard_id: 'g2' },
  { area_id: 'a1', area_name: 'Tower 1', area_sort: 10, area_color: '#2563eb', shift: 'NS', guard_id: 'g3' },
  // Tower 2 (sort 20): 1 DS manned, 1 NS unmanned
  { area_id: 'a2', area_name: 'Tower 2', area_sort: 20, area_color: '#7c3aed', shift: 'DS', guard_id: 'g4' },
  { area_id: 'a2', area_name: 'Tower 2', area_sort: 20, area_color: '#7c3aed', shift: 'NS', guard_id: null },
  // ungrouped
  { area_id: null, area_name: null, area_sort: null, area_color: null, shift: 'DS', guard_id: 'g5' },
];

describe('summariseAreas', () => {
  it('orders groups by area_sort with ungrouped first', () => {
    const { areas } = summariseAreas(rows);
    expect(areas.map((a) => a.area_name)).toEqual([null, 'Tower 1', 'Tower 2']);
  });

  it('computes per-area DS/NS counts and unmanned', () => {
    const { areas } = summariseAreas(rows);
    const t1 = areas.find((a) => a.area_id === 'a1')!;
    const t2 = areas.find((a) => a.area_id === 'a2')!;
    expect({ ds: t1.ds, ns: t1.ns, unmanned: t1.unmanned }).toEqual({ ds: 2, ns: 1, unmanned: 0 });
    expect({ ds: t2.ds, ns: t2.ns, unmanned: t2.unmanned }).toEqual({ ds: 1, ns: 1, unmanned: 1 });
  });

  it('computes grand totals across all groups', () => {
    const { grand } = summariseAreas(rows);
    expect(grand).toEqual({ ds: 4, ns: 2, unmanned: 1 });
  });

  it('returns a single ungrouped bucket when no areas are defined', () => {
    const flat: SummaryRow[] = [
      { area_id: null, area_name: null, area_sort: null, area_color: null, shift: 'DS', guard_id: 'g1' },
      { area_id: null, area_name: null, area_sort: null, area_color: null, shift: 'NS', guard_id: 'g2' },
    ];
    const { areas, grand } = summariseAreas(flat);
    expect(areas).toHaveLength(1);
    expect(areas[0].area_id).toBeNull();
    expect(grand).toEqual({ ds: 1, ns: 1, unmanned: 0 });
  });
});
