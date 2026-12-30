// app/dashboard/admin/manhour/dar/DarDashboardClient.tsx
'use client';

import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import type { DarDashboardRow, ListDarRowsFilters } from '@/lib/dar/list-dar-rows';
import { DarFilters } from './DarFilters';
import { DarDashboardTable } from './DarDashboardTable';
import { DarHeroStats } from './DarHeroStats';
import { DarReadinessBanner } from './DarReadinessBanner';
import { DarComplianceBand } from './DarComplianceBand';
import { DarAuditDrawer } from './DarAuditDrawer';
import { DarBulkActionsBar } from './DarBulkActionsBar';
import { bulkSendDcReminder, bulkRequestIdofReview } from './dar-dashboard-actions';
import { toggleDarEnrollmentBulk } from '@/app/dashboard/admin/clients/detachments/[id]/dar-enrollment-action';
import { BulkGrantCoverageDialog } from './BulkGrantCoverageDialog';
import { DarDashboardRealtime } from './DarDashboardRealtime';
import { DarColumnToggles } from './DarColumnToggles';
import { download } from '@/lib/share-or-download';
import ViewToggle from '@/components/ui/ViewToggle';
import CardColumnsControl from '@/components/admin/CardColumnsControl';
import { useTableView } from '@/lib/use-table-view';
import { useCardColumns } from '@/lib/use-card-columns';
import { escapeCsvCell } from '@/lib/csv';
import {
  DAYS_WITHOUT_UNAVAILABLE_WARNING,
  daysWithoutCsvNumber,
  daysWithoutLabel,
  meetsDaysWithoutFilter,
} from '@/lib/dar/days-without';
import { cn } from '@/lib/utils';
import ConfirmActionDialog from '@/components/ConfirmActionDialog';
import { isNextRedirect } from '@/lib/offline/queue-handlers';
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy';
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text';
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh';
import { TAP_MD } from '@/lib/ui/tap-target';
import { isSignedOutRejection } from '@/lib/auth/signed-out';

export function DarDashboardClient({
  rows,
  initialFilters,
  canEdit = false,
  canEditClients = false,
  today,
  withoutMin = null,
}: {
  rows: DarDashboardRow[];
  initialFilters: ListDarRowsFilters;
  /** Manhour-section edit right (classification axis), computed once in
   *  page.tsx via canEditSection. Gates Send DC reminder + Request IDOF review,
   *  whose actions carry requireSectionEdit('manhour'). Defaults to false so a
   *  missing prop fails closed. */
  canEdit?: boolean;
  /** Clients-section edit right — the SAME bar also fires two actions that live
   *  under clients/detachments and carry requireSectionEdit('clients'):
   *  toggleDarEnrollmentBulk and grantCoverageBulk. Separate flag on purpose;
   *  the key follows the action's own gate, not this page. Defaults false. */
  canEditClients?: boolean;
  /** Server-computed todayPHT() from page.tsx — threaded down to
   *  DarRowActions' "Open DAR" / "Send to discipline queue" links. Never
   *  derived client-side, or a skewed admin's browser clock could disagree
   *  with the server HTML and fail hydration. */
  today: string;
  /** The server-read `without` filter: keep only sites with at least this many days without a DAR.
   *  Null = off. Read by page.tsx and passed down, so a change arrives as a navigation, never shallow. */
  withoutMin?: number | null;
}) {
  const safeRefresh = useSafeRefresh();
  // ONE visible set drives the table, Select All, selection counts, dialogs, the selected-row CSV and
  // every bulk action. The hero tiles, readiness banner and compliance band keep getting ALL `rows`.
  const visibleRows = useMemo(
    () => (withoutMin === null ? rows : rows.filter(r => meetsDaysWithoutFilter(r, withoutMin))),
    [rows, withoutMin],
  );
  // Selection state for bulk actions (Tasks 10-15)
  const [selectedRaw, setSelected] = useState<Set<string>>(new Set());
  // What counts as selected is always intersected with what is visible, so an action can never reach a row
  // the filter hides; the effect below also drops the hidden ids so they do not come back when it is cleared.
  const selected = useMemo(() => {
    const visibleIds = new Set(visibleRows.map(r => r.detachment_id));
    const kept = Array.from(selectedRaw).filter(id => visibleIds.has(id));
    return kept.length === selectedRaw.size ? selectedRaw : new Set(kept);
  }, [selectedRaw, visibleRows]);
  useEffect(() => {
    if (selected !== selectedRaw) setSelected(selected);
  }, [selected, selectedRaw]);
  // Audit drawer state (Task 9)
  const [drawerRow, setDrawerRow] = useState<DarDashboardRow | null>(null);
  // Page-local result toast (Tasks 10-13) — the page's established feedback, shared by the
  // three confirm dialogs below.
  const [toast, setToast] = useState<string | null>(null);
  // ONE clear timer for the toast: an earlier toast's timeout must not wipe a newer toast, so every
  // new clear cancels the pending one first (and the timer dies with the page).
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearToastAfter = (ms: number) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => { toastTimer.current = null; setToast(null); }, ms);
  };
  useEffect(() => () => { if (toastTimer.current) clearTimeout(toastTimer.current); }, []);
  // One transition + one open flag per confirm dialog, so none can open already "…ing"
  // because another bulk action is running. The target (ids / verb) lives in its own state:
  // Radix keeps the dialog mounted ~200 ms while closing, and clearing it on close would blank
  // the title mid-animation.
  const [reminderOpen, setReminderOpen] = useState(false);
  const [reminderIds, setReminderIds] = useState<string[]>([]);
  const [reminderPending, startReminder] = useTransition();
  const [idofOpen, setIdofOpen] = useState(false);
  const [idofIds, setIdofIds] = useState<string[]>([]);
  const [idofPending, startIdof] = useTransition();
  const [enrolOpen, setEnrolOpen] = useState(false);
  const [enrol, setEnrol] = useState<{ ids: string[]; nextValue: boolean; verb: 'Enroll' | 'Un-enroll' }>(
    { ids: [], nextValue: true, verb: 'Enroll' },
  );
  const [enrolPending, startEnrol] = useTransition();
  // Bulk grant coverage dialog state (Task 15)
  const [bulkCoverageOpen, setBulkCoverageOpen] = useState(false);
  // Cards/Table view + desktop card-grid columns (defaults: table on desktop,
  // cards on phone; persisted per surface). Mirrors the other admin card lists.
  const [view, setView] = useTableView('ewDarDashboard');
  const [cardCols, setCardCols] = useCardColumns('ewDarDashboardCols');

  // Empty-state derivation (Task 21): distinguish "no detachments enrolled
  // yet" from "no rows match the current filters".
  const noRowsAtAll = rows.length === 0;
  const anyDaysWithoutUnavailable = rows.some(r => r.days_without_state === 'unavailable');
  const enrollmentFilter = initialFilters.enrollmentFilter ?? 'enrolled-only';
  const isUnenrolledEmptyState = noRowsAtAll
    && enrollmentFilter === 'enrolled-only'
    && !initialFilters.batchNumbers?.length
    && !initialFilters.detachmentIds?.length
    && !initialFilters.statuses?.length
    && !initialFilters.clientLabels?.length;

  // Each handler fails closed on its OWN section's flag before any server
  // round-trip. Every affordance that reaches them is already hidden; this is
  // the backstop, and it keeps the two axes from bleeding into each other.
  // A REJECTED call (network drop, a deploy invalidating the action id) shows a fixed sentence, never the caught text (house rule S), leaves a
  // breadcrumb and runs one probed recovery refresh (h34): the write may have landed with only the response lost, and the table must not keep
  // showing the pre-action state. The selection survives the refresh (client state).
  const showRejected = (e: unknown, crumb: string, verb: string, done: string) => {
    addBreadcrumbLazy('action.rejected', `dar-dashboard:${crumb}`);
    setToast(`Error: ${actionFailureText(e, maybeDoneText(verb, done))}`);
    if (!isSignedOutRejection(e)) void safeRefresh();
  };

  const onSendDcReminder = () => {
    if (!canEdit) return;
    if (selected.size === 0) return;
    setReminderIds(Array.from(selected));
    setReminderOpen(true);
  };

  const runSendDcReminder = () => {
    const ids = reminderIds;
    startReminder(async () => {
      try {
        const res = await bulkSendDcReminder(ids, initialFilters.date);
        // The action returned: the server answered, so a connection-lost toast / armed retry is stale (h34). It revalidates nothing, so an
        // owed recovery refresh (an earlier rejection) runs now.
        if (noteServerReached()) void safeRefresh();
        if ('error' in res) setToast(`Error: ${res.error}`);
        else {
          setToast(`✓ Sent ${res.count} reminder(s)`);
          setSelected(new Set());
        }
        clearToastAfter(4000);
      } catch (e) {
        if (isNextRedirect(e)) return;
        showRejected(e, 'bulk-send-dc-reminder', 'Send reminders', 'sent');
        clearToastAfter(4000);
      } finally {
        setReminderOpen(false);
      }
    });
  };

  const onRequestIdofReview = () => {
    if (!canEdit) return;
    if (selected.size === 0) return;
    setIdofIds(Array.from(selected));
    setIdofOpen(true);
  };

  const runRequestIdofReview = () => {
    const ids = idofIds;
    startIdof(async () => {
      try {
        const res = await bulkRequestIdofReview(ids, initialFilters.date);
        if (noteServerReached()) void safeRefresh(); // revalidates nothing: an owed recovery refresh runs now
        if ('error' in res) setToast(`Error: ${res.error}`);
        else {
          setToast(`✓ Requested ${res.count} IDOF review(s)`);
          setSelected(new Set());
        }
        clearToastAfter(4000);
      } catch (e) {
        if (isNextRedirect(e)) return;
        showRejected(e, 'bulk-request-idof-review', 'Request review', 'requested');
        clearToastAfter(4000);
      } finally {
        setIdofOpen(false);
      }
    });
  };

  const onExportCsv = () => {
    const selectedRows = visibleRows.filter(r => selected.has(r.detachment_id));
    if (selectedRows.length === 0) return;
    const headers = [
      'Detachment', 'Client', 'Batch', 'Cut-off', 'DMC deadline', 'Next salary',
      'DAR status', 'Submitted at', 'Submitted by',
      'Posts in roster', 'Total active posts', 'Hidden posts',
      'Supervisors', 'Active coverage',
      'Days without DAR', 'Days without DAR (status)',
    ];
    const lines = [headers.map(escapeCsvCell).join(',')];
    for (const r of selectedRows) {
      const cells = [
        escapeCsvCell(r.detachment_name),
        escapeCsvCell(r.client_label ?? ''),
        escapeCsvCell(r.batch_number !== null ? `B${r.batch_number}` : ''),
        escapeCsvCell(r.payroll_period ? `${r.payroll_period.start_date} to ${r.payroll_period.end_date}` : ''),
        escapeCsvCell(r.dmc_deadline_label),
        escapeCsvCell(r.payroll_release_label),
        escapeCsvCell(r.dar_status),
        escapeCsvCell(r.submitted_at ?? ''),
        escapeCsvCell(r.submitted_by_name ?? ''),
        escapeCsvCell(r.posts_in_roster),
        escapeCsvCell(r.total_active_posts),
        escapeCsvCell(r.hidden_posts_count),
        escapeCsvCell(r.supervisors_count),
        escapeCsvCell(r.active_coverage_count),
        escapeCsvCell(daysWithoutCsvNumber(r)),
        escapeCsvCell(daysWithoutLabel(r)),
      ];
      lines.push(cells.join(','));
    }
    const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    download(blob, `dar-${initialFilters.date}-${selectedRows.length}rows.csv`);
  };

  const onBulkEnroll = () => {
    if (!canEditClients) return;
    const selectedRows = visibleRows.filter(r => selected.has(r.detachment_id));
    if (selectedRows.length === 0) return;
    const allEnrolled = selectedRows.every(r => r.is_dar_enabled);
    const nextValue = !allEnrolled;
    const verb = nextValue ? 'Enroll' : 'Un-enroll';
    // ONE array — the visible selected rows — feeds both the prompt count and the action call,
    // so the dialog never counts rows the action does not touch (selected ids that a filter has
    // since hidden are no longer toggled).
    setEnrol({ ids: selectedRows.map(r => r.detachment_id), nextValue, verb });
    setEnrolOpen(true);
  };

  // Rows already in the target state before the call are left alone by the action (their "Active since" date
  // must survive) and are reported separately, so they never read as RLS/stale-state skips.
  const alreadyNote = (n: number, nextValue: boolean) =>
    (n > 0 ? ` (${n} already ${nextValue ? 'enrolled' : 'un-enrolled'})` : '');

  const noPostsNote = (n: number) =>
    (n > 0 ? ` ${n} skipped: no active posts. Add their posts first, then turn DAR on.` : '');

  const runBulkEnroll = () => {
    const { ids, nextValue, verb } = enrol;
    startEnrol(async () => {
      try {
        const res = await toggleDarEnrollmentBulk(ids, nextValue);
        // An ok revalidates the DAR page; a returned error revalidated nothing, so an owed recovery refresh runs now.
        const owed = noteServerReached();
        if ('error' in res) {
          setToast(`Error: ${res.error}`);
          if (owed) void safeRefresh();
        } else if (res.count + res.already + res.noPosts < ids.length) {
          setToast(`⚠ Only ${res.count} of ${ids.length} ${verb.toLowerCase()}ed${alreadyNote(res.already, nextValue)} — some rows were skipped (RLS or stale state).${noPostsNote(res.noPosts)}`);
        } else if (res.noPosts > 0) {
          setToast(`⚠ ${verb}ed ${res.count} detachment(s)${alreadyNote(res.already, nextValue)}.${noPostsNote(res.noPosts)}`);
        } else {
          setToast(`✓ ${verb}ed ${res.count} detachment(s)${alreadyNote(res.already, nextValue)}`);
          setSelected(new Set());
        }
        clearToastAfter(6000);
      } catch (e) {
        if (isNextRedirect(e)) return;
        showRejected(e, 'bulk-enrol', verb, verb === 'Enroll' ? 'enrolled' : 'un-enrolled');
        clearToastAfter(6000);
      } finally {
        setEnrolOpen(false);
      }
    });
  };

  const onBulkGrantCoverage = () => {
    if (!canEditClients) return;
    if (selected.size === 0) return;
    setBulkCoverageOpen(true);
  };

  // Why the table can be empty under the filter: unreadable data must not look like "no sites".
  const emptyStateFor = () => {
    if (withoutMin === null) return undefined;
    if (anyDaysWithoutUnavailable) return DAYS_WITHOUT_UNAVAILABLE_WARNING;
    return `No sites are ${withoutMin} or more days without a DAR.`;
  };

  return (
    <div className="space-y-4">
      {/* Filters → Task 4 */}
      {/* Hero stat cards → Task 7 */}
      {/* Compliance band → Task 8 */}
      {/* Table → Task 5 */}
      {/* Drawer → Task 9 */}
      {/* Bulk bar → Task 10 */}

      <DarDashboardRealtime
        date={initialFilters.date}
        detachmentIds={rows.map(r => r.detachment_id)}
      />

      {toast && (
        <div className={`rounded-md px-4 py-2 text-sm ${
          toast.startsWith('Error') ? 'bg-rose-50 text-rose-800' : 'bg-emerald-50 text-emerald-800'
        }`}>
          {toast}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {view === 'table' && <DarColumnToggles />}
        {view === 'cards' && <CardColumnsControl value={cardCols} onChange={setCardCols} />}
        <ViewToggle view={view} onChange={setView} />
      </div>

      <DarFilters currentDate={initialFilters.date} today={today} />

      <DarReadinessBanner rows={rows} />
      <DarHeroStats rows={rows} withoutActive={withoutMin !== null} />
      <DarComplianceBand rows={rows} />

      {isUnenrolledEmptyState ? (
        <section className="text-center py-16 px-6 border border-dashed border-zinc-300 rounded-lg bg-zinc-50">
          <h2 className="text-lg font-semibold text-zinc-900 mb-2">No detachments enrolled yet</h2>
          <p className="text-sm text-zinc-600 max-w-md mx-auto mb-4">
            DAR is rolled out gradually. Enable enrollment on individual detachments to
            start tracking their DAR compliance here.
          </p>
          <a
            href="/dashboard/admin/clients/detachments"
            className={cn('inline-flex items-center justify-center text-sm bg-zinc-900 text-white px-4 py-2 rounded hover:bg-zinc-700', TAP_MD)}
          >
            Open detachments masterlist →
          </a>
          <p className="text-xs text-zinc-500 mt-4">
            {/* tap-ok: inline prose link mid-sentence inside a <p> — growing it to
                44px would break the paragraph's line layout; not a standalone
                tap target */}
            Or <a href="?enrollment=all" className="underline">show all detachments (including not enrolled)</a>.
          </p>
        </section>
      ) : (
        <DarDashboardTable
          rows={visibleRows}
          emptyState={emptyStateFor()}
          view={view}
          cardColumns={cardCols}
          selected={selected}
          onToggleOne={(id) => {
            setSelected(prev => {
              const next = new Set(prev);
              if (next.has(id)) next.delete(id); else next.add(id);
              return next;
            });
          }}
          onToggleAll={() => {
            setSelected(prev => {
              const enrolledIds = visibleRows.filter(r => r.is_dar_enabled).map(r => r.detachment_id);
              const allSelected = enrolledIds.every(id => prev.has(id));
              return allSelected ? new Set() : new Set(enrolledIds);
            });
          }}
          onOpenAudit={setDrawerRow}
          today={today}
        />
      )}

      <DarAuditDrawer
        row={drawerRow}
        date={initialFilters.date}
        onClose={() => setDrawerRow(null)}
      />

      {/* Backstop: the only trigger is already hidden without canEditClients. */}
      <BulkGrantCoverageDialog
        open={canEditClients && bulkCoverageOpen}
        onClose={() => setBulkCoverageOpen(false)}
        detachmentIds={Array.from(selected)}
        onSuccess={(count) => {
          setToast(`✓ Granted coverage to ${count} detachment(s)`);
          setSelected(new Set());
          clearToastAfter(4000);
        }}
      />

      <DarBulkActionsBar
        selectedCount={selected.size}
        onClear={() => setSelected(new Set())}
        onSendDcReminder={onSendDcReminder}
        onRequestIdofReview={onRequestIdofReview}
        onExportCsv={onExportCsv}
        onBulkEnroll={onBulkEnroll}
        onBulkGrantCoverage={onBulkGrantCoverage}
        canEdit={canEdit}
        canEditClients={canEditClients}
      />

      <ConfirmActionDialog
        open={reminderOpen}
        onOpenChange={setReminderOpen}
        title={`Send DC reminder to ${reminderIds.length} detachment(s)?`}
        description={`Their supervisors are notified to file the DAR for ${initialFilters.date}.`}
        confirmLabel="Send"
        pendingLabel="Sending…"
        pending={reminderPending}
        onConfirm={runSendDcReminder}
      />
      <ConfirmActionDialog
        open={idofOpen}
        onOpenChange={setIdofOpen}
        title={`Request IDOF review for ${idofIds.length} detachment(s)?`}
        description={`Admins are notified to review the IDOF for ${initialFilters.date}.`}
        confirmLabel="Request"
        pendingLabel="Requesting…"
        pending={idofPending}
        onConfirm={runRequestIdofReview}
      />
      <ConfirmActionDialog
        open={enrolOpen}
        onOpenChange={setEnrolOpen}
        title={`${enrol.verb} ${enrol.ids.length} detachment(s)?`}
        description={
          enrol.nextValue
            ? 'Supervisors will be able to file DAR. Compliance metrics will start counting these detachments from today. From today, only the DAR fills payroll hours at these sites — sound-offs become evidence and suggestions. Stopping takes effect from tomorrow, so today cannot be switched back.'
            : 'DAR submissions for these detachments will stop counting toward compliance metrics.'
        }
        confirmLabel={enrol.verb}
        pendingLabel={enrol.nextValue ? 'Enrolling…' : 'Un-enrolling…'}
        pending={enrolPending}
        onConfirm={runBulkEnroll}
      />
    </div>
  );
}
