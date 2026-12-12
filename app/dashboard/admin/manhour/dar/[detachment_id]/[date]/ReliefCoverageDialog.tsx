// app/dashboard/admin/manhour/dar/[detachment_id]/[date]/ReliefCoverageDialog.tsx
'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import EmployeePicker from '@/components/pickers/EmployeePicker';
import { buildPhtTimestampFromLocal } from '@/lib/dar/pht-time';
import { isNextRedirect } from '@/lib/offline/queue-handlers';
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy';
import { getReliefGuardHome, recordReliefCoverage } from './actions';
import { cn } from '@/lib/utils';
import { TAP_MD } from '@/lib/ui/tap-target';
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh';
import { actionFailureText } from '@/lib/ui/failure-text';
import { isSignedOutRejection } from '@/lib/auth/signed-out';

export const RELIEF_GUARD_NO_STORE_MESSAGE =
  "This guard has no store on record, so relief can't be recorded. Assign the guard to a store first (Deployment), then record the relief.";
export const RELIEF_ALREADY_RECORDED_MESSAGE = 'This relief was already recorded.';
export const RELIEF_OUTCOME_UNKNOWN_MESSAGE =
  "Couldn't confirm the relief was saved. The page has been refreshed: check the relief list before trying again.";
/** Shown while the page could not be refreshed (the server is unreachable): same warning, no claim that it was. */
export const RELIEF_OUTCOME_UNKNOWN_NOT_REFRESHED_MESSAGE =
  "Couldn't confirm the relief was saved. Check the relief list once you're back online before trying again.";

export function ReliefCoverageDialog(props: {
  open: boolean;
  darEntryId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [reliefGuardId, setReliefGuardId] = useState<string | null>(null);
  const pickedGuard = useRef<string | null>(null);   // the guard whose store lookup may still land; a slower answer for an earlier pick is dropped
  // The source store is the relief guard's HOME (the open loan's store while the guard is on loan; read by getReliefGuardHome, the same value recordReliefCoverage reads again and sends; a guard with none is refused).
  const [reliefHome, setReliefHome] = useState<{ guardId: string; id: string | null; name: string | null; error?: string } | null>(null);
  const [arrived, setArrived] = useState<string>('');
  const [expected, setExpected] = useState<string>('');
  const [notes, setNotes] = useState<string>('');
  const [pending, start] = useTransition();
  const [err, setErr] = useState<string | null>(null);
  // The same relief was already filed: stay open, say so, and let "Close" hand over to onSaved (the DAR refreshes as after a save).
  const [already, setAlready] = useState(false);
  const safeRefresh = useSafeRefresh();

  useEffect(() => {
    if (!props.open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') props.onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [props.open, props.onClose]);

  if (!props.open) return null;

  const onSave = () => {
    if (!reliefGuardId || !arrived) {
      setErr('Relief guard and arrival time are required');
      return;
    }
    if (!reliefHome) return;   // the store lookup is still running: the button is disabled, this guards a stray call
    if (!reliefHome.id) {
      setErr(reliefHome.error ?? RELIEF_GUARD_NO_STORE_MESSAGE);
      return;
    }
    setErr(null);
    start(async () => {
      try {
        const res = await recordReliefCoverage({
          darEntryId: props.darEntryId,
          reliefGuardId, sourcePostId: null,
          reliefDispatchedAt: null,
          reliefExpectedAt: buildPhtTimestampFromLocal(expected),
          reliefArrivedAt: buildPhtTimestampFromLocal(arrived)!,
          reliefDepartedAt: null,
          notes: notes || null,
        });
        // The server answered; recordReliefCoverage revalidates nothing. A plain success hands the repaint to onSaved (the DAR refreshes); after a
        // returned error or an already-recorded answer (the dialog stays open, maybe closed with Escape) run a refresh an earlier rejected call left owed.
        const refreshOwed = noteServerReached();
        if (res.error) {
          setErr(res.error);
          if (refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT });
        } else if (res.alreadyRecorded) {
          setAlready(true);
          if (refreshOwed) await safeRefresh();
        } else props.onSaved();
      } catch (e) {
        if (isNextRedirect(e)) return;
        addBreadcrumbLazy('action.rejected', 'dar:relief-coverage');
        // Rejected (network drop / deploy): the write may have committed unseen, so say so and repaint the DAR once (probed first, inside the
        // transition so Record relief stays locked until it is decided). The dialog keeps what was typed; the text only says "refreshed" once it was.
        setErr(actionFailureText(e, RELIEF_OUTCOME_UNKNOWN_NOT_REFRESHED_MESSAGE));
        if (isSignedOutRejection(e)) return;
        const r = await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT });
        // signed-out-ok: the signed-out rejection returned above; this text only follows a refresh that actually ran
        if (r === 'refreshed') setErr(RELIEF_OUTCOME_UNKNOWN_MESSAGE);
      }
    });
  };

  return (
    <div
      className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center"
      onClick={props.onClose}
      // tap-ok: full-screen modal backdrop (fixed inset-0, bg-black/30) whose
      // only handler is click-outside-to-close — already far larger than
      // 44px in both axes; the dialog card inside is the real target
    >
      <div className="bg-white rounded-lg p-5 w-[520px]" onClick={e => e.stopPropagation()}>
        <h3 className="font-semibold mb-3">Record relief coverage</h3>
        {already && (
          <div role="status" className="bg-slate-100 text-slate-800 px-2 py-1 mb-2 text-sm rounded">{RELIEF_ALREADY_RECORDED_MESSAGE}</div>
        )}
        {err && <div className="bg-rose-50 text-rose-800 px-2 py-1 mb-2 text-sm rounded">{err}</div>}

        <label className="block text-sm font-medium mb-1">Relief guard</label>
        <EmployeePicker name="relief_guard" recentKey="dar-relief" placeholder="Search guard…"
          onChange={emp => {
            setReliefGuardId(emp?.id ?? null);
            pickedGuard.current = emp?.id ?? null;
            setReliefHome(null);
            setErr(null);   // a message about the previous pick (or an early save) must not outlive it
            if (!emp) return;
            const guardId = emp.id;
            void getReliefGuardHome(guardId).then(r => {
              if (pickedGuard.current !== guardId) return;
              setErr(null);
              setReliefHome('error' in r ? { guardId, id: null, name: null, error: r.error } : { guardId, id: r.id, name: r.name });
            }).catch((e) => {
              if (pickedGuard.current === guardId) setReliefHome({ guardId, id: null, name: null, error: actionFailureText(e, "Couldn't look up the guard's store. Pick the guard again.") });
            });
          }} />

        <label className="block text-sm font-medium mb-1 mt-3">Source detachment</label>
        <div className="w-full border rounded px-2 py-1.5 bg-muted text-sm" data-testid="relief-source-store">
          {!reliefGuardId ? 'Pick the relief guard first' : !reliefHome ? 'Looking up the guard\'s store…' : reliefHome.id ? (reliefHome.name ?? 'Home store') : (reliefHome.error ?? RELIEF_GUARD_NO_STORE_MESSAGE)}
        </div>

        <div className="grid grid-cols-2 gap-3 mt-3">
          <div>
            <label className="block text-sm font-medium mb-1">Expected arrival</label>
            <input type="datetime-local" className={cn('w-full border rounded px-2 py-1.5', TAP_MD)}
              value={expected} onChange={e => setExpected(e.target.value)} />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Actually arrived *</label>
            <input type="datetime-local" className={cn('w-full border rounded px-2 py-1.5', TAP_MD)}
              value={arrived} onChange={e => setArrived(e.target.value)} required />
          </div>
        </div>

        <label className="block text-sm font-medium mt-3 mb-1">Notes</label>
        <textarea className={cn('w-full border rounded px-2 py-1.5', TAP_MD)} rows={2}
          value={notes} onChange={e => setNotes(e.target.value)} />

        <div className="flex justify-end gap-2 mt-4">
          <button onClick={props.onClose} className={cn('px-3 py-1.5 rounded bg-zinc-100', TAP_MD)}>Cancel</button>
          {already ? (
            <button onClick={props.onSaved}
              className={cn('px-3 py-1.5 rounded bg-emerald-600 text-white', TAP_MD)}>
              Close
            </button>
          ) : (
            <button onClick={onSave} disabled={pending || (!!reliefGuardId && !reliefHome)}
              className={cn('px-3 py-1.5 rounded bg-emerald-600 text-white disabled:opacity-50', TAP_MD)}>
              {pending ? 'Saving…' : 'Record relief'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
