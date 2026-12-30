// app/dashboard/admin/manhour/dar/[detachment_id]/[date]/ManageAreasDrawer.tsx
'use client';

import { useState, useTransition, useEffect } from 'react';
import { cn } from '@/lib/utils';
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target';
import { postMatchesShift } from '@/lib/post-inspections/settings';
import {
  createArea, renameArea, recolorArea, moveArea, deleteArea, setAreaLead,
} from '@/lib/detachment-areas/actions';
import { saveDutyShift } from '@/app/dashboard/admin/master-lists/stores/duty-actions';
import { dutyWindowError } from '@/app/dashboard/admin/master-lists/stores/duty-utils';
import { resolveAreaLeads } from '@/lib/detachment-areas/area-leads';
import type { AreaAssignment } from '@/lib/detachment-areas/types';
import { areaAccent, AREA_PALETTE } from '@/lib/detachment-areas/palette';
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { toast } from 'sonner';
import ConfirmActionDialog from '@/components/ConfirmActionDialog';
import { isNextRedirect } from '@/lib/offline/queue-handlers';
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text';
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh';
import { isSignedOutRejection } from '@/lib/auth/signed-out';

export type AreaRow = { id: string; name: string; sort_order: number; color: string | null; updated_at: string };
export type ManagePost = {
  id: string; post_code: string; post_name: string; display_order: number;
  shift_filter: 'DS' | 'NS' | 'BOTH'; command_role: 'dc' | 'adc' | null;
  area_id: string | null;
  ds_start: string | null; ds_end: string | null; ns_start: string | null; ns_end: string | null;
};

type Result = { ok?: true; error?: string };

export function ManageAreasDrawer(props: {
  open: boolean;
  onClose: () => void;
  detachmentId: string;
  detachmentName: string;
  detachmentWindows: { duty_ds_start: string | null; duty_ds_end: string | null; duty_ns_start: string | null; duty_ns_end: string | null };
  areas: AreaRow[];
  posts: ManagePost[];
  assignments: AreaAssignment[];
  /** Clients-section edit and view rights (classification axis), computed
   *  server-side in page.tsx. Posts are read-only here; these only decide the
   *  link to the posts page: edit changes posts there, view-only files a request
   *  there. Both default to false so a missing prop fails closed. */
  canEditClients?: boolean;
  canViewClients?: boolean;
  /** Manhour-section edit right (classification axis), computed server-side in
   *  page.tsx. Gates ONLY the Areas block — its six actions
   *  (lib/detachment-areas/actions.ts) now pair requireSectionEdit('manhour'),
   *  keyed on this calling page (the #890 ruling: the key follows each action's
   *  own gate). Defaults to false so a missing prop fails closed. */
  canEdit?: boolean;
  /** Master-lists-section edit right (classification axis), computed
   *  server-side in page.tsx. Gates ONLY the shift-hours block — saveDutyShift
   *  now carries requireSectionEdit('master-lists'). A separate flag from
   *  canEdit because it tracks an independent section.
   *  Defaults to false so a missing prop fails closed. */
  canEditMasterLists?: boolean;
}) {
  const canEditClients = props.canEditClients ?? false;
  const canViewClients = props.canViewClients ?? false;
  const canEdit = props.canEdit ?? false;
  const canEditMasterLists = props.canEditMasterLists ?? false;
  const safeRefresh = useSafeRefresh();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  // Delete-area confirm. The dialog has its OWN transition (the drawer-wide `pending` above is shared by
  // every drawer action) and its target in its OWN state with a separate `open` boolean, so the title does
  // not blank during Radix's close animation.
  const [areaTarget, setAreaTarget] = useState<{ id: string; name: string } | null>(null);
  const [areaConfirmOpen, setAreaConfirmOpen] = useState(false);
  const [deletingArea, startDeleteArea] = useTransition();

  // Detachment hours local state
  const [dsStart, setDsStart] = useState(props.detachmentWindows.duty_ds_start ?? '');
  const [dsEnd, setDsEnd] = useState(props.detachmentWindows.duty_ds_end ?? '');
  const [nsStart, setNsStart] = useState(props.detachmentWindows.duty_ns_start ?? '');
  const [nsEnd, setNsEnd] = useState(props.detachmentWindows.duty_ns_end ?? '');

  // Areas UI state
  const [editingAreaId, setEditingAreaId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [newAreaName, setNewAreaName] = useState('');
  const [newAreaColor, setNewAreaColor] = useState<string | null>(null);

  // Escape-to-close, matching the sibling DAR dialogs (UnmannedReasonDialog /
  // ReliefCoverageDialog).
  useEffect(() => {
    if (!props.open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // An Escape that dismisses a confirm dialog (Radix closes it in a document capture listener and
      // preventDefault()s; React has usually unmounted it before this bubble listener runs, so check
      // both) must not also close the drawer.
      if (e.defaultPrevented || document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) return;
      props.onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [props.open, props.onClose]);

  if (!props.open) return null;

  const run = (fn: () => Promise<Result>) =>
    startTransition(async () => {
      let res: Result;
      try {
        res = await fn();
      } catch (e) {
        if (isNextRedirect(e)) return;
        addBreadcrumbLazy('action.rejected', 'dar-areas:run');
        // The call itself rejected (network drop, deploy): the write may have landed with only the response lost, and the fields on screen hold
        // what was typed. Fixed text, then one probed refresh inside this transition so the drawer stays locked until it is decided.
        setError(actionFailureText(e, maybeDoneText('Save', 'saved')));
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT });
        return;
      }
      // The server answered. A returned error repaints nothing, so run a refresh an earlier rejected call left owed; ok refreshes below.
      const refreshOwed = noteServerReached();
      if (res?.error) {
        setError(res.error);
        if (refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT });
      } else { setError(null); await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, startTransition }); }
    });

  // Success = no `error`. deleteArea revalidatePaths, and revalidatePath on ANY path makes the action response
  // carry a render of THIS route, so success does not refresh (a second full render); the AST pin in
  // ManageAreasDrawer.confirm.test.tsx fails if the action stops revalidating. A rejection or an `uncertain`
  // result means the action may have written WITHOUT reaching its revalidate, so those refresh once.
  const runDeleteArea = () => {
    const target = areaTarget;
    if (!target) return;
    startDeleteArea(async () => {
      try {
        let res: Awaited<ReturnType<typeof deleteArea>>;
        try {
          res = await deleteArea(target.id);
        } catch (e) {
          if (isNextRedirect(e)) return;
          addBreadcrumbLazy('action.rejected', 'dar-areas:delete-area');
          // The call itself rejected (network drop, deploy). The write may have landed with only the response lost,
          // so repaint once so the list shows the truth — never the raw message.
          const msg = actionFailureText(e, 'Delete failed — check your connection and try again. It may already be deleted.');
          setError(msg);
          toast.error(msg);
          if (!isSignedOutRejection(e)) await safeRefresh();
          return;
        }
        // The server answered. ok revalidates the route (nothing to run); a returned error repaints only when `uncertain` (awaited inside the dialog's transition, below),
        // otherwise a refresh an earlier rejected call left owed runs now.
        const refreshOwed = noteServerReached();
        if (res?.error) {
          setError(res.error);
          toast.error(res.error);
          if (res.uncertain) await safeRefresh({ startTransition: startDeleteArea });
          else if (refreshOwed) await safeRefresh();
        } else {
          setError(null);
          toast.success('Area deleted');
        }
      } finally {
        setAreaConfirmOpen(false);
      }
    });
  };

  const sortedAreas = [...props.areas].sort((a, b) => a.sort_order - b.sort_order);
  const sortedPosts = [...props.posts].sort((a, b) => a.display_order - b.display_order);
  const leadMap = resolveAreaLeads(sortedAreas.map(a => a.id), props.assignments);

  const saveShift = (shift: 'ds' | 'ns', start: string, end: string) => {
    setError(null);
    const windowErr = dutyWindowError(start || null, end || null);
    if (windowErr) { setError(windowErr); return; }
    startTransition(async () => {
      try {
        // revalidate:false — this safe refresh is the ONE repaint (one render per click).
        // A rejection can follow a committed write (response lost), so the catch repaints too — still once per click.
        await saveDutyShift(props.detachmentId, shift, start || null, end || null, { revalidate: false });
        // It returned: the server answered. revalidate:false, so the refresh below repaints (awaited inside the transition, after the result).
        noteServerReached();
        await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, startTransition });
      } catch (e) {
        if (isNextRedirect(e)) return;
        addBreadcrumbLazy('action.rejected', 'dar-areas:save-shift')
        // Never the raw message: saveDutyShift throws on EVERY failure and production redacts it.
        setError(actionFailureText(e, 'Save failed — check your connection and try again.'));
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT });
      }
    });
  };

  return (
    <>
      {/* tap-ok: full-screen drawer backdrop (`fixed inset-0 … z-40`) whose only handler is click-outside-to-close — already far larger than 44px in both axes, the constant would do nothing */}
      <div className="fixed inset-0 bg-slate-900/35 z-40" onClick={props.onClose} />
      <div className="fixed top-0 right-0 h-full w-[680px] max-w-[96vw] bg-white shadow-xl z-50 flex flex-col">
        {/* Header */}
        <div className="flex items-center gap-3 px-4 py-3 border-b border-zinc-200">
          <div>
            <h2 className="text-base font-semibold">Areas, hours &amp; posts</h2>
            <p className="text-xs text-zinc-500">{props.detachmentName} · changes regroup &amp; re-time the DAR instantly</p>
          </div>
          <button type="button" onClick={props.onClose} aria-label="Close"
            className={cn('ml-auto w-7 h-7 rounded-md bg-zinc-100 hover:bg-zinc-200 text-zinc-600 text-sm', TAP_ICON_MD)}>
            ✕
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-4 py-4">
          {error && <div className="rounded bg-rose-50 text-rose-800 px-3 py-2 text-sm mb-3">{error}</div>}

          {/* Detachment shift hours. Gated on the MASTER-LISTS section:
              saveDutyShift now pairs requireSectionEdit('master-lists'). The
              disabled fieldset leaves the current hours readable while killing
              the Save buttons and the time inputs; `contents` keeps the flex
              layout untouched. */}
          <div className="flex items-center justify-between mb-2">
            <div className="text-[11px] uppercase tracking-wide text-zinc-400 font-bold">
              Site shift hours (used by every post without its own hours)
            </div>
            {!canEditMasterLists && (
              <span className="text-[11px] text-zinc-500 italic">
                Read-only — your classification can&rsquo;t edit Master Lists
              </span>
            )}
          </div>
          <fieldset disabled={!canEditMasterLists} className="contents">
          <div className="flex flex-wrap items-center gap-4 bg-slate-50 border border-slate-200 rounded-lg px-3.5 py-2.5 mb-5">
            <span className="inline-flex flex-wrap md:flex-nowrap items-center gap-1.5 text-xs text-slate-700">
              <span className="text-[10px] font-bold rounded px-1.5 py-0.5 bg-sky-100 text-sky-700">DS</span>
              <input type="time" value={dsStart} onChange={e => setDsStart(e.target.value)}
                className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[126px] md:w-[100px]', TAP_MD)} />
              <span className="text-slate-400">→</span>
              <input type="time" value={dsEnd} onChange={e => setDsEnd(e.target.value)}
                className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[126px] md:w-[100px]', TAP_MD)} />
              <button type="button" disabled={pending} onClick={() => saveShift('ds', dsStart, dsEnd)}
                className={cn('text-xs px-2 py-0.5 rounded bg-zinc-800 text-white hover:bg-zinc-700 disabled:opacity-50', TAP_MD)}>
                Save
              </button>
            </span>
            <span className="inline-flex flex-wrap md:flex-nowrap items-center gap-1.5 text-xs text-slate-700">
              <span className="text-[10px] font-bold rounded px-1.5 py-0.5 bg-violet-100 text-violet-700">NS</span>
              <input type="time" value={nsStart} onChange={e => setNsStart(e.target.value)}
                className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[126px] md:w-[100px]', TAP_MD)} />
              <span className="text-slate-400">→</span>
              <input type="time" value={nsEnd} onChange={e => setNsEnd(e.target.value)}
                className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[126px] md:w-[100px]', TAP_MD)} />
              <button type="button" disabled={pending} onClick={() => saveShift('ns', nsStart, nsEnd)}
                className={cn('text-xs px-2 py-0.5 rounded bg-zinc-800 text-white hover:bg-zinc-700 disabled:opacity-50', TAP_MD)}>
                Save
              </button>
            </span>
            <span className="text-[11px] text-slate-400">Posts use these unless they have their own hours.</span>
          </div>
          </fieldset>

          {/* Areas. Gated on the MANHOUR section: the six area actions in
              lib/detachment-areas/actions.ts pair requireSectionEdit('manhour'),
              keyed on this calling page. The disabled fieldset leaves the area
              chips readable while killing every control inside them; `contents`
              keeps the flex layout untouched. */}
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] uppercase tracking-wide text-zinc-400 font-bold">Areas</span>
            {!canEdit && (
              <span className="text-[11px] text-zinc-500 italic">
                Read-only — your classification can&rsquo;t edit Manhour
              </span>
            )}
          </div>
          <fieldset disabled={!canEdit} className="contents">
          <div className="flex flex-wrap gap-2 mb-2">
            {sortedAreas.map((area, idx) => {
              const accent = areaAccent(area.color, idx);
              const count = props.posts.filter(p => p.area_id === area.id).length;
              const isEditing = editingAreaId === area.id;
              const leads = leadMap.get(area.id) ?? { DS: null, NS: null };
              return (
                <div key={area.id} className="flex flex-col">
                  <span
                    className="text-xs rounded-full pl-3 pr-2 py-1 border inline-flex gap-2 items-center"
                    style={{ borderColor: accent, color: accent, background: accent + '14' }}
                  >
                    {area.name}
                    <span className="text-[10px] opacity-80">{count}</span>
                    <button type="button" disabled={pending || idx === 0}
                      title="Move up" aria-label={`Move ${area.name} up`}
                      onClick={() => run(() => moveArea(area.id, 'up'))}
                      className={cn('text-[10px] opacity-60 disabled:opacity-20', TAP_ICON_MD)}>▲</button>
                    <button type="button" disabled={pending || idx === sortedAreas.length - 1}
                      title="Move down" aria-label={`Move ${area.name} down`}
                      onClick={() => run(() => moveArea(area.id, 'down'))}
                      className={cn('text-[10px] opacity-60 disabled:opacity-20', TAP_ICON_MD)}>▼</button>
                    <button type="button" title="Edit" aria-label={`Edit ${area.name}`}
                      onClick={() => {
                        if (isEditing) { setEditingAreaId(null); return; }
                        setEditingAreaId(area.id);
                        setRenameDraft(area.name);
                      }}
                      className={cn('text-[11px] opacity-60 hover:opacity-100', TAP_ICON_MD)}>✎</button>
                    <button type="button" title="Delete" aria-label={`Delete ${area.name}`}
                      disabled={pending || deletingArea}
                      onClick={() => { setAreaTarget({ id: area.id, name: area.name }); setAreaConfirmOpen(true); }}
                      className={cn('text-[11px] opacity-60 hover:opacity-100', TAP_ICON_MD)}>✕</button>
                  </span>

                  {isEditing && (
                    <div className="mt-1.5 border border-zinc-200 rounded-lg p-3 bg-zinc-50 w-[320px] space-y-2.5">
                      <div className="flex items-center gap-2">
                        <input value={renameDraft} onChange={e => setRenameDraft(e.target.value)}
                          className={cn('border border-zinc-300 rounded px-2 py-1 text-base md:text-xs flex-1', TAP_MD)} />
                        <button type="button" disabled={pending}
                          onClick={() => run(() => renameArea(area.id, renameDraft, area.updated_at))}
                          className={cn('text-xs px-2 py-1 rounded bg-zinc-800 text-white hover:bg-zinc-700 disabled:opacity-50', TAP_MD)}>
                          Save
                        </button>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {AREA_PALETTE.map(hex => (
                          <button key={hex} type="button" title={hex} aria-label={`Set colour ${hex}`} disabled={pending}
                            onClick={() => run(() => recolorArea(area.id, hex, area.updated_at))}
                            className={cn('w-5 h-5 rounded-full border border-zinc-300', TAP_ICON_MD)}
                            style={{ background: hex }} />
                        ))}
                        <button type="button" disabled={pending}
                          onClick={() => run(() => recolorArea(area.id, null, area.updated_at))}
                          className={cn('text-[10px] px-1.5 py-0.5 rounded border border-zinc-300 text-zinc-500 bg-white', TAP_MD)}>
                          reset
                        </button>
                      </div>
                      <div className="space-y-1.5">
                        {(['DS', 'NS'] as const).map(shift => (
                          <label key={shift} className="flex items-center gap-2 text-xs text-zinc-600">
                            <span className="w-7 font-semibold">{shift}</span>
                            <select
                              className={cn('border border-zinc-300 rounded px-1.5 py-1 text-base md:text-xs flex-1', TAP_SELECT_MD)}
                              disabled={pending}
                              value={leads[shift]?.postId ?? ''}
                              onChange={e => run(() => setAreaLead(props.detachmentId, area.id, shift, e.target.value || null))}
                            >
                              <option value="">— none —</option>
                              {props.posts.filter(p => postMatchesShift(p.shift_filter, shift)).map(p => (
                                <option key={p.id} value={p.id}>{p.post_code} — {p.post_name}</option>
                              ))}
                            </select>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <form
            className="flex flex-wrap items-center gap-2 mb-6"
            onSubmit={e => {
              e.preventDefault();
              if (!newAreaName.trim()) return;
              run(async () => {
                const res = await createArea(props.detachmentId, newAreaName, newAreaColor);
                if (!res?.error) { setNewAreaName(''); setNewAreaColor(null); }
                return res;
              });
            }}
          >
            <input
              placeholder="+ Add area (e.g. Tower 1)"
              value={newAreaName}
              onChange={e => setNewAreaName(e.target.value)}
              className={cn('border border-dashed border-zinc-300 rounded-full px-3 py-1 text-base md:text-xs w-56', TAP_MD)}
            />
            <select value={newAreaColor ?? ''} onChange={e => setNewAreaColor(e.target.value || null)}
              className={cn('border border-zinc-300 rounded px-1.5 py-1 text-base md:text-xs', TAP_SELECT_MD)}>
              <option value="">auto colour</option>
              {AREA_PALETTE.map(hex => <option key={hex} value={hex}>{hex}</option>)}
            </select>
            <button type="submit" disabled={pending || !newAreaName.trim()}
              className={cn('text-xs px-3 py-1 rounded-full bg-zinc-800 text-white hover:bg-zinc-700 disabled:opacity-50', TAP_MD)}>
              Add
            </button>
          </form>
          </fieldset>

          {/* Posts: read-only. Adding, editing and deactivating happen on the
              posts page, where the approval / IDOF check runs. */}
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <span className="text-sm font-semibold">Posts ({sortedPosts.length} active)</span>
            {canEditClients || canViewClients ? (
              // New tab: the DAR form behind this drawer has no autosave, so leaving it would drop unsaved entries.
              <a href={`/dashboard/admin/clients/detachments/${props.detachmentId}/posts`}
                target="_blank" rel="noopener noreferrer"
                className={cn('text-sm font-medium text-link hover:underline inline-flex items-center', TAP_MD)}>
                {canEditClients ? 'Change posts on the posts page ↗' : 'Request a post change on the posts page ↗'}
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            ) : (
              <span className="text-xs text-muted-foreground">
                An admin with access to Clients changes posts.
              </span>
            )}
          </div>

          {sortedPosts.length === 0 ? (
            <p className="text-sm text-muted-foreground">No active posts yet.</p>
          ) : (
            <ul className="border border-border rounded-lg divide-y divide-border">
              {sortedPosts.map(post => {
                const areaName = sortedAreas.find(a => a.id === post.area_id)?.name;
                const ownHours = [
                  post.ds_start && post.ds_end ? `DS ${post.ds_start}–${post.ds_end}` : null,
                  post.ns_start && post.ns_end ? `NS ${post.ns_start}–${post.ns_end}` : null,
                ].filter(Boolean).join(' / ');
                return (
                  <li key={post.id} className="px-3 py-2 text-xs">
                    <div className="flex flex-wrap items-baseline gap-2">
                      <span className="font-mono text-muted-foreground min-w-0 break-words">{post.post_code}</span>
                      <span className="font-medium min-w-0 break-words">{post.post_name}</span>
                      {post.command_role && (
                        <span className="font-semibold bg-muted text-muted-foreground rounded px-1">
                          {post.command_role.toUpperCase()}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-muted-foreground">
                      <span className={cn('font-semibold rounded px-1.5',
                        post.shift_filter === 'DS' ? 'bg-sky-100 text-sky-700'
                        : post.shift_filter === 'NS' ? 'bg-violet-100 text-violet-700'
                        : 'bg-muted')}>
                        {post.shift_filter}
                      </span>
                      <span className="min-w-0 break-words">{areaName ?? 'No area'}</span>
                      {ownHours && <span>Own hours: {ownHours}</span>}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Footer */}
        <div className="border-t border-zinc-200 px-4 py-3 flex justify-end items-center">
          <button type="button" onClick={props.onClose}
            className={cn('text-sm font-semibold bg-zinc-900 text-white rounded-lg px-4 py-2 hover:bg-zinc-800', TAP_MD)}>
            Done
          </button>
        </div>

        {/* INSIDE the panel (a sibling of the backdrop, never a child of it): React portal events
            bubble through the React tree, so a click in the dialog must not reach the backdrop's
            onClose. Escape is handled by the guard on the window listener above. */}
        <ConfirmActionDialog
          open={areaConfirmOpen}
          onOpenChange={setAreaConfirmOpen}
          title={`Delete area "${areaTarget?.name ?? ''}"?`}
          description="Its posts become ungrouped."
          confirmLabel="Delete"
          pendingLabel="Deleting…"
          pending={deletingArea}
          onConfirm={runDeleteArea}
        />
      </div>
    </>
  );
}
