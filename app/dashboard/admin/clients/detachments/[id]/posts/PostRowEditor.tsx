'use client';
import { useState, useTransition } from 'react';
import { toast } from 'sonner';
import ConfirmActionDialog from '@/components/ConfirmActionDialog';
import { isNextRedirect } from '@/lib/offline/queue-handlers';
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy';
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text';
import { updateDetachmentPost, deactivateDetachmentPost, moveDetachmentPost } from './actions';
import { DaysActivePopover } from '@/components/ui/DaysActivePopover';
import { TAP_ICON_MD, TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target';
import { cn } from '@/lib/utils';
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh';
import { isSignedOutRejection } from '@/lib/auth/signed-out';

type Post = {
  id: string; post_code: string; post_name: string; display_order: number;
  shift_filter: 'DS' | 'NS' | 'BOTH'; command_role: 'dc' | 'adc' | null;
  days_active: string[]; post_type: 'permanent' | 'temporary';
  is_active: boolean; updated_at: string;
  area_id: string | null;
  ds_start: string | null; ds_end: string | null;
  ns_start: string | null; ns_end: string | null;
};

export function PostRowEditor({ post, isFirst, isLast }: { post: Post; isFirst: boolean; isLast: boolean }) {
  const safeRefresh = useSafeRefresh();
  const [edit, setEdit] = useState(post);
  const [pending, start] = useTransition();
  // `pending` above is shared by Save and Move; the confirm dialog gets its own transition + open flag.
  const [deactivateOpen, setDeactivateOpen] = useState(false);
  const [deactivating, startDeactivate] = useTransition();
  const busy = pending || deactivating;
  const [err, setErr] = useState<string | null>(null);

  // Compare ONLY editable fields. Whole-object JSON.stringify drifts forever
  // after the first save because `updated_at` advances on `post` but not on
  // local `edit` state, leaving Save permanently enabled.
  const dirty =
    edit.post_code     !== post.post_code     ||
    edit.post_name     !== post.post_name     ||
    edit.shift_filter  !== post.shift_filter  ||
    edit.command_role  !== post.command_role  ||
    edit.post_type     !== post.post_type     ||
    JSON.stringify([...edit.days_active].sort()) !== JSON.stringify([...post.days_active].sort());

  const onSave = () => {
    setErr(null)
    start(async () => {
      try {
        const patch = {
          post_code: edit.post_code,
          post_name: edit.post_name,
          shift_filter: edit.shift_filter,
          command_role: edit.command_role,
          days_active: edit.days_active,
          post_type: edit.post_type,
        };
        const res = await updateDetachmentPost(post.id, patch, post.updated_at);
        // The server answered: an ok revalidates the posts page, a returned error does not, so a refresh owed by an earlier rejected call (it may have
        // landed) runs after the error. Awaited inside the transition (`busy` locks the row); the edited fields stay on screen.
        const refreshOwed = noteServerReached();
        if (res.error) { setErr(res.error); if (refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT }); }
      } catch (e) {
        if (isNextRedirect(e)) return; // navigating away — no message
        addBreadcrumbLazy('action.rejected', 'detachments:update-post');
        // The server action reports its own failures as { error }, so a REJECTION is the call itself (network drop, deploy): the save may have
        // landed. Keep the typed edits (local state), show the fixed sentence, and refresh once so the row follows the server if it did.
        setErr(actionFailureText(e, maybeDoneText('Save', 'saved')));
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT });
      }
    });
  };

  const runDeactivate = () => {
    setErr(null);
    startDeactivate(async () => {
      try {
        // Revalidates the posts page, so the parent re-renders with fresh props (no router.refresh() on success; a rejected call re-reads once in the catch).
        const res = await deactivateDetachmentPost(post.id, post.updated_at);
        const refreshOwed = noteServerReached(); // as in onSave: a returned error owes the refresh of an earlier rejection
        if (res.error) { setErr(res.error); toast.error(res.error); if (refreshOwed) await safeRefresh(); return; }
        toast.success('Post deactivated');
      } catch (e) {
        if (isNextRedirect(e)) return; // navigating away — no toast
        addBreadcrumbLazy('action.rejected', 'detachments:deactivate-post');
        // The server action reports its own failures as { error } (thrownFailure), so a REJECTION is the call itself
        // (network drop, deploy): the deactivation may have landed. Refresh once — the posts list comes from the
        // page's props, so the row drops out if it did and stays if not. Awaited inside the transition so the dialog's lock holds until it settles.
        const msg = actionFailureText(e, maybeDoneText('Deactivate', 'deactivated'));
        setErr(msg);
        toast.error(msg);
        if (!isSignedOutRejection(e)) await safeRefresh();
      } finally {
        setDeactivateOpen(false);
      }
    });
  };

  const onMove = (direction: 'up'|'down') => {
    setErr(null)
    start(async () => {
      try {
        const res = await moveDetachmentPost(post.id, direction);
        const refreshOwed = noteServerReached(); // as in onSave
        if (res.error) { setErr(res.error); if (refreshOwed) await safeRefresh(); }
      } catch (e) {
        if (isNextRedirect(e)) return; // navigating away — no message
        addBreadcrumbLazy('action.rejected', 'detachments:move-post');
        // A rejected move may have landed: one refresh repaints the order from the server.
        setErr(actionFailureText(e, maybeDoneText('Move', 'moved')));
        if (!isSignedOutRejection(e)) await safeRefresh();
      }
    });
  };

  const cmdRoleLocked = edit.command_role !== null;

  return (
    <tr className="border-t hover:bg-zinc-50">
      <td className="px-2 py-1">
        <div className="flex flex-col">
          <button type="button" onClick={() => onMove('up')} disabled={busy || isFirst}
            aria-label="Move up"
            className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center text-xs text-zinc-500 hover:text-zinc-900 disabled:opacity-30 disabled:cursor-not-allowed')}>▲</button>
          <button type="button" onClick={() => onMove('down')} disabled={busy || isLast}
            aria-label="Move down"
            className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center text-xs text-zinc-500 hover:text-zinc-900 disabled:opacity-30 disabled:cursor-not-allowed')}>▼</button>
        </div>
      </td>
      <td className="px-2 py-1">
        <input value={edit.post_code} onChange={e => setEdit({ ...edit, post_code: e.target.value })}
          className={cn(TAP_MD, 'w-20 border rounded px-1 py-0.5 text-base md:text-sm')} />
      </td>
      <td className="px-2 py-1">
        <input value={edit.post_name} onChange={e => setEdit({ ...edit, post_name: e.target.value })}
          className={cn(TAP_MD, 'w-48 border rounded px-1 py-0.5 text-base md:text-sm')} />
      </td>
      <td className="px-2 py-1">
        <select value={edit.shift_filter} disabled={cmdRoleLocked}
          onChange={e => setEdit({ ...edit, shift_filter: e.target.value as Post['shift_filter'] })}
          className={cn(TAP_SELECT_MD, 'border rounded px-1 py-0.5 text-base md:text-sm')}>
          <option value="DS">DS</option><option value="NS">NS</option><option value="BOTH">BOTH</option>
        </select>
      </td>
      <td className="px-2 py-1">
        <select value={edit.post_type} disabled={cmdRoleLocked}
          onChange={e => setEdit({ ...edit, post_type: e.target.value as Post['post_type'] })}
          className={cn(TAP_SELECT_MD, 'border rounded px-1 py-0.5 text-base md:text-sm')}>
          <option value="permanent">Permanent</option><option value="temporary">Temporary</option>
        </select>
      </td>
      <td className="px-2 py-1">
        <DaysActivePopover
          value={edit.days_active}
          onChange={(next) => setEdit({ ...edit, days_active: next })}
        />
      </td>
      <td className="px-2 py-1">
        <select value={edit.command_role ?? ''}
          onChange={e => {
            const v = e.target.value || null;
            const next: Post = { ...edit, command_role: v as Post['command_role'] };
            // Auto-lock: setting command_role forces canonical shift + permanent.
            // Unsetting does NOT auto-revert — admin keeps current shift/type.
            if (v === 'dc')  { next.shift_filter = 'DS'; next.post_type = 'permanent'; }
            if (v === 'adc') { next.shift_filter = 'NS'; next.post_type = 'permanent'; }
            setEdit(next);
          }}
          className={cn(TAP_SELECT_MD, 'border rounded px-1 py-0.5 text-base md:text-sm')}>
          <option value="">(none)</option>
          <option value="dc">DC</option>
          <option value="adc">ADC</option>
        </select>
      </td>
      <td className="px-2 py-1 text-right space-x-1">
        {err && <div className="text-xs text-rose-700">{err}</div>}
        <button type="button" disabled={!dirty || busy || edit.days_active.length === 0} onClick={onSave}
          className={cn(TAP_MD, 'text-xs bg-emerald-600 text-white px-2 py-0.5 rounded hover:bg-emerald-700 disabled:opacity-40')}>Save</button>
        <button type="button" disabled={busy} onClick={() => setDeactivateOpen(true)}
          className={cn(TAP_MD, 'text-xs bg-rose-100 text-rose-800 px-2 py-0.5 rounded hover:bg-rose-200')}>Deactivate</button>
        <ConfirmActionDialog
          open={deactivateOpen}
          onOpenChange={setDeactivateOpen}
          title={`Deactivate post "${post.post_name}"?`}
          description="Historical DARs keep their reference."
          confirmLabel="Deactivate"
          pendingLabel="Deactivating…"
          pending={deactivating}
          onConfirm={runDeactivate}
        />
      </td>
    </tr>
  );
}
