import { describe, it, expect } from 'vitest';
import { effectivePostWindows } from '../area-hours';
import type { DetachmentDutyWindows, PostHoursOverride } from '../types';

const det: DetachmentDutyWindows = {
  duty_ds_start: '06:00', duty_ds_end: '18:00',
  duty_ns_start: '18:00', duty_ns_end: '06:00',
};
const noOverride: PostHoursOverride = { ds_start: null, ds_end: null, ns_start: null, ns_end: null };

describe('effectivePostWindows', () => {
  it('inherits the detachment default when no override', () => {
    expect(effectivePostWindows(noOverride, det)).toEqual({
      DS: { start: '06:00', end: '18:00' },
      NS: { start: '18:00', end: '06:00' },
    });
  });

  it('applies a per-post override for DS only, inherits NS', () => {
    const o: PostHoursOverride = { ds_start: '10:00', ds_end: '22:00', ns_start: null, ns_end: null };
    expect(effectivePostWindows(o, det)).toEqual({
      DS: { start: '10:00', end: '22:00' },
      NS: { start: '18:00', end: '06:00' },
    });
  });

  it('returns null for a shift with no override and no detachment default', () => {
    const blankDet: DetachmentDutyWindows = { duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null };
    expect(effectivePostWindows(noOverride, blankDet)).toEqual({ DS: null, NS: null });
  });

  it('treats a half-set window (only start) as null', () => {
    const o: PostHoursOverride = { ds_start: '07:00', ds_end: null, ns_start: null, ns_end: null };
    const blankDet: DetachmentDutyWindows = { duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null };
    expect(effectivePostWindows(o, blankDet).DS).toBeNull();
  });
});
