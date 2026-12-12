'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { toast } from 'sonner';
import ConfirmActionDialog from '@/components/ConfirmActionDialog';
import { isNextRedirect } from '@/lib/offline/queue-handlers';
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy';
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text';
import { isSignedOutRejection } from '@/lib/auth/signed-out';
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh';
import { grantCoverage, revokeCoverage } from
  '@/app/dashboard/admin/clients/detachments/[id]/dar-coverage-actions';
// EmployeePicker is a DEFAULT export with `name` + `defaultValue` + `onChange`.
// onChange callback receives the full EmployeeSearchResult or null (not just an id).
import EmployeePicker from '@/components/pickers/EmployeePicker';
import { formatTenure } from '@/lib/tenure';
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

type Supervisor = {
  id: string;
  employee_id: string;
  employee_name: string;
  position?: string | null;
  status?: string | null;
  start_date?: string | null;
};

type Coverage = {
  id: string;
  covering_employee_id: string;
  covering_employee_name: string;
  covering_from: string;
  covering_until: string;
  reason: string | null;
};

export function DarCoverageSection({
  detachmentId,
  supervisors,
  activeCoverage,
  today,
}: {
  detachmentId: string;
  supervisors: Supervisor[];
  activeCoverage: Coverage[];
  // Server-computed (todayPHT()) — never derive from todayPHT() here, or the
  // server HTML and the device clock can disagree and fail hydration.
  today: string;
}) {
  const safeRefresh = useSafeRefresh();
  // grantCoverage is a plain insert: after a rejected grant the form stays open, and a retry before the list is re-read could insert a
  // second row if the first landed. 'owed' = rejected and not re-read yet; 'dispatched' = the re-read ran; cleared when the refreshed
  // `activeCoverage` prop arrives. While set, Grant re-reads instead of inserting.
  const rereadGuard = useRef<'none' | 'owed' | 'dispatched'>('none');
  useEffect(() => { if (rereadGuard.current === 'dispatched') rereadGuard.current = 'none'; }, [activeCoverage]);
  const [showGrantForm, setShowGrantForm] = useState(false);
  const [pending, start] = useTransition();
  const [err, setErr] = useState<string | null>(null);
  // The row being revoked lives in its own state (captured at click time) and the
  // dialog's visibility in a separate boolean, so the copy survives the close
  // animation and a re-render of the list underneath it.
  const [revokeTarget, setRevokeTarget] = useState<Coverage | null>(null);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [form, setForm] = useState({ employeeId: '', from: '', until: '', reason: '' });

  const onGrant = () => {
    if (!form.employeeId || !form.from || !form.until) return;
    setErr(null);
    start(async () => {
      if (rereadGuard.current !== 'none') {
        // An earlier grant was rejected: re-read the list before another insert (it may already be there).
        setErr('Checking the latest list first — if the grant is not listed, press Grant again.');
        await safeRefresh({
          message: UNSAVED_EDITS_TOAST_TEXT,
          onRefreshed: () => { rereadGuard.current = 'dispatched'; },
        });
        return;
      }
      try {
        const res = await grantCoverage({
          detachmentId,
          coveringEmployeeId: form.employeeId,
          from: form.from,
          until: form.until,
          reason: form.reason || null,
        });
        const owed = noteServerReached(); // an ok revalidates; a returned error owes the refresh an earlier rejection left
        if ('error' in res) {
          setErr(res.error);
          if (owed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT });
        } else {
          setShowGrantForm(false);
          setForm({ employeeId: '', from: '', until: '', reason: '' });
        }
      } catch (e) {
        if (isNextRedirect(e)) return; // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'dar-coverage:grant');
        setErr(actionFailureText(e, maybeDoneText('Grant', 'granted')));
        // A signed-out rejection wrote nothing and a re-read would redirect to /login: no owed re-read, no refresh.
        if (!isSignedOutRejection(e)) {
          rereadGuard.current = 'owed';
          await safeRefresh({
            message: UNSAVED_EDITS_TOAST_TEXT,
            onRefreshed: () => { rereadGuard.current = 'dispatched'; },
          });
        }
      }
    });
  };

  const onRevoke = (c: Coverage) => {
    setRevokeTarget(c);
    setRevokeOpen(true);
  };

  const runRevoke = () => {
    const id = revokeTarget?.id;
    if (!id) return;
    setErr(null);
    start(async () => {
      try {
        const res = await revokeCoverage(id, detachmentId);
        const owed = noteServerReached();
        if ('error' in res) {
          setErr(res.error);
          toast.error(res.error);
          if (owed) await safeRefresh();
        } else {
          toast.success('Coverage revoked'); // the action revalidates the page — the success path needs no router.refresh()
        }
      } catch (e) {
        // requireAdmin() inside the action can throw
        if (isNextRedirect(e)) return; // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'dar-coverage:revoke');
        // The call rejected, so the revoke may have landed (and the action's own revalidate never reached us):
        // the list renders from props, so one refresh shows the truth.
        const msg = actionFailureText(e, maybeDoneText('Revoke', 'revoked'));
        setErr(msg);
        toast.error(msg);
        if (!isSignedOutRejection(e)) await safeRefresh();
      } finally {
        setRevokeOpen(false);
      }
    });
  };

  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4">
      <header className="mb-3">
        <h3 className="font-semibold">DAR Coverage</h3>
        <p className="text-xs text-gray-500">Saves immediately.</p>
        <p className="text-sm text-zinc-600">
          Cross-detachment supervisor delegation for DAR filing when regular supervisors are unavailable.
        </p>
      </header>

      <div className="mb-4">
        <h4 className="text-sm font-semibold text-zinc-700 mb-1.5">
          Primary supervisors ({supervisors.length})
        </h4>
        {supervisors.length === 0 ? (
          <p className="text-sm text-rose-700">⚠ No active supervisors — cannot file DAR without coverage or admin.</p>
        ) : (
          <ul className="text-sm space-y-1">
            {supervisors.map(s => (
              <li key={s.id}>
                • {s.employee_name} {s.position && <span className="text-zinc-500">— {s.position}</span>}
                {s.start_date && (() => {
                  const t = formatTenure(s.start_date, today)
                  return <span className="text-zinc-400"> · since {s.start_date}{t ? ` (${t})` : ''}</span>
                })()}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="mb-3">
        <h4 className="text-sm font-semibold text-zinc-700 mb-1.5">
          Active coverage ({activeCoverage.length})
        </h4>
        {activeCoverage.length === 0 ? (
          <p className="text-sm text-zinc-500">None active.</p>
        ) : (
          <ul className="text-sm space-y-1">
            {activeCoverage.map(c => (
              <li key={c.id} className="flex justify-between items-start gap-2">
                <span>
                  • {c.covering_employee_name} — {c.covering_from} to {c.covering_until}
                  {c.reason && <span className="text-zinc-500"> · &ldquo;{c.reason}&rdquo;</span>}
                </span>
                <button
                  type="button"
                  onClick={() => onRevoke(c)}
                  disabled={pending}
                  className={cn('text-xs underline text-rose-700', TAP_MD)}
                >
                  Revoke
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {!showGrantForm ? (
        <button
          type="button"
          onClick={() => setShowGrantForm(true)}
          className={cn('text-sm bg-zinc-900 text-white px-3 py-1.5 rounded', TAP_MD)}
        >
          + Grant temporary coverage
        </button>
      ) : (
        <div className="rounded border border-gray-200 bg-gray-50 p-3 space-y-2">
          <EmployeePicker
            name="covering_employee_id"
            recentKey="dar-covering"
            defaultValue={form.employeeId}
            onChange={(emp) => setForm({ ...form, employeeId: emp?.id ?? '' })}
            placeholder="Select covering supervisor…"
          />
          <div className="flex gap-2">
            <input type="date" value={form.from}
              onChange={(e) => setForm({ ...form, from: e.target.value })}
              className={cn('border border-gray-300 rounded px-2 py-1 text-base md:text-sm', TAP_MD)} />
            <input type="date" value={form.until}
              onChange={(e) => setForm({ ...form, until: e.target.value })}
              className={cn('border border-gray-300 rounded px-2 py-1 text-base md:text-sm', TAP_MD)} />
          </div>
          <input type="text" placeholder="Reason (e.g., Covering Reyes' VL)"
            value={form.reason}
            onChange={(e) => setForm({ ...form, reason: e.target.value })}
            className={cn('border border-gray-300 rounded px-2 py-1 text-base md:text-sm w-full', TAP_MD)} />
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onGrant}
              disabled={pending || !form.employeeId || !form.from || !form.until}
              className={cn('text-sm bg-emerald-600 text-white px-3 py-1 rounded disabled:opacity-40', TAP_MD)}>
              Grant
            </button>
            <button
              type="button"
              onClick={() => setShowGrantForm(false)}
              className={cn('text-sm bg-zinc-100 px-3 py-1 rounded', TAP_MD)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {err && <p className="text-sm text-rose-700 mt-2">{err}</p>}

      <ConfirmActionDialog
        open={revokeOpen}
        onOpenChange={setRevokeOpen}
        title="Revoke this coverage?"
        description={`${revokeTarget?.covering_employee_name ?? 'The covering supervisor'} will stop covering this detachment's DAR.`}
        confirmLabel="Revoke"
        pendingLabel="Revoking…"
        pending={pending}
        onConfirm={runRevoke}
      />
    </section>
  );
}
