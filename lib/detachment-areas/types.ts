// lib/detachment-areas/types.ts
export type AreaShift = 'DS' | 'NS';

export type DetachmentArea = {
  id: string;
  detachment_id: string;
  name: string;
  sort_order: number;
  color: string | null;
};

/** Minimal inspection-assignment shape needed to derive area leads. */
export type AreaAssignment = {
  supervisory_post_id: string;
  shift: AreaShift;
  covers_all: boolean;
  quadrant_ids: string[];
  is_active: boolean;
};

export type AreaLead = { postId: string; kind: 'dedicated' | 'covers_all' };

/** Per-area, per-shift lead map: areaId -> { DS, NS }. */
export type AreaLeadMap = Map<string, { DS: AreaLead | null; NS: AreaLead | null }>;

/** Detachment default duty windows (raw columns; NULL = unset). */
export type DetachmentDutyWindows = {
  duty_ds_start: string | null;
  duty_ds_end: string | null;
  duty_ns_start: string | null;
  duty_ns_end: string | null;
};

/** Per-post scheduled-hours override columns (NULL = inherit detachment default). */
export type PostHoursOverride = {
  ds_start: string | null;
  ds_end: string | null;
  ns_start: string | null;
  ns_end: string | null;
};

/** Effective window for one shift, after applying override -> detachment default. */
export type ShiftWindow = { start: string; end: string } | null;
export type EffectivePostWindows = { DS: ShiftWindow; NS: ShiftWindow };
