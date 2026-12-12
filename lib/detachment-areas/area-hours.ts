// lib/detachment-areas/area-hours.ts
// Pure: post override -> detachment default -> null (per shift).
import type { DetachmentDutyWindows, EffectivePostWindows, PostHoursOverride, ShiftWindow } from './types';

function win(start: string | null, end: string | null): ShiftWindow {
  return start && end ? { start, end } : null;
}

export function effectivePostWindows(
  override: PostHoursOverride,
  det: DetachmentDutyWindows,
): EffectivePostWindows {
  return {
    DS: win(override.ds_start, override.ds_end) ?? win(det.duty_ds_start, det.duty_ds_end),
    NS: win(override.ns_start, override.ns_end) ?? win(det.duty_ns_start, det.duty_ns_end),
  };
}
