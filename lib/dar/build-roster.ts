import type { DarStatusCode } from './status-codes';
import type { Weekday } from './md-bdo';
import type { MismatchKind } from './pool-mismatch';
import { classifyMismatch } from './pool-mismatch';
import { historicalShiftsForDate } from './effective-posts';
import { resolveAreaLeads } from '@/lib/detachment-areas/area-leads';
import { effectivePostWindows } from '@/lib/detachment-areas/area-hours';
import type { AreaAssignment, DetachmentDutyWindows } from '@/lib/detachment-areas/types';

export type RosterPost = {
  id: string;
  post_code: string;
  post_name: string;
  shift_filter: 'DS' | 'NS' | 'BOTH' | null;
  command_role: 'dc' | 'adc' | null;
  days_active: Weekday[];
  post_type: 'permanent' | 'temporary';
  // Defaults to true when omitted so existing callers that still fetch
  // active-only posts don't have to change their mapping. A caller that
  // wants historical (inactive, but has an entry for the date) rows to show
  // must pass this through from detachment_posts.is_active — see
  // lib/dar/effective-posts.ts.
  is_active?: boolean;
  area_id: string | null;
  area_name: string | null;
  area_sort: number | null;
  area_color: string | null;
  ds_start: string | null;
  ds_end: string | null;
  ns_start: string | null;
  ns_end: string | null;
};

export type ActiveMovement = {
  id: string;
  guard_id: string;
  movement_type: string;
  effective_date: string;
  expected_return: string | null;
};

export type ExistingEntry = {
  post_id: string;
  shift: 'DS' | 'NS';
  guard_id: string | null;
  status_code: DarStatusCode | string;
  time_in: string | null;
  time_out: string | null;
  draft_or_submitted: 'draft' | 'submitted' | 'amended';
  unmanned_reason?: string | null;
  dar_entry_id?: string | null;
  photo_urls?: string[] | null;
};

export type RosterRow = {
  post_id: string;
  post_code: string;
  post_name: string;
  shift: 'DS' | 'NS';
  command_role: 'dc' | 'adc' | null;
  guard_id: string | null;
  status_code: DarStatusCode | string;
  time_in: string | null;
  time_out: string | null;
  draft_or_submitted: 'draft' | 'submitted' | 'amended';
  suggested_status_code?: DarStatusCode;
  suggested_movement_id?: string;
  unmanned_reason?: string | null;
  dar_entry_id?: string | null;
  photo_urls?: string[] | null;
  post_type: 'permanent' | 'temporary';
  // True for a deactivated post kept visible only because it has a
  // dar_entries row on this date (see lib/dar/effective-posts.ts). Display
  // only: excluded from mismatchKind counting and never offered as a
  // fresh-entry target (buildRoster only emits shifts that already have an
  // entry for a historical post).
  is_historical: boolean;
  mismatchKind: MismatchKind | null;
  area_id: string | null;
  area_name: string | null;
  area_sort: number | null;
  area_color: string | null;
  is_area_lead: boolean;
  lead_kind: 'dedicated' | 'covers_all' | null;
  // The resolved lead POST id for this row's area + shift (from inspection
  // assignments). Distinct from is_area_lead: this is stamped on EVERY row of
  // the area so the grouped header can name the lead even when the lead post is
  // itself ungrouped (an ANE supervisor post floats to the top pool) or is a
  // covers_all commander posted in another area. NULL when ungrouped / no lead.
  area_lead_post_id: string | null;
  sched_time_in: string | null;
  sched_time_out: string | null;
  time_prefilled: boolean;
};

const MOVEMENT_TO_DAR: Record<string, DarStatusCode> = {
  vacation_leave:    'VL',
  emergency_leave:   'EL',
  sick_leave:        'SL',
  paternity_leave:   'PL',
  maternity_leave:   'PL',
  mourning_leave:    'ML',
  training:          'TRN',
  educational_leave: 'EDL',
  awol:              'AWOL',
  awol_permanent:    'AWOL',
  suspended:         'SUSP',
  under_investigation: 'UI',
  on_duty_borrowed:  'BORROWED',
};

function shiftsForFilter(f: RosterPost['shift_filter']): Array<'DS'|'NS'> {
  if (f === 'DS') return ['DS'];
  if (f === 'NS') return ['NS'];
  return ['DS','NS'];
}

export type RosterResult = {
  rows: RosterRow[];
  // Render-emptiness: true only when there is LITERALLY NOTHING to show —
  // no active-pool row AND no historical row. Drives "show the encoding
  // form vs. an empty-pool banner". A site whose last qualifying post was
  // deactivated still has past historical rows to render, so this must stay
  // false for it even though the active pool is empty — see
  // `activePoolEmpty` for that operational question.
  emptyPool: boolean;
  // Operational pool-integrity signal: true when posts.length === 0 OR
  // every post was filtered out of the ACTIVE pool by days_active. This is
  // "does this site need its pool built/reconfigured for today", which is
  // unrelated to whether there happen to be historical rows to display —
  // callers that gate a "no posts configured" notification/nudge on the
  // pool being empty must use this, not `emptyPool`.
  activePoolEmpty: boolean;
};

export function buildRoster(input: {
  posts: RosterPost[];
  activeMovements: ActiveMovement[];
  existingEntries: ExistingEntry[];
  todayDow: Weekday;
  // Per-shift authorized headcount from IDOF. Consumed by the per-shift
  // classifyMismatch pass below to stamp mismatchKind on every row.
  idofPermanent: { DS: number; NS: number };
  idofTotal: { DS: number; NS: number };
  detachmentWindows: DetachmentDutyWindows;
  assignments: AreaAssignment[];
}): RosterResult {
  const out: RosterRow[] = [];
  const byPostShift = new Map<string, ExistingEntry>();
  for (const e of input.existingEntries) byPostShift.set(`${e.post_id}-${e.shift}`, e);

  // Active posts follow the pre-existing days_active gate. Historical posts
  // (is_active === false — only present in input.posts at all because a
  // caller already ran them through effectivePostsForDate, i.e. they have an
  // entry on this date) bypass days_active entirely: we are re-displaying
  // what was actually filed, not predicting today's pool.
  const activePosts = input.posts.filter(p => p.is_active !== false && (p.days_active ?? []).includes(input.todayDow));
  const historicalPosts = input.posts.filter(p => p.is_active === false);

  const leadMap = resolveAreaLeads(
    [...new Set(input.posts.map((p) => p.area_id).filter((x): x is string => !!x))],
    input.assignments,
  );

  for (const post of [...activePosts, ...historicalPosts]) {
    const isHistorical = post.is_active === false;
    // A historical post only ever renders the shift(s) it actually has an
    // entry for — never offer a blank cell that would let someone start a
    // fresh entry against a post that no longer exists operationally. The
    // post's CURRENT shift_filter must NOT gate this: a post can be
    // reconfigured (or deactivated) after the shift it actually filed
    // under, so deriving historical shifts by intersecting with
    // shiftsForFilter(post.shift_filter) would silently drop a filed entry
    // whose shift the current shift_filter no longer includes. See
    // lib/dar/effective-posts.ts:historicalShiftsForDate, shared with the
    // two physical-print routes so they can't diverge from this.
    const shifts = isHistorical
      ? historicalShiftsForDate(input.existingEntries, post.id)
      : shiftsForFilter(post.shift_filter);
    for (const shift of shifts) {
      const existing = byPostShift.get(`${post.id}-${shift}`);

      let suggested: { code?: DarStatusCode; movementId?: string } = {};
      if (existing?.guard_id) {
        const mv = input.activeMovements.find(m => m.guard_id === existing.guard_id);
        if (mv && MOVEMENT_TO_DAR[mv.movement_type]) {
          suggested = { code: MOVEMENT_TO_DAR[mv.movement_type], movementId: mv.id };
        }
      }

      const eff = effectivePostWindows(post, input.detachmentWindows);
      const w = eff[shift];
      const sched_time_in = w?.start ?? null;
      const sched_time_out = w?.end ?? null;
      const lead = post.area_id ? (leadMap.get(post.area_id)?.[shift] ?? null) : null;
      const is_area_lead = lead?.postId === post.id;
      const lead_kind = is_area_lead ? lead!.kind : null;
      const isSubmitted = existing?.draft_or_submitted === 'submitted' || existing?.draft_or_submitted === 'amended';
      const savedIn = existing?.time_in ?? null;
      const savedOut = existing?.time_out ?? null;
      const time_in = savedIn ?? (isSubmitted ? null : sched_time_in);
      const time_out = savedOut ?? (isSubmitted ? null : sched_time_out);
      const time_prefilled = !isSubmitted && savedIn == null && sched_time_in != null;

      out.push({
        post_id: post.id,
        post_code: post.post_code,
        post_name: post.post_name,
        shift,
        command_role: post.command_role,
        guard_id: existing?.guard_id ?? null,
        status_code: existing?.status_code ?? suggested.code ?? 'present',
        time_in,
        time_out,
        draft_or_submitted: existing?.draft_or_submitted ?? 'draft',
        ...(suggested.code ? { suggested_status_code: suggested.code } : {}),
        ...(suggested.movementId ? { suggested_movement_id: suggested.movementId } : {}),
        unmanned_reason: existing?.unmanned_reason ?? null,
        dar_entry_id: existing?.dar_entry_id ?? null,
        photo_urls: existing?.photo_urls ?? null,
        post_type: post.post_type,
        is_historical: isHistorical,
        mismatchKind: null,
        area_id: post.area_id,
        area_name: post.area_name,
        area_sort: post.area_sort,
        area_color: post.area_color,
        is_area_lead,
        lead_kind,
        area_lead_post_id: lead?.postId ?? null,
        sched_time_in,
        sched_time_out,
        time_prefilled,
      });
    }
  }

  // Historical rows are display-only — they never had, and must never gain,
  // any bearing on expected/missing counts, so they're excluded from both
  // the classification input and its output (mismatchKind stays null on
  // them, matching the "no fresh entry" rule above).
  for (const shift of ['DS', 'NS'] as const) {
    const shiftRows = out.filter(r => r.shift === shift && !r.is_historical);
    const permanent = shiftRows.filter(r => r.post_type === 'permanent').length;
    const temporary = shiftRows.filter(r => r.post_type === 'temporary').length;
    const kind = classifyMismatch({
      permanent, temporary,
      idofPermanent: input.idofPermanent[shift],
      idofTotal: input.idofTotal[shift],
    });
    for (const r of shiftRows) r.mismatchKind = kind;
  }

  return {
    rows: out,
    emptyPool: out.length === 0,
    activePoolEmpty: input.posts.length === 0 || activePosts.length === 0,
  };
}
