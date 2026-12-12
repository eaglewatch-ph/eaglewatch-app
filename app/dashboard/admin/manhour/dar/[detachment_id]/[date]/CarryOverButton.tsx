'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { Button } from '@/components/ui/button';
import ConfirmActionDialog from '@/components/ConfirmActionDialog';
import { isNextRedirect } from '@/lib/offline/queue-handlers';
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy';
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text';
import { carryOverFromYesterday } from './carry-over-action';
import { TAP_MD } from '@/lib/ui/tap-target';
import { isSignedOutRejection } from '@/lib/auth/signed-out';

export function CarryOverButton({
  detachmentId,
  workDate,
}: { detachmentId: string; workDate: string }) {
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  // Set on success and never cleared: the page reloads 1.2 s later, and until then the trigger
  // must stay locked (the transition ends first, so `pending` alone re-enables it for that window).
  const [reloading, setReloading] = useState(false);
  // Set when the call itself rejected (the copy may have landed unseen): offers a manual reload to check.
  const [uncertain, setUncertain] = useState(false);
  // One pending reload at a time, and it dies with the component (an orphaned one reloads whatever page the user moved to — in Vitest, fires after jsdom is gone).
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (reloadTimer.current) clearTimeout(reloadTimer.current); }, []);

  const run = () => {
    // Outside the transition on purpose: React holds an update made inside an async transition until the whole
    // action ends, while the setMsg below (after the await) renders urgently — a stale "Reload to check" would
    // linger through the retry and sit next to "✓ Copied". Cleared here, it goes the moment the retry starts.
    setUncertain(false);
    start(async () => {
      try {
        const res = await carryOverFromYesterday(detachmentId, workDate);
        setMsg('ok' in res ? `✓ Copied ${res.count} rows` : `Error: ${res.error}`);
        // The ONE intentional full reload (no sonner toast — it would die with the page):
        // DARForm seeds its rows from props once (useState(props.roster)), so a
        // a refresh cannot show the copied drafts, and a later Save would overwrite
        // them with the stale rows. The inline message above is the feedback.
        if ('ok' in res) {
          setReloading(true);
          if (reloadTimer.current) clearTimeout(reloadTimer.current);
          reloadTimer.current = setTimeout(() => { reloadTimer.current = null; location.reload(); }, 1200);
        }
      } catch (e) {
        if (isNextRedirect(e)) return;
        addBreadcrumbLazy('action.rejected', 'dar:carry-over');
        // The call itself rejected (network drop, deploy): the copy may already be done. DARForm seeds its rows from
        // props once, so a refresh cannot show them (see above) — reloading is the only way to see the truth,
        // and it would drop unsaved edits, so it is the user's call: offer it instead of doing it for them.
        setMsg(actionFailureText(e, maybeDoneText('Copy', 'copied')));
        // Signed out: nothing landed, and the offered reload would be redirected to /login — so no "Reload to check".
        setUncertain(!isSignedOutRejection(e));
      } finally {
        setOpen(false);
      }
    });
  };

  return (
    <div className="flex items-center gap-2">
      <Button type="button" variant="outline" size="sm" disabled={pending || reloading} onClick={() => setOpen(true)} className={TAP_MD}>
        {pending ? 'Copying…' : 'Copy from yesterday'}
      </Button>
      {msg && <span className={`text-xs ${msg.startsWith('✓') ? 'text-emerald-700' : 'text-rose-700'}`}>{msg}</span>}
      {uncertain && (
        <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => location.reload()}
          title="Reloads the page — unsaved changes on this page will be lost.">
          Reload to check (unsaved changes are lost)
        </Button>
      )}
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title="Copy yesterday's submitted DAR into today's drafts?"
        description="Active movements + approved requests will override per-row."
        confirmLabel="Copy"
        pendingLabel="Copying…"
        pending={pending}
        onConfirm={run}
      />
    </div>
  );
}
