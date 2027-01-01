// Server-side loader for the DAR dashboard at /dashboard/admin/manhour/dar.
// Filters come from URL params; this function takes them shaped + returns one
// row per detachment for the current date. Mismatch + post-counts populated
// via per-detachment batched queries (chunkedIn).
//
// Range support is "future PR" — date is single-date only for now.

import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { formatDeadlineCountdown } from '@/lib/payroll/periods';
import { PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses';
import { countActivePool } from './count-active-pool';
import { classifyMismatch } from './pool-mismatch';
import { darAuthorizedForDate } from '@/app/dashboard/admin/master-lists/stores/duty-utils';
import { selectAllInChunks } from '@/lib/supabase/chunked-in';
import type { Weekday } from './md-bdo';
import { computeDarReadiness, type DarReadiness, type ReadinessPerson } from './readiness';
import { formatGroupLabel } from '@/lib/store-groups/label'
import * as Sentry from '@sentry/nextjs'
import type { DaysWithoutState } from './days-without'
import { isServedOn, loadClosedPeriods, servedOrFilter } from '@/lib/detachments/served-on'

export type DarStatus = 'submitted' | 'draft' | 'not_started' | 'overshoot_blocked' | 'past_deadline';
export type MismatchKind = 'match' | 'overshoot' | 'shortfall';

// Projection of dar_entries we care about for status derivation.
export type DarEntryProjection = {
  draft_or_submitted: 'draft' | 'submitted' | 'amended';
  signed_at: string | null;
};

// Status precedence (highest wins):
//   submitted/amended > overshoot_blocked > past_deadline > draft > not_started
export function deriveStatus(
  rows: DarEntryProjection[],
  hasOvershoot: boolean,
  dmcOverdue: boolean,
): DarStatus {
  if (rows.length === 0) return dmcOverdue ? 'past_deadline' : 'not_started';
  const submitted = rows.some(r => r.draft_or_submitted === 'submitted' || r.draft_or_submitted === 'amended');
  if (submitted) return 'submitted';
  if (hasOvershoot) return 'overshoot_blocked';
  if (dmcOverdue) return 'past_deadline';
  return 'draft';
}

// Chunked .in() helper to avoid Vercel URL truncation when ids.length > 50.
// (CLAUDE.md hard rule: do NOT stuff 100+ UUIDs into .in() / .or() filters.)
export async function chunkedIn<T>(
  ids: string[],
  fetcher: (chunk: string[]) => Promise<T[]>,
  chunkSize = 50,
): Promise<T[]> {
  if (ids.length === 0) return [];
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += chunkSize) chunks.push(ids.slice(i, i + chunkSize));
  // Chunks run in parallel; Promise.all keeps chunk order, so the concatenation equals the old serial result.
  const batches = await Promise.all(chunks.map((chunk) => fetcher(chunk)));
  return batches.flat();
}

// Columns darAuthorizedForDate reads from a permanent row (plus the id used to dedupe against the date-filtered read).
const PERMANENT_IDOF_COLUMNS = ['id', 'detachment_id', 'post_type', 'request_type', 'start_date', 'end_date',
  ...['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].flatMap((d) => [`${d}_ds_count`, `${d}_ns_count`])].join(', ');

// === Loader ===

/** Group chip text for a DAR row (extra E2). Only gapless clients carry meaningful group
 *  numbers, so every other client (and every ungrouped branch) gets no chip. */
export function darGroupLabel(
  row: { client_gapless: boolean; store_group: number | null; client_id: string | null },
  nameByClientGroup: ReadonlyMap<string, string>,
): string | null {
  if (!row.client_gapless || row.store_group == null || !row.client_id) return null
  return formatGroupLabel(row.store_group, nameByClientGroup.get(`${row.client_id}:${row.store_group}`))
}

export type DarDashboardRow = {
  detachment_id: string;
  detachment_name: string;
  client_id: string | null;
  /** Raw detachments.store_group; only meaningful where group_label is set. */
  store_group: number | null;
  /** "Group 22 · Iloilo" for a gapless client's grouped branch, else null (extra E2). */
  group_label: string | null;
  client_label: string | null;
  is_dar_enabled: boolean;
  /** detachments.dar_owns_hours_from — start of the current (or next) DAR-owned-hours period. */
  dar_owns_hours_from: string | null;
  /** Is TODAY DAR-owned? From SQL (dar_owned_dates), never the column: right after Stop the
   *  column is NULL but today is still owned through a history row. */
  dar_hours_owned_today: boolean;
  batch_id: string | null;
  batch_number: number | null;
  payroll_period: {
    start_date: string;
    end_date: string;
    dmc_submission_date: string;
    payroll_release_date: string;
  } | null;
  dmc_deadline_label: string;
  dmc_overdue: boolean;
  payroll_release_label: string;
  dar_status: DarStatus;
  submitted_at: string | null;
  submitted_by_name: string | null;
  mismatch_ds: MismatchKind | null;
  mismatch_ns: MismatchKind | null;
  total_active_posts: number;
  posts_in_roster: number;
  hidden_posts_count: number;
  supervisors_count: number;
  active_coverage_count: number;
  supervisor_warning: boolean;
  /** Assigned supervisors who can actually sign in (excludes permanent-out and
   *  people with no user_id / linked_user_ids). */
  can_open_count: number;
  readiness: DarReadiness;
  // PR 3 Task 20: completion % + pool integrity. Both come from the same
  // dar_dashboard_metrics RPC (single-date call uses from=to=today).
  completion_pct: number | null;
  completion_mode: 'submitted' | 'draft' | 'mixed' | null;
  pool_integrity_days: number | null;
  /** Days without a DAR (SQL dar_days_without). Null unless days_without_state is 'counted' (or a legacy never-filed site). */
  days_without: number | null;
  /** 'not_counted' / 'cannot_file' / 'counted' / 'unavailable' (the RPC failed). Always 'not_counted' when the caller did not opt in via withDaysWithout. */
  days_without_state: DaysWithoutState;
  /** The site has never filed a DAR since it was enrolled. */
  never_filed: boolean;
  /** Non-null for a sub-detachment: it gets no days-without verdict (hard rule h16). */
  parent_detachment_id: string | null;
};

export type ListDarRowsFilters = {
  date: string;
  /** The PHT business day of the request (getRequestTodayPHT(), passed by the caller, invariant #5). A date before it is a
   *  historical view: stores that were served on that date but are closed now are listed too. Today and later: active stores only. */
  today: string;
  batchNumbers?: number[];
  detachmentIds?: string[];
  statuses?: DarStatus[];
  clientLabels?: ('mcdonalds' | 'planet-sports' | 'generic')[];
  enrollmentFilter?: 'enrolled-only' | 'not-enrolled-only' | 'all';
  /** Look up whether TODAY is DAR-owned per site (one admin-client RPC) for the hours tag.
   *  Opt-in: only the admin DAR dashboard shows the tag; every other caller skips the call. */
  includeOwnership?: boolean;
  /** Fill days_without* from the dar_days_without RPC (session client; admin-tier only). Opt-in: only the
   *  admin DAR dashboard sets it — supervisors would be refused by the RPC's gate. */
  withDaysWithout?: boolean;
  /** Throw when the store list or the day's DAR entries cannot be read, instead of carrying on with none. Opt-in: the
   *  supervisors' to-do list sets it so a failed read never reads as "no DAR to file". */
  throwOnReadError?: boolean;
};

const MONTH_ABBREV = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

function formatReleaseLabel(dateStr: string): string {
  const d = new Date(dateStr + 'T12:00:00Z');
  const dow = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][d.getUTCDay()];
  return `${MONTH_ABBREV[d.getUTCMonth()]} ${d.getUTCDate()} · ${dow}`;
}

function deriveClientLabel(name: string | null): 'mcdonalds' | 'planet-sports' | 'generic' {
  if (!name) return 'generic';
  const lower = name.toLowerCase();
  if (lower.includes('mcdonald')) return 'mcdonalds';
  if (lower.includes('planet sports')) return 'planet-sports';
  return 'generic';
}

function deriveClientLabelDisplay(name: string | null): string | null {
  const label = deriveClientLabel(name);
  if (label === 'mcdonalds') return 'McDo';
  if (label === 'planet-sports') return 'Planet Sports';
  return null;
}

/**
 * Which of `ids` have TODAY owned by the DAR? One `dar_owned_dates` call for every listed id,
 * as a POST body (the list can hold every McDonald's site — no 100+ ids in a URL). Service role:
 * the function is service_role-only, and this loader only ever runs server-side. A failed read
 * logs and answers "none owned": a start date on or before today still reads as in effect
 * (classifyHoursOwnership trusts the column for that), but a just-stopped or restart state
 * degrades to its plain reading. It never blocks the list.
 */
export async function loadDarOwnedTodayIds(ids: string[], today: string): Promise<Set<string>> {
  const out = new Set<string>();
  if (ids.length === 0) return out;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (createAdminClient() as any)
      .rpc('dar_owned_dates', { p_detachment_ids: ids, p_from: today, p_to: today });
    if (error) throw error;
    for (const r of (data ?? []) as Array<{ detachment_id: string }>) out.add(r.detachment_id);
  } catch (e) {
    console.error('listDarRows: dar_owned_dates failed — defaulting dar_hours_owned_today to false', e);
  }
  return out;
}

type DaysWithoutRpcRow = {
  detachment_id: string;
  day_state: 'not_counted' | 'filed' | 'cannot_file' | 'not_yet_due' | 'missed';
  days_without: number | null;
  never_filed: boolean;
};

/**
 * dar_days_without for every listed id, through the SESSION client (the RPC gates on auth.uid()),
 * 50 ids per call. Returns null when the read fails: the caller shows '?' on every row, because a
 * silent fallback here would hide the very sites this column exists to expose.
 */
async function loadDaysWithout(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  date: string,
  ids: string[],
): Promise<Map<string, DaysWithoutRpcRow> | null> {
  try {
    const rows = await chunkedIn(ids, async (chunk) => {
      const { data, error } = await supabase.rpc('dar_days_without', { p_date: date, p_detachment_ids: chunk });
      if (error) throw error;
      return (data ?? []) as DaysWithoutRpcRow[];
    });
    return new Map(rows.map((r) => [r.detachment_id, r]));
  } catch (e) {
    console.error('dar.days_without.load_failed', e instanceof Error ? { error: e } : { code: (e as { code?: unknown } | null)?.code });
    try { Sentry.addBreadcrumb({ category: 'dar.days_without', message: 'load_failed', level: 'warning' }); } catch { /* best effort */ }
    return null;
  }
}

const COUNTED_DAY_STATES: ReadonlySet<string> = new Set(['filed', 'not_yet_due', 'missed']);

function daysWithoutFields(
  parentId: string | null,
  byDet: Map<string, DaysWithoutRpcRow> | null | undefined,
  id: string,
): { days_without: number | null; days_without_state: DaysWithoutState; never_filed: boolean } {
  const none = { days_without: null, days_without_state: 'not_counted' as const, never_filed: false };
  // Sub-detachments get no verdict (h16); no flag = the RPC was never asked.
  if (parentId !== null || byDet === undefined) return none;
  if (byDet === null) return { ...none, days_without_state: 'unavailable' };
  const r = byDet.get(id);
  // The RPC answers every id it is given; a missing one is a failure, never a quiet 0.
  if (!r) return { ...none, days_without_state: 'unavailable' };
  if (r.day_state === 'not_counted') return none;
  if (r.day_state === 'cannot_file') return { ...none, days_without_state: 'cannot_file' };
  // The state is cast from the wire, not validated by the type system: anything unknown is a failure, never a count.
  if (!COUNTED_DAY_STATES.has(r.day_state)) return { ...none, days_without_state: 'unavailable' };
  return { days_without: r.days_without ?? null, days_without_state: 'counted', never_filed: !!r.never_filed };
}

export async function listDarRows(filters: ListDarRowsFilters): Promise<DarDashboardRow[]> {
  const supabase = await createClient();
  const enrollment = filters.enrollmentFilter ?? 'enrolled-only';

  // 1. Detachments — filter by enrollment + optional client + optional ids
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let detsQuery = (supabase as any)
    // pii-read: open-columns — the filter is built from status, end date and other open columns
    .from('detachments')
    .select('id, status, end_date, name, batch_id, is_dar_enabled, dar_owns_hours_from, client_id, ds_count, ns_count, duty_ds_start, duty_ns_start, store_group, parent_detachment_id, clients!client_id(name, gapless_store_groups)');
  // A past date also lists the stores that were served on it and are closed now (coarse DB filter, made exact below); today and
  // later keep the active filter, so a store closed today leaves the live view at once.
  const historical = filters.date < filters.today;
  detsQuery = historical ? detsQuery.or(servedOrFilter(filters.date)) : detsQuery.in('status', ['operational', 'single_post']);
  if (enrollment === 'enrolled-only') detsQuery = detsQuery.eq('is_dar_enabled', true);
  if (enrollment === 'not-enrolled-only') detsQuery = detsQuery.eq('is_dar_enabled', false);
  if (filters.detachmentIds && filters.detachmentIds.length > 0) {
    // We don't expect > 50 here so plain .in() is fine; but use chunkedIn to be safe.
    detsQuery = detsQuery.in('id', filters.detachmentIds.slice(0, 200));
  }

  const { data: detachments, error: detachmentsError } = await detsQuery.limit(2000);
  if (detachmentsError && filters.throwOnReadError) throw new Error(`listDarRows: detachments read failed: ${detachmentsError.message}`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let detList = (detachments ?? []) as Array<any>;
  if (historical) {
    // Exact per-day verdict for the terminated candidates only (closures of a reopened store); active stores are served on every date.
    const terminatedIds = detList.filter(d => d.status === 'terminated').map(d => d.id as string);
    const closures = await loadClosedPeriods(supabase, terminatedIds);
    detList = detList.filter(d => d.status !== 'terminated' || isServedOn(d, filters.date, closures));
  }
  if (detList.length === 0) return [];

  const detIds = detList.map(d => d.id);

  // Group names of the gapless clients among the listed rows (extra E2). A failed read only
  // costs the names: the chip falls back to "Group N", the page never throws.
  const gaplessClientIds = [...new Set(detList.filter((d) => d.clients?.gapless_store_groups && d.client_id).map((d) => d.client_id as string))];
  const nameByClientGroup = new Map<string, string>();
  if (gaplessClientIds.length) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: nm, error: nmErr } = await (supabase as any)
      .from('store_group_names')
      .select('client_id, store_group, name')
      .in('client_id', gaplessClientIds); // wide-scope-ok: the distinct gapless clients of the listed rows (≤ 2)
    if (nmErr) console.error('[dar] store_group_names read failed; labelling groups by number only', { error: nmErr });
    for (const n of (nm ?? []) as { client_id: string; store_group: number; name: string }[]) nameByClientGroup.set(`${n.client_id}:${n.store_group}`, n.name);
  }

  // 2. Payroll periods covering filters.date — one per batch_id
  const batchIds = Array.from(new Set(detList.map(d => d.batch_id).filter(Boolean) as string[]));
  // Steps 2-7d are independent of each other (they only need detList/detIds/batchIds): each read is started
  // here as a promise, all are awaited together below, and each keeps its own error handling as before.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const periodsP: PromiseLike<{ data: any }> = batchIds.length > 0
    ? (supabase as any)
        .from('payroll_periods')
        .select('id, batch_id, start_date, end_date, dmc_submission_date, payroll_release_date')
        .in('batch_id', batchIds)
        .lte('start_date', filters.date)
        .gte('end_date', filters.date)
    : Promise.resolve({ data: [] });

  // 3. DAR entries for the date — chunked .in() per CLAUDE.md hard rule
  const darEntriesP = chunkedIn(detIds, async (chunk) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any)
      .from('dar_entries')
      .select('detachment_id, draft_or_submitted, signed_at, signed_by_supervisor_id, employees!signed_by_supervisor_id(full_name)')
      .in('detachment_id', chunk)
      .eq('work_date', filters.date)
      .limit(20000);
    if (error && filters.throwOnReadError) throw new Error(`listDarRows: dar_entries read failed: ${error.message}`);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (data ?? []) as any[];
  });

  // 4. Supervisors per detachment — chunked. Permanent-out supervisors are
  // excluded: the count feeds the "no active supervisor" warning, i.e.
  // "nobody can sign this DAR", and a permanent-out supervisor can't sign.
  const supRowsP = chunkedIn(detIds, async (chunk) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabase as any)
      .from('detachment_supervisors')
      .select('detachment_id, employee_id, employees!employee_id!inner(status, user_id, linked_user_ids)')
      .in('detachment_id', chunk)
      .not('employees.status', 'in', PERMANENT_OUT_STATUS_IN_LIST);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (data ?? []) as any[];
  });
  // 5. Active coverage per detachment — chunked. Permanent-out coverers are
  // excluded for the same reason as the supervisor count above: an unrevoked
  // coverage window left by a dismissed supervisor must not suppress the
  // "no active supervisor" warning (they can't sign either).
  const covRowsP = chunkedIn(detIds, async (chunk) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabase as any)
      .from('dar_supervisor_coverage')
      .select('detachment_id, employees!covering_employee_id!inner(status, user_id, linked_user_ids)')
      .in('detachment_id', chunk)
      .is('revoked_at', null)
      .lte('covering_from', filters.date)
      .gte('covering_until', filters.date)
      .not('employees.status', 'in', PERMANENT_OUT_STATUS_IN_LIST);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (data ?? []) as any[];
  });
  // 5b. Open post proposals per detachment — chunked. "Open" = submitted AND
  // not a reusable template (template_name IS NULL); a draft does not count.
  // Degrade to "no submitted proposals" on any read failure rather than
  // taking the whole dashboard down — a readiness column must never 500 the
  // page, and a stale/empty set here only understates readiness (falls back
  // to the pre-existing no_posts/no_access verdict), never overstates it.
  const proposalDetIdsP: Promise<Set<string>> = chunkedIn(detIds, async (chunk) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any)
      .from('detachment_post_proposals')
      .select('detachment_id')
      .in('detachment_id', chunk)
      .eq('status', 'submitted')
      .is('template_name', null);
    if (error) return [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (data ?? []) as any[];
  }).then(
    (rows) => new Set<string>(rows.map((r) => r.detachment_id as string)),
    () => new Set<string>(),
  );

  // 6. Payroll batches lookup (batch_number)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const batchRowsP: PromiseLike<{ data: any }> = batchIds.length > 0
    ? (supabase as any).from('payroll_batches').select('id, batch_number').in('id', batchIds)
    : Promise.resolve({ data: [] });

  // 7. Active posts per detachment — chunked
  const postRowsP = chunkedIn(detIds, async (chunk) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabase as any)
      .from('detachment_posts')
      .select('id, detachment_id, post_code, post_name, command_role, days_active, shift_filter, post_type')
      .in('detachment_id', chunk)
      .eq('is_active', true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (data ?? []) as any[];
  });
  // 7b. IDOFs covering this date — chunked + filter by validity range (end_date NULL = open-ended).
  const idofRowsP = chunkedIn(detIds, async (chunk) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabase as any)
      .from('idof_entries')
      .select('*')
      .in('detachment_id', chunk)
      .lte('start_date', filters.date)
      .or(`end_date.is.null,end_date.gte.${filters.date}`);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (data ?? []) as any[];
  });
  // 7c. EVERY permanent IDOF row of the listed stores, any dates (paged, throws on .error). The read above keeps only rows
  // live on filters.date, but DAR's per-date source rule (darAuthorizedForDate / idofSourceForDate) also needs the permanent
  // rows that ended or start later, exactly as the DAR page reads them. Without them a store whose only permanent IDOF ended
  // would fall back to its saved count here and read 0 on the DAR page.
  const permanentIdofRowsP = selectAllInChunks<{ id: string; detachment_id: string }>(detIds, (chunk) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('idof_entries')
      .select(PERMANENT_IDOF_COLUMNS)
      .in('detachment_id', chunk)
      .eq('post_type', 'permanent'));
  // 7d. Dashboard metrics RPC (single-date case uses from=to=date). Returns
  // completion_pct + days_with_mismatch per (enrolled, operational) detachment.
  // Filters silently exclude not-enrolled/non-operational dets; .get() returns
  // undefined for those and the column renders "—".
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const metricsP: PromiseLike<{ data: any }> = (supabase as any).rpc('dar_dashboard_metrics', {
    p_date_from: filters.date,
    p_date_to: filters.date,
    p_det_ids: detIds,
  });

  // Which listed sites have TODAY owned by the DAR (the tag follows effective ownership)?
  // Opt-in (admin dashboard only). The tag reflects request-today even when filters.date is
  // another day — it describes who fills hours now, not on the viewed date.
  const ownedTodayIdsP: Promise<Set<string>> = filters.includeOwnership
    ? loadDarOwnedTodayIds(detIds, filters.today)
    : Promise.resolve(new Set<string>());

  const [
    { data: periods }, darEntries, supRows, covRows, proposalDetIds,
    { data: batchRows }, postRows, idofRows, { data: metrics }, ownedTodayIds, permanentIdofRows,
  ] = await Promise.all([
    periodsP, darEntriesP, supRowsP, covRowsP, proposalDetIdsP,
    batchRowsP, postRowsP, idofRowsP, metricsP, ownedTodayIdsP, permanentIdofRowsP,
  ]);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const periodByBatchId = new Map<string, any>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const p of ((periods ?? []) as any[])) periodByBatchId.set(p.batch_id, p);
  const batchNumberById = new Map<string, number>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const b of ((batchRows ?? []) as any[])) batchNumberById.set(b.id, b.batch_number);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const metricsByDet = new Map<string, any>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const m of ((metrics ?? []) as any[])) metricsByDet.set(m.detachment_id, m);

  const supByDet = new Map<string, number>();
  const supPeopleByDet = new Map<string, ReadinessPerson[]>();
  for (const r of supRows) {
    supByDet.set(r.detachment_id, (supByDet.get(r.detachment_id) ?? 0) + 1);
    const list = supPeopleByDet.get(r.detachment_id) ?? [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const e = (r as any).employees;
    list.push({ status: e?.status ?? null, user_id: e?.user_id ?? null, linked_user_ids: e?.linked_user_ids ?? null });
    supPeopleByDet.set(r.detachment_id, list);
  }

  const covByDet = new Map<string, number>();
  const covPeopleByDet = new Map<string, ReadinessPerson[]>();
  for (const r of covRows) {
    covByDet.set(r.detachment_id, (covByDet.get(r.detachment_id) ?? 0) + 1);
    const list = covPeopleByDet.get(r.detachment_id) ?? [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const e = (r as any).employees;
    list.push({ status: e?.status ?? null, user_id: e?.user_id ?? null, linked_user_ids: e?.linked_user_ids ?? null });
    covPeopleByDet.set(r.detachment_id, list);
  }

  const DOW_LONG: Weekday[] = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
  const dowIdx = new Date(filters.date + 'T12:00:00Z').getUTCDay();
  const todayDow: Weekday = DOW_LONG[dowIdx];
  const postsByDet = new Map<string, { total: number; in_roster: number }>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const postsForRosterByDet = new Map<string, any[]>();
  for (const p of postRows) {
    const cur = postsByDet.get(p.detachment_id) ?? { total: 0, in_roster: 0 };
    cur.total += 1;
    const days: string[] = p.days_active ?? [];
    if (days.includes(todayDow)) cur.in_roster += 1;
    postsByDet.set(p.detachment_id, cur);
    const arr = postsForRosterByDet.get(p.detachment_id) ?? [];
    arr.push(p);
    postsForRosterByDet.set(p.detachment_id, arr);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const idofsByDet = new Map<string, any[]>();
  // Rows live on the date ∪ every permanent row, deduped by id: rows outside the date add 0 to that day's counts, and the
  // permanent set is complete for the source decision, so this equals what the DAR page sees.
  const seenIdofIds = new Set<string>();
  for (const i of [...idofRows, ...permanentIdofRows]) {
    if (i.id != null) {
      if (seenIdofIds.has(i.id)) continue;
      seenIdofIds.add(i.id);
    }
    const arr = idofsByDet.get(i.detachment_id) ?? [];
    arr.push(i);
    idofsByDet.set(i.detachment_id, arr);
  }


  // 8. Group DAR entries + extract latest submitted_at
  const entriesByDet = new Map<string, DarEntryProjection[]>();
  const submittedByDet = new Map<string, { at: string; by: string | null }>();
  for (const e of darEntries) {
    const list = entriesByDet.get(e.detachment_id) ?? [];
    list.push({ draft_or_submitted: e.draft_or_submitted, signed_at: e.signed_at });
    entriesByDet.set(e.detachment_id, list);
    if (
      (e.draft_or_submitted === 'submitted' || e.draft_or_submitted === 'amended')
      && e.signed_at
    ) {
      const prev = submittedByDet.get(e.detachment_id);
      if (!prev || e.signed_at > prev.at) {
        submittedByDet.set(e.detachment_id, { at: e.signed_at, by: e.employees?.full_name ?? null });
      }
    }
  }

  // 9. Build rows
  const today = filters.today;

  // The rows that will be shown (batch / client filters applied).
  const shownDets = detList
    .filter(d => filters.batchNumbers === undefined || filters.batchNumbers.length === 0
      || (d.batch_id && filters.batchNumbers.includes(batchNumberById.get(d.batch_id) ?? -1)))
    .filter(d => filters.clientLabels === undefined || filters.clientLabels.length === 0
      || filters.clientLabels.includes(deriveClientLabel(d.clients?.name ?? null)));

  // Days without a DAR (opt-in, admin dashboard only). Only the shown top-level sites get a verdict
  // (sub-detachments never do, h16), so only those ids go to the RPC; none = no call at all.
  // null = the read failed -> every row 'unavailable'.
  const verdictIds = shownDets.filter(d => (d.parent_detachment_id ?? null) === null).map(d => d.id as string);
  const daysWithoutByDet = filters.withDaysWithout
    ? (verdictIds.length > 0 ? await loadDaysWithout(supabase, filters.date, verdictIds) : new Map<string, DaysWithoutRpcRow>())
    : undefined;

  const out: DarDashboardRow[] = shownDets
    .map(d => {
      const period = d.batch_id ? periodByBatchId.get(d.batch_id) : null;
      const sup = supByDet.get(d.id) ?? 0;
      const cov = covByDet.get(d.id) ?? 0;
      const entries = entriesByDet.get(d.id) ?? [];
      const dmc = period?.dmc_submission_date ?? '';
      const dmcOverdue = !!dmc && dmc < today;
      const posts = postsByDet.get(d.id) ?? { total: 0, in_roster: 0 };
      const readiness = computeDarReadiness({
        activePosts: posts.total,
        supervisors: supPeopleByDet.get(d.id) ?? [],
        coverers: covPeopleByDet.get(d.id) ?? [],
        hasDutyWindows: d.duty_ds_start != null && d.duty_ns_start != null,
        hasSubmittedProposal: proposalDetIds.has(d.id),
      });

      // Compute structural Mismatch per shift from posts × IDOF.
      // (Mismatch is structural — same answer whether DAR is empty, draft, or submitted.)
      const detPosts = postsForRosterByDet.get(d.id) ?? [];
      const detIdofs = idofsByDet.get(d.id) ?? [];
      const dsCounts = countActivePool(detPosts, todayDow, 'DS');
      const nsCounts = countActivePool(detPosts, todayDow, 'NS');
      // Same per-shift figures as the DAR page (darAuthorizedForDate): saved counts before the first permanent IDOF / with none.
      const auth = darAuthorizedForDate(detIdofs, filters.date, d);
      const mismatch_ds: MismatchKind = classifyMismatch({
        permanent: dsCounts.permanent,
        temporary: dsCounts.temporary,
        idofPermanent: auth.dsPerm,
        idofTotal: auth.dsTotal,
      });
      const mismatch_ns: MismatchKind = classifyMismatch({
        permanent: nsCounts.permanent,
        temporary: nsCounts.temporary,
        idofPermanent: auth.nsPerm,
        idofTotal: auth.nsTotal,
      });
      const hasOvershoot = mismatch_ds === 'overshoot' || mismatch_ns === 'overshoot';
      const status = deriveStatus(entries, hasOvershoot, dmcOverdue);
      const submitted = submittedByDet.get(d.id);

      // Completion % + pool integrity from the metrics RPC.
      const m = metricsByDet.get(d.id);
      const completion_pct: number | null = m ? Number(m.completion_pct) : null;
      const pool_integrity_days: number | null = m ? Number(m.days_with_mismatch) : null;
      // Distinguish 100%-submitted from 100%-drafted via local entries.
      let completion_mode: 'submitted' | 'draft' | 'mixed' | null = null;
      if (completion_pct !== null && entries.length > 0) {
        const allSubmitted = entries.every((e) => e.draft_or_submitted === 'submitted' || e.draft_or_submitted === 'amended');
        const anySubmitted = entries.some((e) => e.draft_or_submitted === 'submitted' || e.draft_or_submitted === 'amended');
        completion_mode = allSubmitted ? 'submitted' : (anySubmitted ? 'mixed' : 'draft');
      }

      return {
        detachment_id: d.id,
        detachment_name: d.name,
        client_id: d.client_id ?? null,
        store_group: d.store_group ?? null,
        group_label: darGroupLabel(
          { client_gapless: !!d.clients?.gapless_store_groups, client_id: d.client_id ?? null, store_group: d.store_group ?? null },
          nameByClientGroup,
        ),
        client_label: deriveClientLabelDisplay(d.clients?.name ?? null),
        is_dar_enabled: d.is_dar_enabled,
        dar_owns_hours_from: d.dar_owns_hours_from ?? null,
        dar_hours_owned_today: ownedTodayIds.has(d.id),
        batch_id: d.batch_id,
        batch_number: d.batch_id ? batchNumberById.get(d.batch_id) ?? null : null,
        payroll_period: period ? {
          start_date: period.start_date,
          end_date: period.end_date,
          dmc_submission_date: period.dmc_submission_date,
          payroll_release_date: period.payroll_release_date,
        } : null,
        dmc_deadline_label: dmc ? formatDeadlineCountdown(dmc, today) : '—',
        dmc_overdue: dmcOverdue,
        payroll_release_label: period?.payroll_release_date
          ? formatReleaseLabel(period.payroll_release_date)
          : '—',
        dar_status: status,
        submitted_at: submitted?.at ?? null,
        submitted_by_name: submitted?.by ?? null,
        mismatch_ds,
        mismatch_ns,
        total_active_posts: posts.total,
        posts_in_roster: posts.in_roster,
        hidden_posts_count: posts.total - posts.in_roster,
        supervisors_count: sup,
        active_coverage_count: cov,
        // "No active supervisor" now means "nobody can SIGN this DAR" — the
        // count it used to read (a detachment_supervisors row) was satisfied
        // by people with no login at all, which is exactly how four enabled
        // sites sat unusable with a green-looking Sups column.
        supervisor_warning: readiness.canOpen === 0 && readiness.coverageCanOpen === 0,
        can_open_count: readiness.canOpen,
        readiness,
        completion_pct,
        completion_mode,
        pool_integrity_days,
        ...daysWithoutFields(d.parent_detachment_id ?? null, daysWithoutByDet, d.id),
        parent_detachment_id: d.parent_detachment_id ?? null,
      };
    });

  // Final status filter
  return filters.statuses === undefined || filters.statuses.length === 0
    ? out
    : out.filter(r => filters.statuses!.includes(r.dar_status));
}
