// app/dashboard/admin/manhour/dar/[detachment_id]/[date]/DARForm.tsx
'use client';

import { useState, useTransition, useEffect, useRef } from 'react';
import { useSearchParams } from 'next/navigation';
import { useUrlParams } from '@/lib/use-url-params';
import type { RosterRow } from '@/lib/dar/build-roster';
import type { MismatchKind } from '@/lib/dar/pool-mismatch';
import { MatrixLayout } from './MatrixLayout';
import { GuardViewLayout } from './GuardViewLayout';
import { HandoverNotesPanel } from './HandoverNotesPanel';
import { AreaGrandStrip, AreaGrandFoot } from './AreaTotals';
import { saveDARDraft, submitDAR, requestIdofReview } from './actions';
import { toast } from 'sonner';
import { heldToastText, type HeldGuard } from '@/lib/dar/closed-hold-text';
import { HeldForOfficeNotice } from '@/components/dar/HeldForOfficeNotice';
import { snapshotRosterAsTemplate } from './template-snapshot-action';
import { UnmannedReasonDialog } from './UnmannedReasonDialog';
import { ReliefCoverageDialog } from './ReliefCoverageDialog';
import { DeadlineCountdownBanner } from '@/components/dar/DeadlineCountdownBanner';
import { LateReasonPrompt } from '@/components/dar/LateReasonPrompt';
import { isLate, minutesToDeadline } from '@/lib/dar/deadline';
import { normalizeShiftTimesForSave } from '@/lib/dar/pht-time';
import { useFilingReview } from '@/components/reports/ai-grammar/useFilingReview';
import { grammarParam, type FilingGrammar } from '@/lib/ai-grammar/filing-normalise';
import { adminDarSegments, applyUnmannedFinal, applyHandoverFinal } from '@/lib/dar/filing-segments';
import { darSubmitPrecheck } from '@/lib/dar/precheck';
import ConfirmActionDialog from '@/components/ConfirmActionDialog';
import { isNextRedirect } from '@/lib/offline/queue-handlers';
import { ManageAreasDrawer, type AreaRow, type ManagePost } from './ManageAreasDrawer';
import type { AreaAssignment } from '@/lib/detachment-areas/types';
import { cn } from '@/lib/utils';
import { TAP_MD } from '@/lib/ui/tap-target';
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy';
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text';
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh';
import { isSignedOutRejection } from '@/lib/auth/signed-out';

const HANDOVER_NOT_SAVED_TEXT = 'Your report was submitted, but the handover notes did not save. Add them again.';

type Detachment = {
  id: string; name: string;
  dar_submit_deadline_minutes: number;
  // Duty windows anchor the deadline — it is minutes after the last shift ENDS
  // (§5.10). page.tsx already selects all four.
  duty_ds_start: string | null;
  duty_ds_end: string | null;
  duty_ns_start: string | null;
  duty_ns_end: string | null;
  dc_day_off: string | null;
  adc_day_off: string | null;
  relief_travel_buffer_minutes: number;
  md_bdo_pattern: string | null;
};

type Guard = { id: string; full_name: string; employee_no: string; guard_code: string | null };

export function DARForm(props: {
  detachment: Detachment;
  workDate: string;
  roster: RosterRow[];
  guards: Guard[];
  handover: Array<{ shift: 'DS'|'NS'; notes: string; supervisor_id: string | null; created_at: string }>;
  // Per-shift mismatch kind from buildRoster. Blocks Submit when either
  // shift is 'overshoot' (more permanent posts than IDOF authorizes).
  mismatches: { ds: MismatchKind; ns: MismatchKind };
  // Max updated_at of posts + idofs at page-load time, used to detect stale data.
  poolUpdatedAtAtLoad: string | null;
  /** Manhour-section edit right (classification axis), computed once in
   *  page.tsx via canEditSection and threaded down — never re-derived here.
   *  Defaults to false so a missing prop fails closed: the matrix goes
   *  read-only, and Save draft / Submit / Save as default template / Request
   *  IDOF review / Record relief / photo upload all drop out. */
  canEdit?: boolean;
  /** Clients-section edit right — the post CRUD inside ManageAreasDrawer is
   *  gated on requireSectionEdit('clients'), a different section from this
   *  page's own writes. Separate flag so a manhour-editor who is read-only on
   *  clients (or the reverse) gets exactly the controls the server will honour. */
  canEditClients?: boolean;
  /** Master-lists-section edit right, computed once in page.tsx. Threaded
   *  straight through to ManageAreasDrawer's shift-hours block — nothing in
   *  DARForm itself reads it. */
  canEditMasterLists?: boolean;
  // Manage-drawer data (Task 3.4) — plain data only, no functions crossing the
  // server->client boundary. Kept alongside `roster` because the roster is a
  // per-shift derived projection while these are the raw pool/area rows the
  // drawer edits directly.
  areas: AreaRow[];
  posts: ManagePost[];
  detachmentWindows: { duty_ds_start: string | null; duty_ds_end: string | null; duty_ns_start: string | null; duty_ns_end: string | null };
  assignments: AreaAssignment[];
  // Server-computed Date.now() from page.tsx — seeds DeadlineCountdownBanner so
  // the first client render matches the server HTML (a skewed device clock
  // reading it directly here would fail hydration).
  nowMs: number;
  /** Guards the office is holding on this report (closed payroll at another site), for the badge after a reload (#2968). */
  heldGuards?: HeldGuard[];
}) {
  const safeRefresh = useSafeRefresh();
  const searchParams = useSearchParams();
  const { writeParams } = useUrlParams();
  // Local state for the view toggle so the button state flips instantly on
  // click. router.replace below syncs the URL param as a side-effect — this
  // avoids the render lag where router.replace updates the URL but
  // useSearchParams hasn't re-emitted yet, making the toggle look stuck.
  const [view, setViewState] = useState<'matrix' | 'guard'>(
    searchParams.get('view') === 'guard' ? 'guard' : 'matrix',
  );
  const [rows, setRows] = useState<RosterRow[]>(props.roster);
  const [handover, setHandover] = useState(props.handover);
  const [isPending, startTransition] = useTransition();
  // AI wording review (3b). The step waits on the writer, so it runs BEFORE the save transition with its own busy
  // flag: a long-lived async transition would hold isPending and mix urgent and transition updates.
  const filing = useFilingReview({ kind: 'dar', surface: 'dar-admin' });
  const [filingBusy, setFilingBusy] = useState(false);
  const busy = isPending || filingBusy || filing.active;
  const [error, setError] = useState<string | null>(null);
  const [reasonDialog, setReasonDialog] = useState<{ idx: number; initial: string } | null>(null);
  const [reliefDialog, setReliefDialog] = useState<{ darEntryId: string } | null>(null);
  // Success notice, rendered in emerald-50 so it doesn't masquerade as an error.
  const [notice, setNotice] = useState<string | null>(null);
  const [lateDialog, setLateDialog] = useState<{ minutesLate: number } | null>(null);
  const [manageOpen, setManageOpen] = useState(false);
  const [snapshotOpen, setSnapshotOpen] = useState(false);

  const canEdit = props.canEdit ?? false;
  const canEditClients = props.canEditClients ?? false;

  const submitDisabled = props.mismatches.ds === 'overshoot' || props.mismatches.ns === 'overshoot';
  const hasAreas = rows.some(r => r.area_id != null);

  // The three write entry points fail closed before any server round-trip.
  // Every affordance that reaches them is already hidden when !canEdit; these
  // are the backstops, mirroring requireSectionEdit('manhour')'s own denial.
  const onSnapshotTemplate = () => {
    if (!canEdit || busy) return;
    setSnapshotOpen(true);
  };

  // Runs after the user confirms. The trigger is disabled by `busy` (the save transition + the AI wording step),
  // like Save draft / Submit, so this dialog can never open while another write is in flight; it runs inside the
  // shared transition, so while it runs the same buttons stay locked.
  const runSnapshotTemplate = () => {
    if (!canEdit) return;
    setError(null);
    setNotice(null);
    startTransition(async () => {
      try {
        const res = await snapshotRosterAsTemplate(props.detachment.id, props.workDate);
        // The server answered; this action revalidates nothing, so a refresh owed by an earlier rejected call (a draft save, say) runs now.
        const refreshOwed = noteServerReached();
        if ('error' in res) setError(res.error);
        else setNotice('Template saved as default.');
        if (refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT });
      } catch (e) {
        if (isNextRedirect(e)) return;
        addBreadcrumbLazy('action.rejected', 'dar-form:snapshot-template');
        // Fixed sentence, never the exception text (Rule S): the snapshot may have been saved with only the response lost.
        setError(actionFailureText(e, maybeDoneText('Save template', 'saved')));
      } finally {
        setSnapshotOpen(false);
      }
    });
  };

  const setView = (next: 'matrix' | 'guard') => {
    // Flip local state immediately for instant feedback, then sync URL.
    setViewState(next);
    writeParams((params) => {
      if (next === 'guard') params.set('view', 'guard');
      else params.delete('view');
    });
  };

  const onRequestReview = () => {
    if (!canEdit) return;
    startTransition(async () => {
      setError(null);
      setNotice(null);
      let res: Awaited<ReturnType<typeof requestIdofReview>>;
      try {
        res = await requestIdofReview({ detachmentId: props.detachment.id, workDate: props.workDate });
      } catch (e) {
        if (isNextRedirect(e)) return;
        addBreadcrumbLazy('action.rejected', 'dar-form:request-idof-review');
        setError(actionFailureText(e, maybeDoneText('Request', 'sent')));
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT });
        return;
      }
      // The server answered; nothing was revalidated, so run a refresh an earlier rejected call left owed.
      const refreshOwed = noteServerReached();
      if (res.error) setError(res.error);
      else setNotice('IDOF review request sent.');
      if (refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT });
    });
  };

  // Seeded from the server-computed nowMs (same value DeadlineCountdownBanner
  // uses below) rather than a fresh Date.now() read here — this ref is never
  // rendered to DOM so it can't itself cause a hydration mismatch, but a
  // skewed device clock would still throttle the pool-freshness check off a
  // wrong baseline for its first 30s window.
  const lastCheck = useRef<number>(props.nowMs);
  const [staleBanner, setStaleBanner] = useState(false);

  useEffect(() => {
    const onFocus = async () => {
      // Debounce: skip if last check was within 30s.
      if (Date.now() - lastCheck.current < 30_000) return;
      lastCheck.current = Date.now();

      try {
        const res = await fetch(`/api/dar/pool-updated?detachment=${props.detachment.id}`);
        if (res.ok) {
          const { updated_at } = await res.json();
          if (updated_at && props.poolUpdatedAtAtLoad && updated_at > props.poolUpdatedAtAtLoad) {
            setStaleBanner(true);
          }
        }
      } catch {
        // Network error — silently skip. Will retry on next focus.
      }
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [props.detachment.id, props.poolUpdatedAtAtLoad]);

  const updateRow = (idx: number, patch: Partial<RosterRow>) => {
    setRows(prev => prev.map((r, i) => i === idx ? { ...r, ...patch } : r));
    if ('guard_id' in patch && patch.guard_id === null) {
      // Intentional: read the *pre-update* `unmanned_reason` here. We just
      // queued setRows above, so `rows[idx]` is still the prior snapshot —
      // which is exactly what the dialog wants for `initialReason`. Don't
      // refactor this to read inside a setRows callback.
      const current = rows[idx].unmanned_reason ?? '';
      setReasonDialog({ idx, initial: current });
    }
  };

  const performSave = async (mode: 'draft' | 'submit', lateReason: string | null = null) => {
    if (busy) return;
    setError(null);
    let saveRows = rows;
    let saveHandover = handover;
    let grammar: FilingGrammar | null = null;
    if (mode === 'submit') {
      // F6: a save the server will certainly refuse never reaches the paid step. Mirror submit-core.ts on the
      // values AS SENT (the same normalizeShiftTimesForSave pair the payload below carries).
      const nameById = new Map(rows.map((r) => [r.post_id, r.post_name]));
      const pre = darSubmitPrecheck(
        rows.map((r) => {
          const t = normalizeShiftTimesForSave(r.time_in, r.time_out, props.workDate);
          return {
            post_id: r.post_id, shift: r.shift, guard_id: r.guard_id, status_code: r.status_code,
            time_in: t.timeIn,
            time_out: t.timeOut,
            unmanned_reason: r.unmanned_reason ?? null,
          };
        }),
        (r) => nameById.get(r.post_id) ?? r.post_id,
      );
      if (pre) { setError(pre); return; }
      // Never on a draft save. A throw means proceed with no grammar: the step never blocks a save.
      setFilingBusy(true);
      let out: Awaited<ReturnType<typeof filing.begin>>;
      try {
        out = await filing.begin({
          context: { detachmentId: props.detachment.id, date: props.workDate },
          segments: adminDarSegments({ rows, loadedRows: props.roster, handover, loadedHandover: props.handover }),
        });
      } catch {
        out = { status: 'proceed', grammar: null, ran: false };
      }
      if (out.status === 'busy') return;   // the first attempt still owns the busy state
      if (out.status === 'cancelled') { setFilingBusy(false); return; }
      grammar = out.grammar;
      if (grammar) {
        saveRows = applyUnmannedFinal(rows, grammar.changes);
        saveHandover = applyHandoverFinal(handover, grammar.changes);
      }
    }
    startTransition(async () => {
      const payload = {
        detachmentId: props.detachment.id,
        workDate: props.workDate,
        // As a PAIR, never per end: anchoring a night-shift pre-fill (19:00→07:00) end by end gives an ISO time_out
        // before time_in, which the server can no longer roll to the next day, so Submit refuses it as "ends before start".
        rows: saveRows.map(r => {
          const t = normalizeShiftTimesForSave(r.time_in, r.time_out, props.workDate);
          return {
            post_id: r.post_id,
            shift: r.shift,
            guard_id: r.guard_id,
            status_code: r.status_code,
            time_in: t.timeIn,
            time_out: t.timeOut,
            unmanned_reason: r.unmanned_reason ?? null,
            photo_urls: [],
            notes: null,
          };
        }),
        handover: saveHandover.map(h => ({ shift: h.shift, notes: h.notes })),
        lateReason,
      };
      let res: Awaited<ReturnType<typeof saveDARDraft>>;
      try {
        res = mode === 'draft'
          ? await saveDARDraft(payload)
          : grammar ? await submitDAR(payload, grammarParam(grammar)) : await submitDAR(payload);
      } catch (e) {
        if (isNextRedirect(e)) return;
        addBreadcrumbLazy('action.rejected', `dar-form:${mode}`);
        // The save may have landed with only the response lost; the form keeps what was typed (rows are local state), so tell them and re-read once,
        // inside this transition so the form stays locked until the refresh is decided.
        setError(actionFailureText(e, mode === 'draft' ? maybeDoneText('Save draft', 'saved') : maybeDoneText('Submit', 'submitted')));
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT });
        return;
      }
      // The server answered. saveDARDraft / submitDAR revalidate nothing: the ok path refreshes below (awaited inside the transition), a returned error runs a refresh an
      // earlier rejected call left owed.
      const refreshOwed = noteServerReached();
      if (res.error) {
        setError(res.error);
        if (refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT });
        return;
      }
      // The form stays mounted: keep the APPLIED text so a second submit never resends the stale original. Functional
      // updates on the CURRENT state, applied only where a field still shows what was submitted: anything typed while the
      // submit was in flight (another row, a handover note, or this very field) is the writer's newer text and stays.
      if (grammar) {
        const changes = grammar.changes;
        const sentReason = new Map(rows.map((r) => [`${r.post_id}:${r.shift}`, r.unmanned_reason ?? null]));
        const sentNotes = new Map(handover.map((h) => [h.shift, h.notes]));
        setRows((prev) => prev.map((r) => {
          const key = `${r.post_id}:${r.shift}`;
          return sentReason.has(key) && (r.unmanned_reason ?? null) === sentReason.get(key) ? applyUnmannedFinal([r], changes)[0] : r;
        }));
        setHandover((prev) => prev.map((h) => (sentNotes.get(h.shift) === h.notes ? applyHandoverFinal([h], changes)[0] : h)));
      }
      if (mode === 'submit') filing.reset();
      // The report is filed; only its handover notes did not save: say so, the filer adds them again.
      if (res.handoverFailed) setError(HANDOVER_NOT_SAVED_TEXT);
      // Saved, but the office is holding these guards (closed payroll at another site): say so, with where to sort it out.
      for (const h of res.held ?? []) toast.warning(heldToastText(h, { workDate: props.workDate, siteName: props.detachment.name, admin: true }));
      await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, startTransition });
    });
    setFilingBusy(false);   // after the dispatch: isPending takes over in the same render, no gap for a double tap
  };

  const onSave = (mode: 'draft' | 'submit') => {
    // Defense-in-depth: button is already `disabled`, but guard onSave directly
    // in case a future keyboard shortcut or programmatic trigger bypasses it.
    // Server action submitDAR (Task 25) is the final backstop.
    if (!canEdit) return;
    if (mode === 'submit' && submitDisabled) return;
    // Late-submit gate (PR 3 Task 15+18): when submitting past deadline, open
    // the LateReasonPrompt for a required reason before the actual save fires.
    if (mode === 'submit'
        && props.detachment.dar_submit_deadline_minutes
        && isLate(new Date(), props.workDate, props.detachment.dar_submit_deadline_minutes, props.detachment)) {
      const minutesLate = -minutesToDeadline(new Date(), props.workDate, props.detachment.dar_submit_deadline_minutes, props.detachment);
      setLateDialog({ minutesLate });
      return;
    }
    performSave(mode, null);
  };

  return (
    <div className="space-y-4">
      <div className={cn('space-y-4', filing.active && 'hidden')}>
      <HeldForOfficeNotice held={props.heldGuards} />
      <DeadlineCountdownBanner
        workDate={props.workDate}
        deadlineMinutes={props.detachment.dar_submit_deadline_minutes}
        dutyWindows={props.detachment}
        nowMs={props.nowMs}
      />

      <div className="flex items-center justify-between gap-2 text-xs">
        <div className="inline-flex rounded-md border border-zinc-300 bg-white overflow-hidden">
          <button type="button"
            onClick={() => setView('matrix')}
            aria-pressed={view === 'matrix'}
            className={cn(
              'px-3 py-1 transition-colors',
              TAP_MD,
              view === 'matrix'
                ? 'bg-blue-600 text-white font-medium'
                : 'bg-white text-zinc-600 hover:bg-zinc-50'
            )}>
            By Post
          </button>
          <button type="button"
            onClick={() => setView('guard')}
            aria-pressed={view === 'guard'}
            className={cn(
              'px-3 py-1 transition-colors',
              TAP_MD,
              view === 'guard'
                ? 'bg-blue-600 text-white font-medium'
                : 'bg-white text-zinc-600 hover:bg-zinc-50'
            )}>
            By Guard
          </button>
        </div>
        <div className="flex items-center gap-2">
          {/* Deliberately NOT gated. The drawer mixes three audiences, each
              handled INSIDE it by its own key: post CRUD via canEditClients
              ('clients'), Areas CRUD via canEdit ('manhour'). The third — the
              shift-hours save — stays live because saveDutyShift carries no
              classification gate server-side (/master-lists/* has no section key
              at all), so hiding it would be a UI-only deny the server doesn't
              back (the #900 ruling on "+ New Request"). The drawer is also a
              read view of the pool, so the trigger itself must stay reachable. */}
          <button type="button"
            onClick={() => setManageOpen(true)}
            className={cn('px-3 py-1 rounded-md border border-zinc-200 hover:bg-zinc-50 text-zinc-700', TAP_MD)}>
            ⚙ Manage posts &amp; areas
          </button>
          {canEdit && (
            <button type="button"
              onClick={onSnapshotTemplate}
              disabled={busy}
              className={cn('px-3 py-1 rounded-md border border-zinc-200 hover:bg-zinc-50 text-zinc-700', TAP_MD)}>
              Save as default template
            </button>
          )}
        </div>
      </div>

      {!canEdit && (
        <div className="rounded bg-zinc-50 border border-zinc-200 px-3 py-2 text-sm text-zinc-600 mb-3">
          Read-only access for your classification — you can review this DAR but not encode or submit it.
        </div>
      )}

      {staleBanner && (
        <div className="rounded bg-amber-50 text-amber-900 px-3 py-2 text-sm flex justify-between items-center mb-3">
          <span>Pool or IDOF was updated since you opened this page. Your unsaved DAR will be lost.</span>
          {/* Hard reload because `rows` is useState(props.roster) — initialized once,
              so a refresh wouldn't update the form with new pool data. */}
          <button type="button" onClick={() => location.reload()} className={cn('bg-amber-600 text-white text-xs px-2 py-0.5 rounded', TAP_MD)}>Reload pool</button>
        </div>
      )}

      {error && <div className="rounded bg-rose-50 text-rose-800 px-3 py-2 text-sm">{error}</div>}
      {notice && <div className="rounded bg-emerald-50 text-emerald-800 px-3 py-2 text-sm">{notice}</div>}

      {hasAreas && <AreaGrandStrip rows={rows} />}

      {/* The whole encoding surface sits in one disabled fieldset — the repo
          idiom for a read-only affordance. It reaches every nested control at
          once (guard picker, status select, time inputs, quick-apply, Record
          relief, photo upload, handover textareas) without threading canEdit
          through MatrixLayout's per-cell props, and `contents` leaves the
          layout untouched. Links inside stay clickable, which is right — they
          are navigation, not writes. By-Guard view is already read-only. */}
      <fieldset disabled={!canEdit} className="contents">
      {view === 'guard'
        ? <GuardViewLayout rows={rows} guards={props.guards} />
        : <MatrixLayout rows={rows} guards={props.guards} workDate={props.workDate} onChange={updateRow} onOpenRelief={id => setReliefDialog({ darEntryId: id })} />
      }

      {hasAreas && <AreaGrandFoot rows={rows} />}

      <HandoverNotesPanel
        handover={handover}
        onChange={setHandover}
      />
      </fieldset>

      {submitDisabled && (
        <div className="rounded bg-rose-50 text-rose-800 px-3 py-2 text-sm">
          Pool has more permanent posts than IDOF authorizes for this DOW. Submit blocked.
          {/* These two sit in FLOW CONTENT (a prose `<div>`, no flex parent), so the
              blockify the min-height needs is not free: `md:inline` puts the desktop
              rendering back byte-for-byte, the way TAP_MD's own `md:min-h-0` does. */}
          <a href={`/dashboard/admin/clients/detachments/${props.detachment.id}/posts`} className={cn('underline ml-2 inline-flex items-center md:inline', TAP_MD)}>Open Posts</a>
          <a href={`/dashboard/admin/clients/detachments/${props.detachment.id}?tab=manhours`} className={cn('underline ml-2 inline-flex items-center md:inline', TAP_MD)}>Open IDOF</a>
          {canEdit && <button type="button" onClick={onRequestReview} className={cn('underline ml-2', TAP_MD)}>Request IDOF review</button>}
        </div>
      )}

      {/* Sticky action bar. Solid backdrop + border so it reads as a bar
          (not a flicker) over scrolling content. On mobile (`<sm`) the
          QuickCreateFab sits at bottom-4 right-4 (h-14 w-14) — pad the right
          so Submit never hides behind it; safe-area pad lifts it off the
          home indicator. */}
      {/* Hidden outright rather than disabled: with the matrix already
          read-only there is nothing for a Save/Submit bar to commit, and a
          sticky bar of two dead buttons is worse than no bar. */}
      {canEdit && (
        <div className="sticky bottom-0 z-30 mt-2 flex justify-end gap-2 border-t border-zinc-200 bg-white/90 py-3 pr-[5rem] backdrop-blur supports-[backdrop-filter]:bg-white/75 sm:rounded-b-lg sm:pr-0 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button type="button" disabled={busy}
            onClick={() => onSave('draft')}
            className={cn('px-4 py-2 rounded bg-zinc-100 hover:bg-zinc-200', TAP_MD)}>
            Save draft
          </button>
          <button type="button" disabled={busy || submitDisabled}
            onClick={() => onSave('submit')}
            className={cn('px-4 py-2 rounded bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed', TAP_MD)}>
            {busy ? 'Submitting…' : 'Submit DAR'}
          </button>
        </div>
      )}

      {reasonDialog && (
        <UnmannedReasonDialog
          open
          initialReason={reasonDialog.initial}
          onClose={() => setReasonDialog(null)}
          onSave={reason => {
            setRows(prev => prev.map((r, i) =>
              i === reasonDialog.idx ? { ...r, unmanned_reason: reason } : r));
            setReasonDialog(null);
          }}
        />
      )}

      {/* Backstop — the "Record relief…" trigger is inside the disabled
          fieldset, and recordReliefCoverage is manhour-gated. */}
      {canEdit && reliefDialog && (
        <ReliefCoverageDialog
          open
          darEntryId={reliefDialog.darEntryId}
          onClose={() => setReliefDialog(null)}
          onSaved={() => {
            setReliefDialog(null);
            void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT });
          }}
        />
      )}

      {lateDialog && (
        <LateReasonPrompt
          open
          minutesLate={lateDialog.minutesLate}
          onCancel={() => setLateDialog(null)}
          onConfirm={(reason) => {
            setLateDialog(null);
            performSave('submit', reason);
          }}
        />
      )}

      <ConfirmActionDialog
        open={snapshotOpen}
        onOpenChange={setSnapshotOpen}
        title="Save the current roster as the default template for this detachment?"
        description="Re-snapshotting overwrites the prior default."
        confirmLabel="Save as default"
        pendingLabel="Saving…"
        pending={isPending}
        onConfirm={runSnapshotTemplate}
      />

      <ManageAreasDrawer
        // Key on open so each open re-mounts with fresh local state seeded from
        // the latest props (detachment-hours inputs + add-post/hours drafts),
        // rather than the once-seeded values from initial DARForm mount.
        key={manageOpen ? 'mgr-open' : 'mgr-closed'}
        open={manageOpen}
        onClose={() => setManageOpen(false)}
        detachmentId={props.detachment.id}
        detachmentName={props.detachment.name}
        detachmentWindows={props.detachmentWindows}
        areas={props.areas}
        posts={props.posts}
        assignments={props.assignments}
        canEditClients={canEditClients}
        canEdit={canEdit}
        canEditMasterLists={props.canEditMasterLists ?? false}
      />
      </div>
      {filing.step}
    </div>
  );
}
