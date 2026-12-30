import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { requireAdmin } from '@/lib/auth';
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access';
import { buildRoster, type RosterRow } from '@/lib/dar/build-roster';
import { effectivePostsForDate } from '@/lib/dar/effective-posts';
import { phtDow } from '@/lib/dar/pht-time';
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { darAuthorizedForDate } from '@/app/dashboard/admin/master-lists/stores/duty-utils';
import { notifyAdmins } from '@/lib/notifications/admin-notify';
import { factsToPayload } from '@/lib/notifications/facts';
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log';
import { DARForm } from './DARForm';
import { loadReportClosedHolds } from '@/lib/dar/closed-cell-holds';
import { CriticalIncidentBanner } from './CriticalIncidentBanner';
import { DarClaimClashes } from '../../DarClaimClashes';
import { loadOpenClaimClashes, loadClashDayEntries, claimClashesForReport } from '@/lib/dar/claim-clashes';
import { resolveLegacyDmcPeriodCode } from '@/lib/dmc/legacy-redirect';
import { DateSelector } from './DateSelector';
import { CarryOverButton } from './CarryOverButton';
import { DarPageMetaStrip } from '@/components/dar/DarPageMetaStrip';
import { WIDE_PAGE } from '@/lib/ui/page-width';
import { cn } from '@/lib/utils';
import { TAP_MD } from '@/lib/ui/tap-target';
import { detachmentNameForTitle } from '@/lib/page-titles'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'

export async function generateMetadata({ params }: { params: Promise<{ detachment_id: string; date: string }> }) {
  const { detachment_id, date } = await params
  const name = await detachmentNameForTitle(detachment_id)
  return { title: name ? `DAR — ${name} — ${date}` : `DAR — ${date}` }
}


export const dynamic = 'force-dynamic';

type Params = Promise<{ detachment_id: string; date: string }>;

export default async function DARPage(
  { params }: { params: Params }
) {
  await requireAdmin();
  // Classification axis, computed ONCE here and threaded down (never re-derived
  // in a child). THREE keys, because this page touches three sections and the
  // key follows each action's own gate (the #890 ruling):
  //   'manhour'      — saveDARDraft / submitDAR / amendDAR / recordReliefCoverage /
  //                    requestIdofReview / carryOverFromYesterday / uploadDARPhoto /
  //                    snapshotRosterAsTemplate, all requireSectionEdit('manhour').
  //   'clients'      — no write here: the drawer lists posts read-only. View and
  //                    edit together decide its posts-page link: edit gets
  //                    "Change posts", view-only "Request a post change", neither
  //                    a note.
  //   'master-lists' — the shift-hours Save buttons inside ManageAreasDrawer
  //                    (saveDutyShift), requireSectionEdit('master-lists').
  // requireAdmin() above means every viewer is an admin, so bare canEditSection
  // is the right narrowing for all three — no non-admin pass-through to preserve
  // (supervisors encode DAR on their own surface under supervisors-portal,
  // which shares no components with this tree).
  const access = await getAdminAccess();
  const canEdit = canEditSection(access, 'manhour');
  const canEditClients = canEditSection(access, 'clients');
  const canViewClients = canViewSection(access, 'clients');
  // Bare form (same reasoning as above) — gates ONLY the shift-hours block
  // inside ManageAreasDrawer; saveDutyShift carries requireSectionEdit('master-lists').
  const canEditMasterLists = canEditSection(access, 'master-lists');
  const { detachment_id, date } = await params;
  // Guards the office holds on this report (closed payroll at another site): the badge after a reload. A failed lookup shows nothing.
  const heldGuards = await loadReportClosedHolds(detachment_id, date);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    redirect(`/dashboard/admin/manhour/dar/${detachment_id}/${getRequestTodayPHT()}`);
  }

  const supabase = await createClient();

  const incidentDayBounds = phtDayBoundsUtc(date);

  const [
    { data: detachment, error: detErr },
    { data: posts },
    { data: existing },
    { data: handover },
    { data: criticalIncidents },
    { data: idofs },
    { data: assignments },
    { data: areas },
    allClaimClashes,
  ] = await Promise.all([
    (supabase as any).from('detachments')
      .select('id, name, dar_submit_deadline_minutes, dc_day_off, adc_day_off, relief_travel_buffer_minutes, md_bdo_pattern, ds_count, ns_count, batch_id, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, clients!client_id(name)')
      .eq('id', detachment_id).maybeSingle(),
    // No is_active filter — a deactivated post must still surface if it has
    // a dar_entries row on this date. See lib/dar/effective-posts.ts;
    // activePosts / rosterPosts below split this back out.
    (supabase as any).from('detachment_posts')
      .select('id, post_code, post_name, display_order, shift_filter, command_role, is_active, days_active, post_type, updated_at, area_id, ds_start, ds_end, ns_start, ns_end, area:inspection_quadrants!area_id(id, name, sort_order, color)')
      .eq('detachment_id', detachment_id)
      .order('display_order'),
    (supabase as any).from('dar_entries')
      .select('id, post_id, shift, guard_id, status_code, time_in, time_out, draft_or_submitted, photo_urls, notes, unmanned_reason, updated_at')
      .eq('detachment_id', detachment_id).eq('work_date', date),
    (supabase as any).from('dar_handover_notes')
      .select('shift, notes, supervisor_id, created_at')
      .eq('detachment_id', detachment_id).eq('work_date', date),
    (supabase as any).from('sa_critical_incidents')
      .select('id, risk_category, who_text, what_text, where_text, incident_date, photo_urls')
      .eq('detachment_id', detachment_id)
      // PHT day bounds, not the naive `${date}T00:00:00.000Z` shape: with a
      // true instant in `incident_date` the naive form slices off the first 8
      // hours of the PHT day and bleeds in 8 hours of the previous one.
      .gte('incident_date', incidentDayBounds.gteUtc)
      .lte('incident_date', incidentDayBounds.lteUtc)
      .is('deleted_at', null),
    (supabase as any).from('idof_entries')
      .select('*').eq('detachment_id', detachment_id),
    (supabase as any).from('inspection_assignments')
      .select('supervisory_post_id, shift, covers_all, quadrant_ids, is_active')
      .eq('detachment_id', detachment_id).eq('is_active', true),
    (supabase as any).from('detachment_areas')
      .select('id, name, sort_order, color, updated_at')
      .eq('detachment_id', detachment_id).order('sort_order'),
    // The office's whole "Guards on two reports" list (no parameters): this report's rows are picked out below.
    loadOpenClaimClashes(),
  ]);

  if (detErr || !detachment) redirect('/dashboard/admin/manhour/dar');

  // Guards on two reports that concern THIS site on THIS day, with their saved time records and (kept hand-corrected cells) the DMC link.
  const reportClashes = claimClashesForReport(allClaimClashes.clashes, detachment_id, date);
  const clashDayEntries = await loadClashDayEntries(reportClashes);
  const clashTimeRecordHrefs: Record<string, string> = {};
  const keptCells = reportClashes.filter(c => c.rowKind === 'moved_cell_kept' && c.cellDetachmentId);
  if (keptCells.length > 0 && access && canViewSection(access, 'manhour-dmc')) {
    await Promise.all(keptCells.map(async c => {
      const periodCode = await resolveLegacyDmcPeriodCode(supabase, { detachmentId: c.cellDetachmentId!, periodStart: c.workDate, periodEnd: c.workDate });
      if (periodCode) clashTimeRecordHrefs[c.id] = `/dashboard/admin/manhour/dmc/${c.cellDetachmentId}/${periodCode}`;
    }));
  }

  // Payroll context for the meta strip
  const [{ data: batchRow }, { data: periodRow }] = await Promise.all([
    detachment.batch_id
      ? (supabase as any).from('payroll_batches').select('batch_number').eq('id', detachment.batch_id).maybeSingle()
      : Promise.resolve({ data: null }),
    detachment.batch_id
      ? (supabase as any).from('payroll_periods')
          .select('period_code, start_date, end_date')
          .eq('batch_id', detachment.batch_id)
          .lte('start_date', date).gte('end_date', date)
          .maybeSingle()
      : Promise.resolve({ data: null }),
  ]);

  // Compute IDOF-aware authorized counts
  // Source is decided per STORE (CLAUDE.md invariant #3): a store with a PERMANENT IDOF reads the ledger (0 on a
  // date an ended IDOF does not cover); the saved columns plus the live temporary delta are the fallback for a store with no
  // permanent IDOF and for dates before its first permanent IDOF starts (idofSourceForDate — same rule as submit-core); there the total adds the live
  // temporary delta to the saved count (staticGdsWithTemp), as submit-core does.
  // darAuthorizedForDate is the one definition shared with the other DAR page and the DAR list.
  const { idofCovers, dsPerm: dsAuthPerm, dsTotal: dsAuthTotal, nsPerm: nsAuthPerm, nsTotal: nsAuthTotal } =
    darAuthorizedForDate(idofs ?? [], date, detachment);

  const idofFallbackUsed = !idofCovers;

  // Derive the max updated_at across posts + idofs at page-load time so DARForm
  // can detect stale data when the user returns to the tab.
  // Filter Boolean BEFORE sort — both columns are NOT NULL in schema today, but
  // a future nullable migration would let JS sort coerce nulls to 'null' string
  // (sorts after digits), and downstream `updated_at > 'null'` is always false.
  // ALL posts, inactive too: /api/dar/pool-updated has no is_active filter, and
  // both sides must cover the same rows, else a deactivation makes the "Pool was
  // updated" banner return after every reload.
  const poolUpdatedAtAtLoad = (() => {
    const a = (posts ?? []).map((p: any) => p.updated_at as string | null).filter(Boolean).sort().pop() ?? null;
    const b = (idofs ?? []).map((i: any) => i.updated_at as string | null).filter(Boolean).sort().pop() ?? null;
    return [a, b].filter(Boolean).sort().pop() ?? null;
  })();

  const { data: activeMovements } = await (supabase as any).from('guard_movement_reports')
    .select('id, guard_id, movement_type, effective_date, expected_return')
    .eq('detachment_id', detachment_id)
    .lte('effective_date', date)
    .or(`expected_return.is.null,expected_return.gte.${date}`)
    .eq('review_status', 'acknowledged');

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: existingRowsForCarryCheck } = await (supabase as any)
    .from('dar_entries')
    .select('id')
    .eq('detachment_id', detachment_id)
    .eq('work_date', date)
    .limit(1);
  const todayIsEmpty = (existingRowsForCarryCheck ?? []).length === 0;

  // Postgres `time` columns (detachment duty windows + per-post hours)
  // serialize as 'HH:MM:SS'. The DAR schedule pre-fill + time inputs work in
  // 'HH:MM', so truncate at the source — a raw 'HH:MM:SS' would render blank in
  // the <input type="time"> and fail to cast on save (timestamptz).
  const hhmm = (t: string | null | undefined): string | null => (t ? t.slice(0, 5) : null);

  // `posts` now carries active AND inactive rows (see the query comment
  // above). The Manage-drawer only ever shows the active pool, so it keeps
  // the pre-existing active-only slice; the roster additionally gets any
  // inactive post with an entry on `date` (historical row).
  const activePosts = (posts ?? []).filter((p: any) => p.is_active);

  // Plain-data projection of `posts` for the Manage-drawer (Task 3.4) — same
  // rows as `rosterPosts` below but keeping the raw per-post fields the
  // drawer shows (area_id / hours overrides) rather than the roster's
  // per-shift derived view.
  const managePosts = activePosts.map((p: any) => ({
    id: p.id, post_code: p.post_code, post_name: p.post_name, display_order: p.display_order,
    shift_filter: p.shift_filter, command_role: p.command_role,
    area_id: p.area_id ?? null,
    ds_start: hhmm(p.ds_start), ds_end: hhmm(p.ds_end), ns_start: hhmm(p.ns_start), ns_end: hhmm(p.ns_end),
  }));

  const rosterPosts = effectivePostsForDate((posts ?? []) as any[], (existing ?? []) as any[]).map((p: any) => ({
    id: p.id,
    post_code: p.post_code,
    post_name: p.post_name,
    shift_filter: p.shift_filter,
    command_role: p.command_role,
    days_active: p.days_active,
    post_type: p.post_type,
    is_active: p.is_active,
    area_id: p.area_id ?? null,
    area_name: p.area?.name ?? null,
    area_sort: p.area?.sort_order ?? null,
    area_color: p.area?.color ?? null,
    ds_start: hhmm(p.ds_start),
    ds_end: hhmm(p.ds_end),
    ns_start: hhmm(p.ns_start),
    ns_end: hhmm(p.ns_end),
  }));

  const { rows: roster, emptyPool, activePoolEmpty } = buildRoster({
    posts: rosterPosts as any,
    activeMovements: (activeMovements ?? []) as any,
    existingEntries: (existing ?? []).map((e: any) => ({
      ...e,
      dar_entry_id: e.id,            // expose under the new field name
    })) as any,
    todayDow: phtDow(date),
    idofPermanent: { DS: dsAuthPerm, NS: nsAuthPerm },
    idofTotal:     { DS: dsAuthTotal, NS: nsAuthTotal },
    detachmentWindows: {
      duty_ds_start: hhmm((detachment as any).duty_ds_start),
      duty_ds_end:   hhmm((detachment as any).duty_ds_end),
      duty_ns_start: hhmm((detachment as any).duty_ns_start),
      duty_ns_end:   hhmm((detachment as any).duty_ns_end),
    },
    assignments: (assignments ?? []) as any,
  });

  // Total active posts in the detachment pool (regardless of shift_filter or
  // days_active). Used to detect when per-shift roster counts differ from the
  // pool total — e.g., a DS-only post won't appear in NS, so an 8-post pool
  // can correctly render as 7 per shift. The banner below clarifies this.
  // Historical rows are excluded on both sides of the subtraction — they are
  // not part of "the pool" this banner is describing.
  const totalActivePostsInPool = activePosts.length;
  const postIdsInRoster = new Set((roster as RosterRow[]).filter(r => !r.is_historical).map(r => r.post_id));
  const hiddenCount = totalActivePostsInPool - postIdsInRoster.size;

  const guardIds = Array.from(new Set(roster.map(r => r.guard_id).filter(Boolean) as string[]));
  const { data: guards } = guardIds.length
    ? await (supabase as any).from('employees')
        .select('id, full_name, guard_code')
        .in('id', guardIds)
    : { data: [] };

  // Auto-notify admins when there's a real DAR-blocking gap: the ACTIVE pool
  // is empty but IDOF authorizes coverage. Dedupes per (detachment,
  // work_date). Gated on `activePoolEmpty`, not `emptyPool` — this is asking
  // "does today's pool need to be built/reconfigured", which is true even
  // when a historical row is on screen (a deactivated post's past entry
  // does not mean today's pool is configured).
  //
  // Dedupe semantic: "row ever existed", NOT "row is still open". If admin
  // resolves/archives the notification, this won't re-fire (good). If the row
  // is hard-deleted (admin SQL, retention job), it WILL re-fire on next page
  // load — intentional, so genuinely-empty pools keep nagging until fixed.
  // App-layer race protection in the SELECT-then-INSERT; the partial UNIQUE
  // index in migration 20260520_030600 catches the rare concurrent-tab dup.
  if (activePoolEmpty && (dsAuthTotal > 0 || nsAuthTotal > 0)) {
    const { data: existingNotif } = await (supabase as any).from('admin_notifications')
      .select('id')
      .eq('detachment_id', detachment_id)
      .eq('type', 'dar.empty_pool_blocked')
      .filter('payload->>work_date', 'eq', date)
      .limit(1).maybeSingle();

    if (!existingNotif) {
      await notifyAdmins({
        allFailed: 'queue',
        type: 'dar.empty_pool_blocked',
        priority: 'high',
        detachmentId: detachment_id,
        resourceType: 'detachments',
        resourceId: detachment_id,
        title: `Empty post pool — ${detachment.name} ${date}`,
        body: `IDOF authorizes ${dsAuthTotal} DS + ${nsAuthTotal} NS for this date, but no posts are configured. DAR cannot be recorded until the pool is built.`,
        payload: {
          work_date: date,
          dar_url: `/dashboard/admin/manhour/dar/${detachment_id}/${date}`,
          posts_url: `/dashboard/admin/clients/detachments/${detachment_id}/posts`,
          ...factsToPayload({ detachmentId: detachment_id, detachmentName: detachment.name, coverage: { mdbddoRequired: dsAuthTotal + nsAuthTotal } }),
        },
      });
      // Parallel audit row so ops can count empty-pool blocks retroactively
      // even if the inbox notification is acked/archived.
      void logAuditEvent({
        action: AUDIT_ACTIONS.dar.empty_pool_blocked,
        resourceType: 'detachments',
        resourceId: detachment_id,
        metadata: { work_date: date, ds_auth_total: dsAuthTotal, ns_auth_total: nsAuthTotal },
      }).catch(() => {});
    }
  }

  return (
    <div className={cn(WIDE_PAGE, 'py-6')}>
      <BreadcrumbName value={detachment_id} label={detachment.name} />
      <DateSelector detachmentId={detachment_id} currentDate={date} today={getRequestTodayPHT()} />
      {todayIsEmpty && canEdit && (
        <CarryOverButton detachmentId={detachment_id} workDate={date} />
      )}
      <header className="mb-4 space-y-3">
        <div>
          <h1 className="text-xl font-semibold">DAR — {detachment.name}</h1>
          <p className="text-sm text-zinc-600">{date}</p>
        </div>
        <DarPageMetaStrip
          workDate={date}
          batchNumber={(batchRow as { batch_number?: number | null } | null)?.batch_number ?? null}
          periodCode={(periodRow as { period_code?: string | null } | null)?.period_code ?? null}
          cutoffStart={(periodRow as { start_date?: string | null } | null)?.start_date ?? null}
          cutoffEnd={(periodRow as { end_date?: string | null } | null)?.end_date ?? null}
          clientName={(detachment as { clients?: { name?: string } | null })?.clients?.name ?? null}
        />
        <PoolCountStrip
          detachmentId={detachment_id}
          dsPerm={countPermanentVisible(roster, 'DS')}
          dsTotalVisible={countShiftVisible(roster, 'DS')}
          dsAuthPerm={dsAuthPerm} dsAuthTotal={dsAuthTotal}
          nsPerm={countPermanentVisible(roster, 'NS')}
          nsTotalVisible={countShiftVisible(roster, 'NS')}
          nsAuthPerm={nsAuthPerm} nsAuthTotal={nsAuthTotal}
          idofFallbackUsed={idofFallbackUsed}
        />
      </header>

      <CriticalIncidentBanner incidents={criticalIncidents ?? []} />

      <DarClaimClashes
        clashes={reportClashes}
        canEdit={canEdit}
        failed={allClaimClashes.failed}
        timeRecordHrefs={clashTimeRecordHrefs}
        dayEntries={clashDayEntries.entries}
        dayEntriesFailed={clashDayEntries.failed}
        currentSiteId={detachment_id}
      />

      {emptyPool ? (
        <EmptyPoolBanner detachmentId={detachment_id} />
      ) : (
        <>
          {hiddenCount > 0 && (
            <div className="rounded-md bg-amber-50 border border-amber-200 px-4 py-3 text-sm text-amber-900 mb-4 flex justify-between items-center">
              <span>
                <strong>{hiddenCount}</strong> post{hiddenCount === 1 ? ' is' : 's are'} hidden today —
                restricted by <code>shift_filter</code> or <code>days_active</code> (e.g., DS-only posts won&apos;t appear on NS).
              </span>
              <a
                href={`/dashboard/admin/clients/detachments/${detachment_id}/posts`}
                className={cn('underline ml-3 inline-flex items-center', TAP_MD)}
              >
                View all posts
              </a>
            </div>
          )}
          <DARForm
            detachment={detachment as any}
            workDate={date}
            roster={roster}
            guards={(guards ?? []) as any}
            handover={(handover ?? []) as any}
            mismatches={{
              // Empty shift → 'match' (no rows means nothing to highlight here; the
              // per-shift gap vs IDOF surfaces in PoolCountStrip, not in the matrix).
              ds: roster.find(r => r.shift === 'DS')?.mismatchKind ?? 'match',
              ns: roster.find(r => r.shift === 'NS')?.mismatchKind ?? 'match',
            }}
            poolUpdatedAtAtLoad={poolUpdatedAtAtLoad}
            canEdit={canEdit}
            canEditClients={canEditClients}
            canViewClients={canViewClients}
            canEditMasterLists={canEditMasterLists}
            areas={(areas ?? []) as any}
            posts={managePosts}
            assignments={(assignments ?? []) as any}
            detachmentWindows={{
              duty_ds_start: hhmm((detachment as any).duty_ds_start),
              duty_ds_end:   hhmm((detachment as any).duty_ds_end),
              duty_ns_start: hhmm((detachment as any).duty_ns_start),
              duty_ns_end:   hhmm((detachment as any).duty_ns_end),
            }}
            nowMs={getRequestNow()}
            heldGuards={heldGuards}
          />
        </>
      )}
    </div>
  );
}

// Historical (deactivated-post) rows are display-only — excluded from both
// counts the same way buildRoster excludes them from mismatchKind.
function countPermanentVisible(roster: RosterRow[], shift: 'DS'|'NS'): number {
  return roster.filter(r => r.shift === shift && r.post_type === 'permanent' && !r.is_historical).length;
}
function countShiftVisible(roster: RosterRow[], shift: 'DS'|'NS'): number {
  return roster.filter(r => r.shift === shift && !r.is_historical).length;
}

function PoolCountStrip(props: {
  detachmentId: string;
  dsPerm: number; dsTotalVisible: number; dsAuthPerm: number; dsAuthTotal: number;
  nsPerm: number; nsTotalVisible: number; nsAuthPerm: number; nsAuthTotal: number;
  idofFallbackUsed: boolean;
}) {
  const dotFor = (perm: number, totalVis: number, authPerm: number, authTotal: number) => {
    if (perm > authPerm) {
      return (
        <span className="inline-flex items-center gap-1.5">
          <span className="text-rose-600">⚠ over by {perm - authPerm}</span>
          <a
            href={`/dashboard/admin/clients/detachments/${props.detachmentId}/posts`}
            className={cn('text-rose-700 underline hover:text-rose-900 inline-flex items-center', TAP_MD)}
            title="Remove a permanent post to align with the IDOF authorized count"
          >
            Edit posts
          </a>
          <span className="text-zinc-400">·</span>
          <a
            href={`/dashboard/admin/clients/detachments/${props.detachmentId}?tab=manhours`}
            className={cn('text-rose-700 underline hover:text-rose-900 inline-flex items-center', TAP_MD)}
            title="Increase IDOF authorization for this date"
          >
            Edit IDOF
          </a>
        </span>
      );
    }
    if (totalVis < authTotal) {
      const gap = authTotal - totalVis;
      return (
        <span className="inline-flex items-center gap-1.5">
          <span className="text-amber-600">⚠ short by {gap}</span>
          <a
            href={`/dashboard/admin/clients/detachments/${props.detachmentId}/posts`}
            className={cn('text-amber-700 underline hover:text-amber-900 inline-flex items-center', TAP_MD)}
            title={`Add ${gap} ${gap === 1 ? 'post' : 'posts'} to match IDOF authorized count`}
          >
            + Add {gap === 1 ? 'a post' : `${gap} posts`}
          </a>
          <span className="text-zinc-400">·</span>
          <a
            href={`/dashboard/admin/clients/detachments/${props.detachmentId}?tab=manhours`}
            className={cn('text-amber-700 underline hover:text-amber-900 inline-flex items-center', TAP_MD)}
            title="Reduce IDOF authorization for this date"
          >
            Edit IDOF
          </a>
        </span>
      );
    }
    return <span className="text-emerald-600">✓</span>;
  };
  return (
    <div className="text-xs text-zinc-700 mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
      <span>
        <span className="font-semibold">DS</span>{' '}
        {props.dsPerm} perm / IDOF {props.dsAuthPerm} perm · {props.dsTotalVisible} total / IDOF {props.dsAuthTotal}{' '}
        {dotFor(props.dsPerm, props.dsTotalVisible, props.dsAuthPerm, props.dsAuthTotal)}
      </span>
      <span>
        <span className="font-semibold">NS</span>{' '}
        {props.nsPerm} perm / IDOF {props.nsAuthPerm} perm · {props.nsTotalVisible} total / IDOF {props.nsAuthTotal}{' '}
        {dotFor(props.nsPerm, props.nsTotalVisible, props.nsAuthPerm, props.nsAuthTotal)}
      </span>
      {props.idofFallbackUsed && <span className="text-zinc-500 italic">(no permanent IDOF: saved counts + any live temporary IDOF)</span>}
    </div>
  );
}
function EmptyPoolBanner({ detachmentId }: { detachmentId: string }) {
  return (
    <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
      No posts configured for this detachment. <a className={cn('underline inline-flex items-center md:inline', TAP_MD)} href={`/dashboard/admin/clients/detachments/${detachmentId}/posts`}>Build the pool</a> first.
    </div>
  );
}
