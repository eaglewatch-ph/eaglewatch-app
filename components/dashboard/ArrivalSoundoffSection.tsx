'use client';

import { useEffect, useState, useTransition } from 'react';
import { toast } from 'sonner';
import { Switch } from '@/components/ui/switch';
import ConfirmActionDialog from '@/components/ConfirmActionDialog';
import { isNextRedirect } from '@/lib/offline/queue-handlers';
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy';
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text';
import { isSignedOutRejection } from '@/lib/auth/signed-out';
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh';
import { TAP_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target';
import { cn } from '@/lib/utils';
import {
  toggleArrivalSoundoffEnrollment,
  saveArrivalSoundoffWindows,
} from '@/app/dashboard/admin/clients/detachments/[id]/arrival-soundoff-action';

export function ArrivalSoundoffSection({
  detachmentId,
  initial,
  globallyEnabled,
  initialGrace,
  initialReminder,
  defaultGrace,
  defaultReminder,
  initialTier1,
  initialTier2,
  defaultTier1,
  defaultTier2,
}: {
  detachmentId: string;
  initial: boolean;
  /** Whether ARRIVAL_SOUNDOFF_ENABLED is on system-wide. When false, enabling
   *  here is staged but inert until the global kill-switch is flipped on. */
  globallyEnabled: boolean;
  /** Per-detachment grace override in minutes; null = inherit the global. */
  initialGrace: number | null;
  /** Per-detachment reminder override in minutes; null = inherit the global. */
  initialReminder: number | null;
  /** Resolved global defaults — shown as input placeholders when blank. */
  defaultGrace: number;
  defaultReminder: number;
  /** Per-detachment supervisor escalation override in minutes; null = inherit the global. */
  initialTier1: number | null;
  /** Per-detachment deployment-manager escalation override in minutes; null = inherit the global. */
  initialTier2: number | null;
  /** Resolved global defaults — shown as input placeholders when blank. */
  defaultTier1: number;
  defaultTier2: number;
}) {
  const safeRefresh = useSafeRefresh();
  const [enabled, setEnabled] = useState(initial);
  const [pending, start] = useTransition();
  const [err, setErr] = useState<string | null>(null);
  // The switch is local state seeded once. After a REJECTED toggle we refresh once; if the write had landed the
  // server hands down a new `initial`, which this adopts. An unchanged `initial` means the write did not land
  // and the reverted value already is the truth.
  // A new `initial` is the server's answer, so the "may already be …" line from the rejected toggle is settled.
  // The first run (mount) clears nothing: `err` starts null.
  useEffect(() => { setEnabled(initial); setErr(null); }, [initial]);
  // The switch is controlled, so a Cancel needs no reset. `toggleNext` is the
  // value the user asked for, kept apart from `confirmOpen` so the dialog copy
  // survives the close animation and the optimistic flip below.
  const [toggleNext, setToggleNext] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  const [grace, setGrace] = useState(initialGrace?.toString() ?? '');
  const [reminder, setReminder] = useState(initialReminder?.toString() ?? '');
  const [tier1, setTier1] = useState(initialTier1?.toString() ?? '');
  const [tier2, setTier2] = useState(initialTier2?.toString() ?? '');
  const [savingWindows, startSaveWindows] = useTransition();
  const [windowsErr, setWindowsErr] = useState<string | null>(null);
  const [windowsSaved, setWindowsSaved] = useState(false);

  const onSaveWindows = () => {
    setWindowsErr(null);
    setWindowsSaved(false);
    const g = grace.trim() === '' ? null : parseInt(grace, 10);
    const r = reminder.trim() === '' ? null : parseInt(reminder, 10);
    const t1 = tier1.trim() === '' ? null : parseInt(tier1, 10);
    const t2 = tier2.trim() === '' ? null : parseInt(tier2, 10);
    startSaveWindows(async () => {
      try {
        const res = await saveArrivalSoundoffWindows(detachmentId, g, r, t1, t2);
        // The action revalidates on ok; a returned error revalidates nothing, so an owed refresh from an earlier rejected save runs here.
        const owed = noteServerReached();
        if ('error' in res) {
          setWindowsErr(res.error);
          if (owed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT });
        } else {
          setWindowsSaved(true);
        }
      } catch (e) {
        if (isNextRedirect(e)) return; // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'arrival-soundoff:windows');
        // The save may have landed with only the reply lost: fixed text, one probed refresh (the inputs keep what was typed).
        setWindowsErr(actionFailureText(e, maybeDoneText('Save', 'saved')));
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT });
      }
    });
  };

  const onToggle = (next: boolean) => {
    setToggleNext(next);
    setConfirmOpen(true);
  };

  const runToggle = () => {
    const next = toggleNext;
    setErr(null);
    setEnabled(next);
    start(async () => {
      try {
        const res = await toggleArrivalSoundoffEnrollment(detachmentId, next);
        const owed = noteServerReached(); // an ok revalidates; a returned error owes the refresh an earlier rejection left
        if ('error' in res) {
          setErr(res.error);
          setEnabled(!next); // revert UI on failure
          toast.error(res.error);
          if (owed) await safeRefresh();
        } else {
          toast.success(next ? 'Arrival Sound-off enabled' : 'Arrival Sound-off disabled');
        }
      } catch (e) {
        if (isNextRedirect(e)) return; // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'arrival-soundoff:toggle');
        // The call rejected, so the write may have landed. The requested value is never shown as confirmed:
        // revert to the last confirmed value, then refresh once so a committed write arrives as a new `initial`.
        const msg = actionFailureText(e, maybeDoneText(next ? 'Enable' : 'Disable', next ? 'enabled' : 'disabled'));
        setErr(msg);
        setEnabled(!next); // revert UI on failure
        toast.error(msg);
        // Awaited inside the transition: the switch stays locked until the probe is decided.
        if (!isSignedOutRejection(e)) await safeRefresh();
      } finally {
        setConfirmOpen(false);
      }
    });
  };

  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4">
      <header className="flex items-start justify-between gap-3">
        <div className="flex-1 min-w-0">
          <h3 className="font-semibold">Arrival Sound-off</h3>
          <p className="text-xs text-gray-500">The switch saves immediately; the times save when you press Save windows.</p>
          {enabled ? (
            <p className="text-sm text-zinc-600 mt-0.5">
              Enabled — guards given a new Assignment Order must confirm arrival;
              overdue arrivals alert the supervisor(s) first, then officers, then the deployment manager.
            </p>
          ) : (
            <p className="text-sm text-zinc-600 mt-0.5">
              Disabled — no arrival obligations are derived for this detachment.
            </p>
          )}
        </div>
        {/* An 18.4px pill, and the only control on this card a phone reaches
            first. The slop is safe HERE and the reason is a property of this
            layout, not of Switch: the header pins it top-right with
            `items-start`, the section has no onClick, and the nearest other
            control (the Grace input) is a tall paragraph away. Measured in
            WebKit at 390px: hit area 32x19 -> 44x45, sitting 3.5px INSIDE the
            card's top edge, and the Grace input stays reachable. */}
        <Switch
          className={TAP_SLOP_FIXED_MD}
          checked={enabled}
          onCheckedChange={onToggle}
          disabled={pending}
        />
      </header>
      {err && <p className="text-sm text-rose-700 mt-2">{err}</p>}
      {enabled && (
        <div className="mt-3 grid grid-cols-2 gap-3">
          <label className="text-sm">
            <span className="block text-zinc-600 mb-1">Grace (min)</span>
            <input
              type="number"
              min={0}
              max={1440}
              value={grace}
              onChange={(e) => {
                setGrace(e.target.value);
                setWindowsSaved(false);
              }}
              placeholder={String(defaultGrace)}
              className={cn(TAP_MD, "w-full border border-gray-300 rounded px-2 py-1")}
            />
          </label>
          <label className="text-sm">
            <span className="block text-zinc-600 mb-1">Reminder (min)</span>
            <input
              type="number"
              min={0}
              max={240}
              value={reminder}
              onChange={(e) => {
                setReminder(e.target.value);
                setWindowsSaved(false);
              }}
              placeholder={String(defaultReminder)}
              className={cn(TAP_MD, "w-full border border-gray-300 rounded px-2 py-1")}
            />
          </label>
          <label className="text-sm">
            <span className="block text-zinc-600 mb-1">Deployment-officer escalation (min after overdue)</span>
            <input
              type="number"
              min={1}
              max={10080}
              value={tier1}
              onChange={(e) => {
                setTier1(e.target.value);
                setWindowsSaved(false);
              }}
              placeholder={String(defaultTier1)}
              className={cn(TAP_MD, "w-full border border-gray-300 rounded px-2 py-1")}
            />
          </label>
          <label className="text-sm">
            <span className="block text-zinc-600 mb-1">Deployment-manager escalation (min after overdue)</span>
            <input
              type="number"
              min={1}
              max={10080}
              value={tier2}
              onChange={(e) => {
                setTier2(e.target.value);
                setWindowsSaved(false);
              }}
              placeholder={String(defaultTier2)}
              className={cn(TAP_MD, "w-full border border-gray-300 rounded px-2 py-1")}
            />
          </label>
          <p className="col-span-2 text-xs text-zinc-500">
            Supervisors are alerted immediately when an arrival goes overdue.
          </p>
          <div className="col-span-2 flex items-center gap-2">
            <button
              type="button"
              disabled={savingWindows}
              onClick={onSaveWindows}
              className={cn(TAP_MD, "rounded bg-slate-800 px-3 py-1 text-xs font-medium text-white disabled:opacity-50")}
            >
              {savingWindows ? 'Saving…' : 'Save windows'}
            </button>
            <span className="text-xs text-zinc-500">Blank = use the company default.</span>
            {windowsSaved && <span className="text-xs text-emerald-700">Saved.</span>}
          </div>
          {windowsErr && <p className="col-span-2 text-sm text-rose-700">{windowsErr}</p>}
        </div>
      )}
      {enabled && !globallyEnabled && (
        <p className="text-xs text-amber-700 mt-2">
          Arrival Sound-off is currently turned off system-wide. This detachment is
          staged and will start generating arrival obligations once the feature is
          enabled globally.
        </p>
      )}
      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={
          toggleNext
            ? 'Enable Arrival Sound-off for this detachment?'
            : 'Disable Arrival Sound-off?'
        }
        description={
          toggleNext
            ? 'New Assignment Orders will get an arrival obligation, and overdue arrivals will alert the supervisor(s) immediately, then the deployment officers, then the deployment manager.'
            : 'New Assignment Orders will stop generating arrival obligations for this detachment.'
        }
        confirmLabel={toggleNext ? 'Enable' : 'Disable'}
        pendingLabel={toggleNext ? 'Enabling…' : 'Disabling…'}
        pending={pending}
        onConfirm={runToggle}
      />
    </section>
  );
}
