// app/dashboard/admin/manhour/dar/page.tsx
import { Suspense } from 'react';
import { DarRolloutSection } from './DarRolloutSection';
import { requireAdmin } from '@/lib/auth';
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access';
import { listDarRows, type ListDarRowsFilters, type DarStatus } from '@/lib/dar/list-dar-rows';
import { ListExportMenu } from '@/components/dashboard/ListExportMenu';
import { DarDashboardClient } from './DarDashboardClient';
import { DarOfficeQueue } from './DarOfficeQueue';
import { DarSourceConflictHistory } from './DarSourceConflictHistory';
import { loadOpenClaimClashes, loadClashDayEntries } from '@/lib/dar/claim-clashes';
import { loadClosedCellHolds } from '@/lib/dar/closed-cell-holds';
import { loadSourceConflictHistory, parseHistoryFilters, wantsHistoryTab } from '@/lib/dar/source-conflict-history';
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows';
import { resolveLegacyDmcPeriodCode } from '@/lib/dmc/legacy-redirect';
import { createClient } from '@/lib/supabase/server';
import { cn } from '@/lib/utils';
import { WIDE_PAGE } from '@/lib/ui/page-width';
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { DAYS_WITHOUT_RED, daysWithoutCsvNumber, daysWithoutLabel, meetsDaysWithoutFilter } from '@/lib/dar/days-without'

export const metadata = { title: 'DAR' }


export const dynamic = 'force-dynamic';

const NO_HISTORY: Awaited<ReturnType<typeof loadSourceConflictHistory>> = { rows: [], total: 0, failed: false };

type SearchParams = {
  date?: string;
  batch?: string;            // comma-separated batch numbers
  status?: string;           // comma-separated statuses
  client?: string;           // comma-separated client labels
  enrollment?: string;       // 'enrolled-only' | 'not-enrolled-only' | 'all'
  detachment?: string;       // comma-separated detachment ids
  without?: string;          // '3' = only sites at least 3 days without a DAR (anything else ignored)
  // The office queue's History tab (lib/dar/source-conflict-history.ts): site, date range, source, page.
  hist_site?: string; hist_from?: string; hist_to?: string; hist_source?: string; hist_page?: string;
};

function parseList(raw: string | undefined): string[] {
  return (raw ?? '').split(',').map(s => s.trim()).filter(Boolean);
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  await requireAdmin();
  // Classification axis, computed ONCE here and threaded down (never re-derived
  // in a child). TWO keys, because this one bar mixes two sections and the key
  // tracks the action's own gate, not the page it is rendered on (the #890
  // ruling): bulkSendDcReminder / bulkRequestIdofReview live here and carry
  // 'manhour', while toggleDarEnrollmentBulk / grantCoverageBulk live under
  // clients/detachments and carry 'clients'. Gating both on one flag would
  // either lock out a clients-editor or leave a clients button live for someone
  // the server will refuse. requireAdmin() above means every viewer is an
  // admin, so bare canEditSection is the right narrowing for both.
  const access = await getAdminAccess();
  const canEdit = canEditSection(access, 'manhour');
  const canEditClients = canEditSection(access, 'clients');
  const sp = await searchParams;

  const date = sp.date && /^\d{4}-\d{2}-\d{2}$/.test(sp.date) ? sp.date : getRequestTodayPHT();
  const batchNumbers = parseList(sp.batch).map(Number).filter(n => Number.isFinite(n));
  const statuses = parseList(sp.status) as DarStatus[];
  const clientLabels = parseList(sp.client) as ('mcdonalds' | 'planet-sports' | 'generic')[];
  const detachmentIds = parseList(sp.detachment);
  const enrollment: 'enrolled-only' | 'not-enrolled-only' | 'all' =
    (sp.enrollment === 'not-enrolled-only' || sp.enrollment === 'all')
      ? sp.enrollment
      : 'enrolled-only';

  const withoutMin = sp.without === String(DAYS_WITHOUT_RED) ? DAYS_WITHOUT_RED : null;

  const filters: ListDarRowsFilters = {
    date,
    today: getRequestTodayPHT(),
    batchNumbers: batchNumbers.length > 0 ? batchNumbers : undefined,
    statuses: statuses.length > 0 ? statuses : undefined,
    clientLabels: clientLabels.length > 0 ? clientLabels : undefined,
    detachmentIds: detachmentIds.length > 0 ? detachmentIds : undefined,
    enrollmentFilter: enrollment,
    includeOwnership: true, // this page renders the "Hours: …" tag
    withDaysWithout: true, // this page renders the "Days without DAR" column
  };

  // History (and its DMC link lookups) loads only when the URL asks for it (a hist_ param, which the History tab's link sets).
  const historyFilters = parseHistoryFilters(sp, getRequestTodayPHT());
  const historyAsked = wantsHistoryTab(sp);
  const [rows, claimClashes, closedHolds, history] = await Promise.all([
    listDarRows(filters), loadOpenClaimClashes(), loadClosedCellHolds(),
    historyAsked ? loadSourceConflictHistory(historyFilters) : Promise.resolve(NO_HISTORY),
  ]);

  // The saved time records of every listed guard-day (all sites), one batched read, shown in each row.
  const dayEntries = await loadClashDayEntries(claimClashes.clashes);

  // "Open the time record" for a kept hand-corrected cell: the DMC page of the cell's site and the period holding the work date.
  // Only for viewers who can open that page (manhour-dmc view); a cell with no site or no resolvable period gets no link.
  const timeRecordHrefs: Record<string, string> = {};
  const keptCells = claimClashes.clashes.filter(c => c.rowKind === 'moved_cell_kept' && c.cellDetachmentId);
  // Held closed-pay rows (the time record sits at A) and History rows (the time record's site) get the same link.
  const holdCells = closedHolds.holds.filter(h => h.state === 'held');
  const historyRecordSite = (r: { outcome: string | null; detachmentId: string | null; attemptDetachmentId: string | null }) =>
    r.outcome === 'counted_at_attempt' && r.attemptDetachmentId ? r.attemptDetachmentId : r.detachmentId;
  const historyCells = history.rows.filter(r => historyRecordSite(r));
  const holdTimeRecordHrefs: Record<string, string> = {};
  const historyTimeRecordHrefs: Record<string, string> = {};
  if ((keptCells.length > 0 || holdCells.length > 0 || historyCells.length > 0) && access && canViewSection(access, 'manhour-dmc')) {
    const supabase = await createClient();
    // Rows of one report share site and day: one lookup per site+day for this render.
    const periodByKey = new Map<string, Promise<string | null>>();
    const link = async (detachmentId: string, day: string) => {
      const key = `${detachmentId}|${day}`;
      let lookup = periodByKey.get(key);
      if (!lookup) { lookup = resolveLegacyDmcPeriodCode(supabase, { detachmentId, periodStart: day, periodEnd: day }); periodByKey.set(key, lookup); }
      const periodCode = await lookup;
      return periodCode ? `/dashboard/admin/manhour/dmc/${detachmentId}/${periodCode}` : null;
    };
    await Promise.all([
      ...keptCells.map(async c => { const href = await link(c.cellDetachmentId!, c.workDate); if (href) timeRecordHrefs[c.id] = href; }),
      ...holdCells.map(async h => { const href = await link(h.aId, h.workDate); if (href) holdTimeRecordHrefs[h.id] = href; }),
      // A Count decision moved the record to the filing site: open that site's time record, not the original holder's.
      ...historyCells.map(async r => { const href = await link(historyRecordSite(r)!, r.workDate); if (href) historyTimeRecordHrefs[r.id] = href; }),
    ]);
  }

  // History filters: the page's own other params ride along through the form and the paging links; the site select offers every site (a sound-off-only or
  // retired holder is not in the dashboard's rows), whatever the dashboard's own filters are, and always the selected one.
  const baseParams = Object.entries(sp).filter(([k, v]) => !k.startsWith('hist_') && typeof v === 'string') as [string, string][];
  let siteOptions: { id: string; name: string }[] = [];
  if (historyAsked) {
    try {
      const db = await createClient();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      siteOptions = await fetchAllRows<{ id: string; name: string }>(() => (db as any).from('detachments').select('id, name'));
    } catch (e) {
      console.error('[dar/history] site options failed', { error: e });
    }
    siteOptions.sort((a, b) => a.name.localeCompare(b.name));
    if (historyFilters.site && !siteOptions.some(s => s.id === historyFilters.site)) siteOptions.push({ id: historyFilters.site, name: 'Selected site' });
  }
  const historyHref = historyAsked ? null : `/dashboard/admin/manhour/dar?${new URLSearchParams([...baseParams, ['hist_page', '1']]).toString()}`;

  // Build a lightweight flat export from the already-loaded rows.
  // No re-derivation needed — DarDashboardRow already has the key fields.
  // The export follows what the table shows: with the filter on, only the qualifying sites.
  const shownRows = withoutMin === null ? rows : rows.filter((r) => meetsDaysWithoutFilter(r, withoutMin));
  const darExportRows = shownRows.map((r) => ({
    detachment: r.detachment_name,
    client: r.client_label ?? '',
    batch: r.batch_number !== null ? `B${r.batch_number}` : '',
    cutoff: r.payroll_period
      ? `${r.payroll_period.start_date} to ${r.payroll_period.end_date}`
      : '',
    dmc_deadline: r.dmc_deadline_label,
    next_salary: r.payroll_release_label,
    dar_status: r.dar_status,
    submitted_at: r.submitted_at ?? '',
    submitted_by: r.submitted_by_name ?? '',
    days_without: daysWithoutCsvNumber(r),
    days_without_status: daysWithoutLabel(r),
  }))

  const darExportColumns = [
    { label: 'Detachment',   field: 'detachment' as const },
    { label: 'Client',       field: 'client' as const },
    { label: 'Batch',        field: 'batch' as const },
    { label: 'Cut-off',      field: 'cutoff' as const },
    { label: 'DMC Deadline', field: 'dmc_deadline' as const },
    { label: 'Next Salary',  field: 'next_salary' as const },
    { label: 'DAR Status',   field: 'dar_status' as const },
    { label: 'Submitted At', field: 'submitted_at' as const },
    { label: 'Submitted By', field: 'submitted_by' as const },
    { label: 'Days without DAR', field: 'days_without' as const },
    { label: 'Days without DAR (status)', field: 'days_without_status' as const },
  ] as const

  return (
    <main className={cn(WIDE_PAGE, 'py-6')}>
      <header className="mb-6 flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-semibold">DAR Dashboard</h1>
          <p className="text-sm text-zinc-600 mt-1">
            Daily Activity Report status across enrolled detachments.
          </p>
        </div>
        <ListExportMenu
          label="DAR Dashboard"
          csv={{
            filename: `dar-${date}-${getRequestTodayPHT()}.csv`,
            rows: darExportRows,
            columns: darExportColumns as unknown as Array<{ label: string; field: keyof typeof darExportRows[number] }>,
          }}
        />
      </header>
      <DarOfficeQueue
        canEdit={canEdit}
        clashes={claimClashes.clashes}
        clashesFailed={claimClashes.failed}
        clashTimeRecordHrefs={timeRecordHrefs}
        dayEntries={dayEntries.entries}
        dayEntriesFailed={dayEntries.failed}
        holds={closedHolds.holds}
        holdsFailed={closedHolds.failed}
        holdTimeRecordHrefs={holdTimeRecordHrefs}
        historyDenied={history.denied === true}
        openOnHistory={historyAsked}
        historyHref={historyHref}
        history={<DarSourceConflictHistory rows={history.rows} total={history.total} failed={history.failed} filters={historyFilters} siteOptions={siteOptions} baseParams={baseParams} timeRecordHrefs={historyTimeRecordHrefs} />}
      />
      <DarDashboardClient rows={rows} initialFilters={filters} canEdit={canEdit} canEditClients={canEditClients} today={getRequestTodayPHT()} withoutMin={withoutMin} />
      <Suspense fallback={<p className="mt-8 text-sm text-muted-foreground">Loading sites using the DAR…</p>}>
        <DarRolloutSection today={getRequestTodayPHT()} />
      </Suspense>
    </main>
  );
}
