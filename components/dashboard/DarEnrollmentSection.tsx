'use client';

import { useEffect, useState, useTransition } from 'react';
import { toast } from 'sonner';
import { Switch } from '@/components/ui/switch';
import ConfirmActionDialog from '@/components/ConfirmActionDialog';
import { isNextRedirect } from '@/lib/offline/queue-handlers';
import { TAP_MD, TAP_ICON_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target';
import { cn } from '@/lib/utils';
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy';
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text';
import { isSignedOutRejection } from '@/lib/auth/signed-out';
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh';
import {
  toggleDarEnrollment,
  setDarEnrolledAt,
  setDarOwnsHoursFrom,
} from '@/app/dashboard/admin/clients/detachments/[id]/dar-enrollment-action';
import { Pencil, Check, X } from 'lucide-react';
import type { DarReadiness } from '@/lib/dar/readiness';
import { classifyHoursOwnership } from '@/lib/dar/hours-ownership';
import { formatShortDatePHT, phtDateOf } from '@/lib/datetime/pht';

/** "Sep 1 – Sep 20, 2026"; both years shown when the period spans a year boundary. */
function formatPeriod(from: string, until: string): string {
  const sameYear = from.slice(0, 4) === until.slice(0, 4)
  return `${formatShortDatePHT(from, { year: !sameYear })} – ${formatShortDatePHT(until, { year: true })}`
}

export function DarEnrollmentSection({
  detachmentId,
  initial,
  enabledAt,
  ownsHoursFrom,
  ownedToday,
  ownsHistory,
  today,
  readiness = null,
}: {
  detachmentId: string;
  initial: boolean;
  enabledAt: string | null;
  /** detachments.dar_owns_hours_from — the current (or next) DAR-owned-hours start. */
  ownsHoursFrom: string | null;
  /** Is TODAY DAR-owned? From SQL (dar_owned_dates), never derived from the column: right
   *  after Stop the column is NULL but today is still owned through a history row. */
  ownedToday: boolean;
  /** Closed periods, newest first. */
  ownsHistory: Array<{ id: number; from: string; until: string }>;
  /** Server-computed PHT today (no clock read at render). */
  today: string;
  /** Computed with the same helper the DAR dashboard uses. Null when the
   *  caller could not compute it (never blocks the toggle). */
  readiness?: DarReadiness | null;
}) {
  const [enabled, setEnabled] = useState(initial);
  const safeRefresh = useSafeRefresh();
  const [pending, start] = useTransition();
  const [err, setErr] = useState<string | null>(null);
  // The switch is local state seeded once. After a REJECTED toggle we refresh once; if the write had landed the
  // server hands down a new `initial`, which this adopts. An unchanged `initial` means the write did not land
  // and the reverted value already is the truth.
  // A new `initial` is the server's answer, so the "may already be saved" line from the rejected toggle is settled.
  // The first run (mount) clears nothing: `err` starts null.
  useEffect(() => { setEnabled(initial); setErr(null); }, [initial]);
  // The switch is controlled, so a Cancel needs no reset. `toggleNext` is the
  // value the user asked for, kept apart from `confirmOpen` so the dialog copy
  // survives the close animation and the optimistic flip below.
  const [toggleNext, setToggleNext] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  // Editable "Active since" date. Initial value comes from the loaded
  // dar_enabled_at; admin can revise to backfill the enrollment date.
  const initialDate = enabledAt ? phtDateOf(enabledAt) : ''
  const [dateValue, setDateValue] = useState(initialDate)
  const [editingDate, setEditingDate] = useState(false)
  // The section stays mounted across an enroll (stable key), so a changed `enabledAt` (the refreshed server value) is adopted here; while the date is
  // being edited the user's typed value wins (Cancel / a failed save already reset to the latest `initialDate`).
  const [seenDate, setSeenDate] = useState(initialDate)
  if (seenDate !== initialDate) {
    setSeenDate(initialDate)
    if (!editingDate) setDateValue(initialDate)
  }

  // DAR-owned hours: start / change / stop. The committed value comes from props (the action
  // revalidates the page); local state is only the edit buffer and the Stop dialog.
  const own = classifyHoursOwnership({ ownedToday, ownsHoursFrom, today })
  const canSetStart = own.kind === 'stopped' || own.kind === 'sound_offs'
  const canChangeStart = own.kind === 'starts' || own.kind === 'stopped_restart'
  // While today is still DAR-owned a new start of today would collide with the history row.
  const minStart = own.kind === 'stopped' || own.kind === 'stopped_restart' ? own.tomorrow : today
  const [ownsValue, setOwnsValue] = useState('')
  const [editingOwns, setEditingOwns] = useState(false)
  const [stopOpen, setStopOpen] = useState(false)

  const beginOwnsEdit = () => {
    setErr(null)
    setOwnsValue(ownsHoursFrom && ownsHoursFrom >= minStart ? ownsHoursFrom : minStart === today ? own.tomorrow : minStart)
    setEditingOwns(true)
  }

  const runOwnsChange = (date: string | null, done?: () => void) => {
    setErr(null)
    start(async () => {
      try {
        const res = await setDarOwnsHoursFrom(detachmentId, date)
        const owed = noteServerReached() // a no-op ok (cancel with nothing set) revalidates nothing, so it also runs an owed refresh
        if ('error' in res) {
          setErr(res.error)
          setEditingOwns(false) // nothing was saved — the row reverts to what the props say
          toast.error(res.error)
          if (owed) await safeRefresh()
        } else {
          setEditingOwns(false)
          if (owed) await safeRefresh()
          toast.success(
            date === null
              ? (own.kind === 'in_effect' ? 'DAR stopped — sound-offs fill hours from tomorrow' : 'Start date cancelled')
              : 'DAR start date saved',
          )
        }
      } catch (e) {
        if (isNextRedirect(e)) return;
        addBreadcrumbLazy('action.rejected', 'dar:owns-hours');
        // The call itself rejected (network drop, deploy, server crash). The change may have
        // landed with only the response lost, so repaint once from the server's props.
        const msg = actionFailureText(e, 'Save failed — check your connection and try again. It may already be saved.');
        setErr(msg);
        setEditingOwns(false);
        toast.error(msg);
        // Awaited inside the transition: the controls stay locked until the probe is decided.
        if (!isSignedOutRejection(e)) await safeRefresh();
      } finally {
        done?.()
      }
    })
  }

  const onSaveOwns = () => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ownsValue)) { setErr('Use YYYY-MM-DD.'); return }
    if (ownsValue < minStart) {
      setErr(minStart === today ? 'Pick today or a later date.' : 'Pick tomorrow or a later date.')
      return
    }
    runOwnsChange(ownsValue)
  }

  // A DAR with no post has nothing to encode. Only turning it ON is blocked; turning it off always works.
  const needsPost = !enabled && readiness?.activePosts === 0;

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
        const res = await toggleDarEnrollment(detachmentId, next);
        const owed = noteServerReached(); // an ok revalidates; a returned error owes the refresh an earlier rejection left
        if ('error' in res) {
          setErr(res.error);
          setEnabled(!next); // revert UI on failure
          toast.error(res.error);
          if (owed) await safeRefresh();
        } else {
          toast.success(next ? 'Detachment enrolled in DAR' : 'Detachment un-enrolled from DAR');
        }
      } catch (e) {
        if (isNextRedirect(e)) return; // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'dar:enrollment');
        const msg = actionFailureText(e, maybeDoneText('Save', 'saved'));
        setErr(msg);
        setEnabled(!next); // revert UI on failure
        toast.error(msg);
        // The change may have landed with only the response lost: repaint from the server's props.
        // Awaited inside the transition so the switch stays locked until the probe is decided.
        if (!isSignedOutRejection(e)) await safeRefresh();
      } finally {
        setConfirmOpen(false);
      }
    });
  };

  const onSaveDate = () => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) {
      setErr('Use YYYY-MM-DD.')
      return
    }
    setErr(null)
    start(async () => {
      try {
        const res = await setDarEnrolledAt(detachmentId, dateValue)
        const owed = noteServerReached() // an ok revalidates; a returned error owes the refresh an earlier rejection left
        if ('error' in res) {
          setErr(res.error)
          setDateValue(initialDate)
          if (owed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        } else {
          setEditingDate(false)
        }
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'dar:enrolled-at')
        setErr(actionFailureText(e, maybeDoneText('Save', 'saved')))
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      }
    })
  }

  return (
    <section id="dar-enrollment" className="scroll-mt-20 rounded-xl border border-gray-200 bg-white p-4">
      <header className="flex items-start justify-between gap-3">
        <div className="flex-1 min-w-0">
          <h3 className="font-semibold">DAR Enrollment</h3>
          <p className="text-xs text-gray-500">The switch saves immediately; a changed date saves when you press its Save (tick) button.</p>
          {enabled ? (
            <>
            <div className="mt-0.5 text-sm text-zinc-600 flex items-center gap-2 flex-wrap">
              <span>Active since</span>
              {editingDate ? (
                <span className="inline-flex items-center gap-1">
                  <input
                    type="date"
                    value={dateValue}
                    onChange={(e) => setDateValue(e.target.value)}
                    disabled={pending}
                    className={cn(TAP_MD, "rounded border border-zinc-300 px-2 py-0.5 text-base md:text-sm")}
                  />
                  <button
                    type="button"
                    onClick={onSaveDate}
                    disabled={pending}
                    className={cn(TAP_ICON_MD, "inline-flex items-center justify-center h-6 w-6 rounded text-emerald-700 hover:bg-emerald-50")}
                    title="Save"
                  >
                    <Check className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => { setEditingDate(false); setDateValue(initialDate); setErr(null) }}
                    disabled={pending}
                    className={cn(TAP_ICON_MD, "inline-flex items-center justify-center h-6 w-6 rounded text-zinc-500 hover:bg-zinc-100")}
                    title="Cancel"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5">
                  <span className="font-medium text-zinc-900">{dateValue || '—'}</span>
                  <button
                    type="button"
                    onClick={() => setEditingDate(true)}
                    className={cn(TAP_ICON_MD, "inline-flex items-center justify-center h-5 w-5 rounded text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100")}
                    title="Edit enrollment date"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                </span>
              )}
            </div>
            <div className="mt-1 text-sm text-zinc-600 flex items-center gap-2 flex-wrap">
              <span>DAR hours</span>
              {editingOwns ? (
                <span className="inline-flex items-center gap-1">
                  <input
                    type="date"
                    aria-label="DAR hours start date"
                    value={ownsValue}
                    min={minStart}
                    onChange={(e) => setOwnsValue(e.target.value)}
                    disabled={pending}
                    className={cn(TAP_MD, "rounded border border-zinc-300 px-2 py-0.5 text-base md:text-sm")}
                  />
                  <button
                    type="button"
                    onClick={onSaveOwns}
                    disabled={pending}
                    className={cn(TAP_ICON_MD, "inline-flex items-center justify-center h-6 w-6 rounded text-emerald-700 hover:bg-emerald-50")}
                    title="Save start date"
                    aria-label="Save start date"
                  >
                    <Check className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => { setEditingOwns(false); setErr(null) }}
                    disabled={pending}
                    className={cn(TAP_ICON_MD, "inline-flex items-center justify-center h-6 w-6 rounded text-zinc-500 hover:bg-zinc-100")}
                    title="Discard changes"
                    aria-label="Discard changes"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </span>
              ) : (
                <>
                  <span className="font-medium text-zinc-900">{own.label}</span>
                  {own.kind === 'in_effect' && (
                    <button
                      type="button"
                      onClick={() => { setErr(null); setStopOpen(true) }}
                      disabled={pending}
                      className={cn(TAP_MD, "inline-flex items-center rounded border border-zinc-300 px-2 py-0.5 text-xs text-zinc-700 hover:bg-zinc-100")}
                    >
                      Stop
                    </button>
                  )}
                  {canSetStart && (
                    <button
                      type="button"
                      onClick={beginOwnsEdit}
                      disabled={pending}
                      className={cn(TAP_MD, "inline-flex items-center rounded border border-zinc-300 px-2 py-0.5 text-xs text-zinc-700 hover:bg-zinc-100")}
                    >
                      Set start date
                    </button>
                  )}
                  {canChangeStart && (
                    <>
                      <button
                        type="button"
                        onClick={beginOwnsEdit}
                        disabled={pending}
                        className={cn(TAP_MD, "inline-flex items-center rounded border border-zinc-300 px-2 py-0.5 text-xs text-zinc-700 hover:bg-zinc-100")}
                      >
                        Change
                      </button>
                      <button
                        type="button"
                        onClick={() => runOwnsChange(null)}
                        disabled={pending}
                        className={cn(TAP_MD, "inline-flex items-center rounded border border-zinc-300 px-2 py-0.5 text-xs text-zinc-700 hover:bg-zinc-100")}
                      >
                        Cancel start
                      </button>
                    </>
                  )}
                </>
              )}
            </div>
            <p className="mt-1 text-xs text-zinc-500">
              From this date, only the DAR fills payroll hours here; sound-offs become evidence and suggestions.
            </p>
              {readiness && (
                <p className="mt-1 text-xs text-zinc-600">
                  <span className={readiness.activePosts === 0 ? 'font-medium text-rose-700' : ''}>
                    {readiness.activePosts} active {readiness.activePosts === 1 ? 'post' : 'posts'}
                  </span>
                  {' · '}
                  <span
                    className={
                      readiness.canOpen + readiness.coverageCanOpen === 0 ? 'font-medium text-rose-700' : ''
                    }
                  >
                    {readiness.canOpen} of {readiness.assigned} assigned can open
                    {readiness.coverageCanOpen > 0 && ` (+${readiness.coverageCanOpen} covering)`}
                  </span>
                  {' · '}
                  <span className={readiness.missingDutyWindows ? 'font-medium text-amber-700' : ''}>
                    {readiness.missingDutyWindows ? 'duty times NOT set' : 'duty times set'}
                  </span>
                </p>
              )}
            </>
          ) : (
            <p className="text-sm text-zinc-600 mt-0.5">
              Not enrolled — excluded from DAR compliance metrics.
            </p>
          )}
          {needsPost && (
            <p id="dar-enrollment-needs-post" className="mt-1 text-sm font-medium text-warning-fg">
              Add at least one active post before you turn DAR on.
            </p>
          )}
          {!enabled && ownedToday && (
            <p className="mt-1 text-sm text-zinc-600">Today's hours still come from the DAR.</p>
          )}
          {ownsHistory.length > 0 && (
            <div className="mt-1 text-xs text-zinc-500">
              {ownsHistory.map((h) => (
                <p key={h.id}>
                  Earlier: {formatPeriod(h.from, h.until)}
                </p>
              ))}
            </div>
          )}
        </div>
        {/* Same shape, same measurement as ArrivalSoundoffSection — and the
            same reason it is a call-site decision: the Pencil button in the
            left column is 14px away vertically but nowhere near it
            horizontally, which is exactly the kind of fact the primitive
            cannot know. 32x19 -> 44x45, no overhang past the card. */}
        <Switch
          className={TAP_SLOP_FIXED_MD}
          checked={enabled}
          onCheckedChange={onToggle}
          disabled={pending || needsPost}
          aria-describedby={needsPost ? 'dar-enrollment-needs-post' : undefined}
        />
      </header>
      {err && <p className="text-sm text-rose-700 mt-2">{err}</p>}
      {enabled && editingDate && (
        <p className="text-xs text-zinc-500 mt-2">
          Editing the date back-dates the start of DAR compliance counting.
          Days before this date are excluded from <code>completion %</code>.
        </p>
      )}
      <ConfirmActionDialog
        open={stopOpen}
        onOpenChange={setStopOpen}
        title="Stop DAR-owned hours?"
        description="From tomorrow, sound-offs fill payroll hours here again. Days up to today keep their DAR hours."
        confirmLabel="Stop"
        pendingLabel="Stopping…"
        pending={pending}
        onConfirm={() => runOwnsChange(null, () => setStopOpen(false))}
      />
      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={toggleNext ? 'Enroll this detachment in DAR?' : 'Un-enroll?'}
        description={
          toggleNext
            ? 'Supervisors will be able to file DAR. Compliance metrics will start counting this detachment from today. From today, only the DAR fills payroll hours here — sound-offs become evidence and suggestions. Stopping takes effect from tomorrow, so today cannot be switched back.'
            : 'DAR submissions for this detachment will stop counting toward compliance metrics. Days already recorded by the DAR keep their hours.'
        }
        confirmLabel={toggleNext ? 'Enroll' : 'Un-enroll'}
        pendingLabel={toggleNext ? 'Enrolling…' : 'Un-enrolling…'}
        pending={pending}
        onConfirm={runToggle}
      />
    </section>
  );
}
