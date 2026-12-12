// lib/dar/schedule-plan.ts
//
// The server-side half of §5.9: gather the windows a row's times would have
// been pre-filled from, so `timesAreFromSchedule` can be evaluated at every
// write path without any of them trusting a client-sent flag.
//
// Kept separate from `schedule-match.ts` so that module stays pure and
// unit-testable with no Supabase import.

import 'server-only'
import { timesAreFromSchedule } from './schedule-match'
import type { DetachmentDutyWindows, PostHoursOverride } from '@/lib/detachment-areas/types'

export type SchedulePlan = {
  detachment: DetachmentDutyWindows
  postWindows: Map<string, PostHoursOverride>
}

const NO_OVERRIDE: PostHoursOverride = {
  ds_start: null, ds_end: null, ns_start: null, ns_end: null,
}

/** The `detachments` columns a plan needs. Add these to any SELECT that is
 *  already fetching the detachment row for a DAR write. */
export const SCHEDULE_DETACHMENT_COLUMNS =
  'duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end'
/** The `detachment_posts` columns a plan needs. */
export const SCHEDULE_POST_COLUMNS = 'id, ds_start, ds_end, ns_start, ns_end'

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Build a plan from rows a caller has already fetched — no extra round trip. */
export function planFromRows(detRow: any, postRows: any[] | null | undefined): SchedulePlan {
  return {
    detachment: {
      duty_ds_start: detRow?.duty_ds_start ?? null,
      duty_ds_end: detRow?.duty_ds_end ?? null,
      duty_ns_start: detRow?.duty_ns_start ?? null,
      duty_ns_end: detRow?.duty_ns_end ?? null,
    },
    postWindows: new Map(
      (postRows ?? []).map((p: any) => [
        p.id as string,
        {
          ds_start: p.ds_start ?? null, ds_end: p.ds_end ?? null,
          ns_start: p.ns_start ?? null, ns_end: p.ns_end ?? null,
        } as PostHoursOverride,
      ]),
    ),
  }
}

/**
 * Fetch a plan for a whole detachment, or for a single post when `postIds` is
 * given. Used by the write paths that were not already reading these rows.
 */
export async function loadSchedulePlan(
  supabase: any,
  detachmentId: string,
  postIds?: string[],
): Promise<SchedulePlan> {
  let postQuery = (supabase as any)
    .from('detachment_posts')
    .select(SCHEDULE_POST_COLUMNS)
    .eq('detachment_id', detachmentId)
  // Always a short list — one post, or one detachment's pool (Inoza 8, Ayala
  // 21, the largest enrolled site 76) — so no chunking is needed here.
  if (postIds && postIds.length > 0) postQuery = postQuery.in('id', postIds)

  const [{ data: detRow }, { data: postRows }] = await Promise.all([
    (supabase as any).from('detachments')
      .select(SCHEDULE_DETACHMENT_COLUMNS).eq('id', detachmentId).maybeSingle(),
    postQuery,
  ])
  return planFromRows(detRow, postRows)
}

/* eslint-enable @typescript-eslint/no-explicit-any */

/** Does this row's time pair equal the schedule it would have pre-filled from? */
export function isFromSchedule(plan: SchedulePlan, args: {
  postId: string
  shift: 'DS' | 'NS'
  timeIn: string | null
  timeOut: string | null
  workDate: string
}): boolean {
  return timesAreFromSchedule({
    timeIn: args.timeIn,
    timeOut: args.timeOut,
    workDate: args.workDate,
    shift: args.shift,
    // A post we could not read has no override, so it inherits the
    // detachment default — the same fallback effectivePostWindows applies.
    post: plan.postWindows.get(args.postId) ?? NO_OVERRIDE,
    detachment: plan.detachment,
  })
}
