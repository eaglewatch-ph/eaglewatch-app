import { describe, it, expect } from 'vitest';
import { resolveAreaLeads } from '../area-leads';
import type { AreaAssignment } from '../types';

const T1 = 'area-tower-1';
const T2 = 'area-tower-2';
const RET = 'area-retail';
const T1S = 'post-t1s';
const T2S = 'post-t2s';
const RS = 'post-rs';
const DC = 'post-dc';
const ADC = 'post-adc';

describe('resolveAreaLeads', () => {
  const assignments: AreaAssignment[] = [
    { supervisory_post_id: DC,  shift: 'DS', covers_all: true,  quadrant_ids: [],          is_active: true },
    { supervisory_post_id: T1S, shift: 'DS', covers_all: false, quadrant_ids: [T1],        is_active: true },
    { supervisory_post_id: T2S, shift: 'DS', covers_all: false, quadrant_ids: [T2],        is_active: true },
    { supervisory_post_id: RS,  shift: 'DS', covers_all: false, quadrant_ids: [RET],       is_active: true },
    { supervisory_post_id: ADC, shift: 'NS', covers_all: true,  quadrant_ids: [],          is_active: true },
    { supervisory_post_id: T1S, shift: 'NS', covers_all: false, quadrant_ids: [T1],        is_active: true },
    { supervisory_post_id: RS,  shift: 'NS', covers_all: false, quadrant_ids: [RET],       is_active: true },
  ];

  it('picks the dedicated lead per area+shift', () => {
    const m = resolveAreaLeads([T1, T2, RET], assignments);
    expect(m.get(T1)?.DS).toEqual({ postId: T1S, kind: 'dedicated' });
    expect(m.get(RET)?.NS).toEqual({ postId: RS, kind: 'dedicated' });
  });

  it('falls back to the covers_all commander when no dedicated lead on that shift', () => {
    // Tower 2 has a DS lead (T2S) but NO dedicated NS assignment -> NS falls to ADC (covers_all)
    const m = resolveAreaLeads([T1, T2, RET], assignments);
    expect(m.get(T2)?.DS).toEqual({ postId: T2S, kind: 'dedicated' });
    expect(m.get(T2)?.NS).toEqual({ postId: ADC, kind: 'covers_all' });
  });

  it('returns null when neither a dedicated nor a covers_all lead exists', () => {
    const noCommander = assignments.filter((a) => !a.covers_all);
    const m = resolveAreaLeads([T1, T2], noCommander);
    // T2 has no NS dedicated and no covers_all -> null
    expect(m.get(T2)?.NS).toBeNull();
  });

  it('ignores inactive assignments', () => {
    const withInactive: AreaAssignment[] = [
      { supervisory_post_id: T1S, shift: 'DS', covers_all: false, quadrant_ids: [T1], is_active: false },
      { supervisory_post_id: DC,  shift: 'DS', covers_all: true,  quadrant_ids: [],   is_active: true },
    ];
    const m = resolveAreaLeads([T1], withInactive);
    expect(m.get(T1)?.DS).toEqual({ postId: DC, kind: 'covers_all' });
  });

  it('deterministically breaks ties across multiple dedicated matches', () => {
    const shared = 'area-shared';
    const dup: AreaAssignment[] = [
      { supervisory_post_id: 'post-zzz', shift: 'DS', covers_all: false, quadrant_ids: [shared], is_active: true },
      { supervisory_post_id: 'post-aaa', shift: 'DS', covers_all: false, quadrant_ids: [shared], is_active: true },
    ];
    const m = resolveAreaLeads([shared], dup);
    expect(m.get(shared)?.DS).toEqual({ postId: 'post-aaa', kind: 'dedicated' }); // lowest id wins
  });
});
