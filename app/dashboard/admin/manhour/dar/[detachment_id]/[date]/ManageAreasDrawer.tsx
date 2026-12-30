// app/dashboard/admin/manhour/dar/[detachment_id]/[date]/ManageAreasDrawer.tsx
'use client';

import { Fragment, useState, useTransition, useEffect } from 'react';
import { cn } from '@/lib/utils';
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target';
import { postMatchesShift } from '@/lib/post-inspections/settings';
import {
  createArea, renameArea, recolorArea, moveArea, deleteArea, setAreaLead,
} from '@/lib/detachment-areas/actions';
import {
  createDetachmentPost, updateDetachmentPost, deactivateDetachmentPost, moveDetachmentPost,
} from '@/app/dashboard/admin/clients/detachments/[id]/posts/actions';
import {
  validateTemporaryPostFields, type ShiftFilterOrUnset,
} from '@/lib/detachment-posts/validate-fields';
import { DaysActivePopover } from '@/components/ui/DaysActivePopover';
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
  post_type: 'permanent' | 'temporary';
  area_id: string | null;
  ds_start: string | null; ds_end: string | null; ns_start: string | null; ns_end: string | null;
  updated_at: string;
};

// Full lowercase weekday names — MUST match phtDow()'s output and the existing
// pool convention (PoolEditor's DAYS), because buildRoster filters posts by
// `days_active.includes(phtDow(date))`. Abbreviated names would make a
// drawer-created post never appear on the DAR.
const ALL_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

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
  /** Clients-section edit right (classification axis), computed server-side in
   *  page.tsx. Gates ONLY the Posts block — its four actions live under
   *  clients/detachments and carry requireSectionEdit('clients'). Defaults to
   *  false so a missing prop fails closed. */
  canEditClients?: boolean;
  /** Manhour-section edit right (classification axis), computed server-side in
   *  page.tsx. Gates ONLY the Areas block — its six actions
   *  (lib/detachment-areas/actions.ts) now pair requireSectionEdit('manhour'),
   *  keyed on this calling page. TWO keys on one drawer is correct: the key
   *  follows each action's own gate, not the page (the #890 ruling). Defaults
   *  to false so a missing prop fails closed. */
  canEdit?: boolean;
  /** Master-lists-section edit right (classification axis), computed
   *  server-side in page.tsx. Gates ONLY the shift-hours block — saveDutyShift
   *  now carries requireSectionEdit('master-lists'). A separate flag from
   *  canEdit/canEditClients because it tracks a third, independent section.
   *  Defaults to false so a missing prop fails closed. */
  canEditMasterLists?: boolean;
}) {
  const canEditClients = props.canEditClients ?? false;
  const canEdit = props.canEdit ?? false;
  const canEditMasterLists = props.canEditMasterLists ?? false;
  const safeRefresh = useSafeRefresh();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  // Delete-area / deactivate-post confirms. Each dialog has its OWN transition (the drawer-wide
  // `pending` above is shared by every drawer action) and its target in its OWN state with a
  // separate `open` boolean, so the title does not blank during Radix's close animation.
  // The post target carries `updatedAt` as it was when the button was clicked (the optimistic lock).
  const [areaTarget, setAreaTarget] = useState<{ id: string; name: string } | null>(null);
  const [areaConfirmOpen, setAreaConfirmOpen] = useState(false);
  const [deletingArea, startDeleteArea] = useTransition();
  const [postTarget, setPostTarget] = useState<{ id: string; label: string; updatedAt: string } | null>(null);
  const [postConfirmOpen, setPostConfirmOpen] = useState(false);
  const [deactivatingPost, startDeactivatePost] = useTransition();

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

  // Posts UI state
  const [showAddPost, setShowAddPost] = useState(false);
  const [hoursEditPostId, setHoursEditPostId] = useState<string | null>(null);
  // Fresh Add-post state for the given post_type. TEMPORARY starts with
  // shift/days UNSET so the admin must choose them explicitly — mirrors
  // PoolEditor's freshNewPost (same rule, same reason: a silently-defaulted
  // temporary post overshoots the posts-vs-IDOF gate and blocks DAR). ALL_DAYS
  // is a real default only for PERMANENT.
  const freshAddPost = (postType: 'permanent' | 'temporary') => ({
    post_code: '', post_name: '', area_id: '',
    shift_filter: (postType === 'temporary' ? '' : 'BOTH') as ShiftFilterOrUnset,
    post_type: postType,
    days_active: postType === 'temporary' ? [] as string[] : [...ALL_DAYS],
    ds_start: '', ds_end: '', ns_start: '', ns_end: '',
  });
  const [addPost, setAddPost] = useState(freshAddPost('permanent'));
  const [hoursDraft, setHoursDraft] = useState({ ds_start: '', ds_end: '', ns_start: '', ns_end: '' });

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

  // Success = no `error`. deleteArea / deactivateDetachmentPost revalidatePath, and revalidatePath on ANY path makes
  // the action response carry a render of THIS route, so success does not refresh (a second full render);
  // the AST pins in ManageAreasDrawer.confirm.test.tsx fail if an action stops revalidating. A rejection or an
  // `uncertain` result means the action may have written WITHOUT reaching its revalidate, so those refresh once.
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

  const runDeactivatePost = () => {
    const target = postTarget;
    if (!target) return;
    startDeactivatePost(async () => {
      try {
        let res: Awaited<ReturnType<typeof deactivateDetachmentPost>>;
        try {
          res = await deactivateDetachmentPost(target.id, target.updatedAt);
        } catch (e) {
          if (isNextRedirect(e)) return;
          addBreadcrumbLazy('action.rejected', 'dar-areas:deactivate-post');
          // The call itself rejected (network drop, deploy). The write may have landed with only the response lost,
          // so repaint once so the list shows the truth — never the raw message.
          const msg = actionFailureText(e, 'Deactivate failed — check your connection and try again. It may already be deactivated.');
          setError(msg);
          toast.error(msg);
          if (!isSignedOutRejection(e)) await safeRefresh();
          return;
        }
        const refreshOwed = noteServerReached();
        if (res?.error) {
          setError(res.error);
          toast.error(res.error);
          if (res.uncertain) await safeRefresh({ startTransition: startDeactivatePost });
          else if (refreshOwed) await safeRefresh();
        } else {
          setError(null);
          toast.success('Post deactivated');
        }
      } finally {
        setPostConfirmOpen(false);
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
            <h2 className="text-base font-semibold">Manage posts, areas &amp; hours</h2>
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
            <span className="inline-flex items-center gap-1.5 text-xs text-slate-700">
              <span className="text-[10px] font-bold rounded px-1.5 py-0.5 bg-sky-100 text-sky-700">DS</span>
              <input type="time" value={dsStart} onChange={e => setDsStart(e.target.value)}
                className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]', TAP_MD)} />
              <span className="text-slate-400">→</span>
              <input type="time" value={dsEnd} onChange={e => setDsEnd(e.target.value)}
                className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]', TAP_MD)} />
              <button type="button" disabled={pending} onClick={() => saveShift('ds', dsStart, dsEnd)}
                className={cn('text-xs px-2 py-0.5 rounded bg-zinc-800 text-white hover:bg-zinc-700 disabled:opacity-50', TAP_MD)}>
                Save
              </button>
            </span>
            <span className="inline-flex items-center gap-1.5 text-xs text-slate-700">
              <span className="text-[10px] font-bold rounded px-1.5 py-0.5 bg-violet-100 text-violet-700">NS</span>
              <input type="time" value={nsStart} onChange={e => setNsStart(e.target.value)}
                className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]', TAP_MD)} />
              <span className="text-slate-400">→</span>
              <input type="time" value={nsEnd} onChange={e => setNsEnd(e.target.value)}
                className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]', TAP_MD)} />
              <button type="button" disabled={pending} onClick={() => saveShift('ns', nsStart, nsEnd)}
                className={cn('text-xs px-2 py-0.5 rounded bg-zinc-800 text-white hover:bg-zinc-700 disabled:opacity-50', TAP_MD)}>
                Save
              </button>
            </span>
            <span className="text-[11px] text-slate-400">Posts inherit these unless overridden below.</span>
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
            className="flex items-center gap-2 mb-6"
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

          {/* Posts. Everything below is gated on the CLIENTS section, not
              manhour or master-lists: create/update/deactivate/moveDetachmentPost
              live under clients/detachments and carry
              requireSectionEdit('clients'). The disabled fieldset leaves the
              posts table readable while killing every control inside it;
              `contents` keeps the layout untouched. The Areas and shift-hours
              blocks above have their own, separate gates (manhour /
              master-lists respectively) — not this one. */}
          <fieldset disabled={!canEditClients} className="contents">
          <div className="flex items-center justify-between mb-2">
            <span className="text-sm font-semibold">Posts ({sortedPosts.length} active)</span>
            {canEditClients ? (
              <button type="button" onClick={() => setShowAddPost(s => !s)}
                className={cn('text-xs font-semibold bg-zinc-900 text-white rounded-md px-3 py-1.5 hover:bg-zinc-800', TAP_MD)}>
                + Add post
              </button>
            ) : (
              <span className="text-[11px] text-zinc-500 italic">
                Read-only — your classification can&rsquo;t edit Clients
              </span>
            )}
          </div>

          {showAddPost && (() => {
            const addFieldsCheck = validateTemporaryPostFields(addPost);
            const canCreatePost = !!addPost.post_code.trim() && !!addPost.post_name.trim() && addFieldsCheck.ok && !pending;
            return (
            <form
              className="bg-sky-50 border border-sky-200 rounded-lg p-3 mb-3.5 space-y-2.5"
              onSubmit={e => {
                e.preventDefault();
                if (!canCreatePost) return;
                run(async () => {
                  const res = await createDetachmentPost({
                    detachmentId: props.detachmentId,
                    post_code: addPost.post_code.trim(),
                    post_name: addPost.post_name.trim(),
                    shift_filter: (addPost.shift_filter || 'BOTH') as 'DS' | 'NS' | 'BOTH',
                    command_role: null,
                    days_active: addPost.days_active,
                    post_type: addPost.post_type,
                    area_id: addPost.area_id || null,
                    ds_start: addPost.ds_start || null,
                    ds_end: addPost.ds_end || null,
                    ns_start: addPost.ns_start || null,
                    ns_end: addPost.ns_end || null,
                  });
                  if (!res?.error) {
                    setAddPost(freshAddPost('permanent'));
                    setShowAddPost(false);
                  }
                  return res;
                });
              }}
            >
              <div className="grid grid-cols-[90px_1fr] gap-2">
                <div className="min-w-0">
                  <label className="block text-[11px] font-semibold text-sky-700 mb-0.5">Code</label>
                  <input value={addPost.post_code} onChange={e => setAddPost(p => ({ ...p, post_code: e.target.value }))}
                    className={cn('w-full border border-sky-200 rounded px-1.5 py-1 text-base md:text-xs bg-white', TAP_MD)} />
                </div>
                <div className="min-w-0">
                  <label className="block text-[11px] font-semibold text-sky-700 mb-0.5">Name</label>
                  <input value={addPost.post_name} onChange={e => setAddPost(p => ({ ...p, post_name: e.target.value }))}
                    className={cn('w-full border border-sky-200 rounded px-1.5 py-1 text-base md:text-xs bg-white', TAP_MD)} />
                </div>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div className="min-w-0">
                  <label className="block text-[11px] font-semibold text-sky-700 mb-0.5">Area</label>
                  <select value={addPost.area_id} onChange={e => setAddPost(p => ({ ...p, area_id: e.target.value }))}
                    className={cn('w-full border border-sky-200 rounded px-1.5 py-1 text-base md:text-xs bg-white', TAP_SELECT_MD)}>
                    <option value="">— none —</option>
                    {sortedAreas.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                </div>
                <div className="min-w-0">
                  <label className="block text-[11px] font-semibold text-sky-700 mb-0.5">Shift</label>
                  <select value={addPost.shift_filter}
                    onChange={e => setAddPost(p => ({ ...p, shift_filter: e.target.value as ShiftFilterOrUnset }))}
                    className={cn('w-full border border-sky-200 rounded px-1.5 py-1 text-base md:text-xs bg-white', TAP_SELECT_MD)}>
                    {addPost.shift_filter === '' && <option value="" disabled>— select —</option>}
                    <option value="BOTH">BOTH</option>
                    <option value="DS">DS</option>
                    <option value="NS">NS</option>
                  </select>
                </div>
                <div className="min-w-0">
                  <label className="block text-[11px] font-semibold text-sky-700 mb-0.5">Type</label>
                  <select value={addPost.post_type}
                    onChange={e => {
                      // Reset shift/days/hours to the new type's fresh state
                      // (see freshAddPost) — never carry a permanent post's
                      // BOTH/all-7-days defaults into a temporary post.
                      const postType = e.target.value as 'permanent' | 'temporary';
                      setAddPost(p => ({ ...freshAddPost(postType), post_code: p.post_code, post_name: p.post_name, area_id: p.area_id }));
                    }}
                    className={cn('w-full border border-sky-200 rounded px-1.5 py-1 text-base md:text-xs bg-white', TAP_SELECT_MD)}>
                    <option value="permanent">Permanent</option>
                    <option value="temporary">Temporary</option>
                  </select>
                </div>
              </div>
              {/* min-w-0: see the comment on PoolEditor's Days field — same
                  overflow-at-390px fix. */}
              <div className="min-w-0">
                <label className="block text-[11px] font-semibold text-sky-700 mb-0.5">Days active</label>
                <DaysActivePopover className="w-full justify-between" value={addPost.days_active}
                  onChange={next => setAddPost(p => ({ ...p, days_active: next }))} />
              </div>
              <div className="bg-white border border-dashed border-sky-200 rounded-md p-2.5">
                <div className="text-[11px] font-semibold text-sky-700 mb-1.5">
                  Shift hours{' '}
                  <span className="font-normal text-zinc-400">
                    {addPost.post_type === 'permanent'
                      ? '— leave blank to inherit the detachment defaults above'
                      : '— required for a temporary post'}
                  </span>
                </div>
                {addPost.shift_filter === '' && (
                  <p className="text-[11px] text-amber-700 mb-1.5">Pick a shift above to enter hours.</p>
                )}
                {(addPost.shift_filter === 'DS' || addPost.shift_filter === 'BOTH') && (
                  <div className="min-w-0 flex flex-wrap items-center gap-2 text-xs mb-1.5">
                    <span className="shrink-0 text-[10px] font-bold rounded px-1.5 py-0.5 bg-sky-100 text-sky-700">DS</span>
                    <input type="time" value={addPost.ds_start} onChange={e => setAddPost(p => ({ ...p, ds_start: e.target.value }))}
                      className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]', TAP_MD)} />
                    <span className="text-slate-400">→</span>
                    <input type="time" value={addPost.ds_end} onChange={e => setAddPost(p => ({ ...p, ds_end: e.target.value }))}
                      className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]', TAP_MD)} />
                  </div>
                )}
                {(addPost.shift_filter === 'NS' || addPost.shift_filter === 'BOTH') && (
                  <div className="min-w-0 flex flex-wrap items-center gap-2 text-xs">
                    <span className="shrink-0 text-[10px] font-bold rounded px-1.5 py-0.5 bg-violet-100 text-violet-700">NS</span>
                    <input type="time" value={addPost.ns_start} onChange={e => setAddPost(p => ({ ...p, ns_start: e.target.value }))}
                      className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]', TAP_MD)} />
                    <span className="text-slate-400">→</span>
                    <input type="time" value={addPost.ns_end} onChange={e => setAddPost(p => ({ ...p, ns_end: e.target.value }))}
                      className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]', TAP_MD)} />
                  </div>
                )}
                {addPost.post_type === 'temporary' && !addFieldsCheck.ok && (
                  <p className="text-[11px] text-amber-700 mt-1.5">{addFieldsCheck.error}</p>
                )}
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => { setShowAddPost(false); setAddPost(freshAddPost('permanent')); }}
                  className={cn('text-xs bg-slate-200 rounded px-3 py-1.5', TAP_MD)}>Cancel</button>
                <button type="submit" disabled={!canCreatePost}
                  className={cn('text-xs font-semibold bg-emerald-600 text-white rounded px-3.5 py-1.5 hover:bg-emerald-700 disabled:opacity-50', TAP_MD)}>
                  Create post
                </button>
              </div>
            </form>
            );
          })()}

          <table className="w-full text-xs border-collapse">
            <thead>
              <tr className="text-[10px] uppercase tracking-wide text-zinc-400">
                <th className="text-left py-1.5 px-1"></th>
                <th className="text-left py-1.5 px-1">Code</th>
                <th className="text-left py-1.5 px-1">Post</th>
                <th className="text-left py-1.5 px-1">Area</th>
                <th className="text-left py-1.5 px-1">Shift / hours</th>
                <th className="text-left py-1.5 px-1"></th>
              </tr>
            </thead>
            <tbody>
              {sortedPosts.map((post, idx) => {
                const hasCustomHours = post.ds_start != null || post.ds_end != null || post.ns_start != null || post.ns_end != null;
                const isEditingHours = hoursEditPostId === post.id;
                return (
                  <Fragment key={post.id}>
                    <tr className="border-b border-zinc-100 align-middle">
                      <td className="py-2 px-1">
                        <div className="flex flex-col leading-none text-zinc-400">
                          <button type="button" disabled={pending || idx === 0}
                            aria-label={`Move ${post.post_code} up`}
                            onClick={() => run(() => moveDetachmentPost(post.id, 'up'))}
                            className={cn('text-[9px] disabled:opacity-30', TAP_ICON_MD)}>▲</button>
                          <button type="button" disabled={pending || idx === sortedPosts.length - 1}
                            aria-label={`Move ${post.post_code} down`}
                            onClick={() => run(() => moveDetachmentPost(post.id, 'down'))}
                            className={cn('text-[9px] disabled:opacity-30', TAP_ICON_MD)}>▼</button>
                        </div>
                      </td>
                      <td className="py-2 px-1 font-mono text-zinc-500">{post.post_code}</td>
                      <td className="py-2 px-1 font-medium">
                        {post.post_name}
                        {post.command_role && (
                          <span className="ml-1.5 text-[9px] font-bold bg-zinc-200 text-zinc-600 rounded px-1 py-0.5">
                            {post.command_role.toUpperCase()}
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-1">
                        <select
                          value={post.area_id ?? ''}
                          disabled={pending}
                          onChange={e => run(() => updateDetachmentPost(post.id, { area_id: e.target.value || null }, post.updated_at))}
                          className={cn('border border-zinc-300 rounded px-1.5 py-1 text-base md:text-[11px] bg-white w-full', TAP_SELECT_MD)}
                        >
                          <option value="">— none —</option>
                          {sortedAreas.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                        </select>
                      </td>
                      <td className="py-2 px-1">
                        <div className="flex items-center gap-1.5">
                          <span className={`text-[9.5px] font-bold rounded px-1.5 py-0.5 ${
                            post.shift_filter === 'DS' ? 'bg-sky-100 text-sky-700'
                            : post.shift_filter === 'NS' ? 'bg-violet-100 text-violet-700'
                            : 'bg-slate-100 text-slate-600'
                          }`}>
                            {post.shift_filter}
                          </span>
                        </div>
                        <div className="text-[11px] mt-0.5 flex items-center gap-1">
                          {hasCustomHours ? (
                            <span className="text-amber-700 font-semibold">
                              {post.ds_start && post.ds_end ? `DS ${post.ds_start}–${post.ds_end}` : ''}
                              {post.ds_start && post.ds_end && post.ns_start && post.ns_end ? ' / ' : ''}
                              {post.ns_start && post.ns_end ? `NS ${post.ns_start}–${post.ns_end}` : ''}
                              {' '}✦ custom
                            </span>
                          ) : (
                            <span className="text-zinc-400 italic">inherits detachment default</span>
                          )}
                          <button type="button"
                            aria-label={`Edit hours for ${post.post_code}`}
                            onClick={() => {
                              if (isEditingHours) { setHoursEditPostId(null); return; }
                              setHoursEditPostId(post.id);
                              setHoursDraft({
                                ds_start: post.ds_start ?? '', ds_end: post.ds_end ?? '',
                                ns_start: post.ns_start ?? '', ns_end: post.ns_end ?? '',
                              });
                            }}
                            className={cn('text-zinc-300 hover:text-zinc-600', TAP_ICON_MD)}>✎</button>
                        </div>
                      </td>
                      <td className="py-2 px-1">
                        <button type="button" disabled={pending || deactivatingPost}
                          onClick={() => {
                            setPostTarget({ id: post.id, label: `${post.post_code} — ${post.post_name}`, updatedAt: post.updated_at });
                            setPostConfirmOpen(true);
                          }}
                          className={cn('text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded px-2 py-1 hover:bg-rose-100 disabled:opacity-50', TAP_MD)}>
                          Deactivate
                        </button>
                      </td>
                    </tr>
                    {isEditingHours && (
                      <tr className="border-b border-zinc-100">
                        <td colSpan={6} className="py-2 px-1">
                          <div className="bg-zinc-50 border border-zinc-200 rounded-md p-2.5 space-y-2 max-w-md">
                            <div className="flex items-center gap-2 text-xs">
                              <span className="w-7 text-[10px] font-bold rounded px-1.5 py-0.5 bg-sky-100 text-sky-700 text-center">DS</span>
                              <input type="time" value={hoursDraft.ds_start}
                                onChange={e => setHoursDraft(h => ({ ...h, ds_start: e.target.value }))}
                                className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]', TAP_MD)} />
                              <span className="text-slate-400">→</span>
                              <input type="time" value={hoursDraft.ds_end}
                                onChange={e => setHoursDraft(h => ({ ...h, ds_end: e.target.value }))}
                                className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]', TAP_MD)} />
                            </div>
                            <div className="flex items-center gap-2 text-xs">
                              <span className="w-7 text-[10px] font-bold rounded px-1.5 py-0.5 bg-violet-100 text-violet-700 text-center">NS</span>
                              <input type="time" value={hoursDraft.ns_start}
                                onChange={e => setHoursDraft(h => ({ ...h, ns_start: e.target.value }))}
                                className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]', TAP_MD)} />
                              <span className="text-slate-400">→</span>
                              <input type="time" value={hoursDraft.ns_end}
                                onChange={e => setHoursDraft(h => ({ ...h, ns_end: e.target.value }))}
                                className={cn('border border-slate-300 rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]', TAP_MD)} />
                            </div>
                            <div className="flex justify-end gap-2">
                              <button type="button" disabled={pending}
                                onClick={() => run(async () => {
                                  const res = await updateDetachmentPost(post.id, {
                                    ds_start: null, ds_end: null, ns_start: null, ns_end: null,
                                  }, post.updated_at);
                                  if (!res?.error) setHoursEditPostId(null);
                                  return res;
                                })}
                                className={cn('text-[11px] bg-white border border-zinc-300 rounded px-2 py-1 text-zinc-600 disabled:opacity-50', TAP_MD)}>
                                Clear override
                              </button>
                              <button type="button" disabled={pending}
                                onClick={() => run(async () => {
                                  const res = await updateDetachmentPost(post.id, {
                                    ds_start: hoursDraft.ds_start || null,
                                    ds_end: hoursDraft.ds_end || null,
                                    ns_start: hoursDraft.ns_start || null,
                                    ns_end: hoursDraft.ns_end || null,
                                  }, post.updated_at);
                                  if (!res?.error) setHoursEditPostId(null);
                                  return res;
                                })}
                                className={cn('text-[11px] font-semibold bg-zinc-800 text-white rounded px-3 py-1 hover:bg-zinc-700 disabled:opacity-50', TAP_MD)}>
                                Save
                              </button>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
          </fieldset>
        </div>

        {/* Footer */}
        <div className="border-t border-zinc-200 px-4 py-3 flex justify-between items-center">
          <a href={`/dashboard/admin/clients/detachments/${props.detachmentId}/posts`}
            className={cn('text-xs text-blue-600 hover:underline inline-flex items-center', TAP_MD)}>
            Open full editor ↗
          </a>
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
        <ConfirmActionDialog
          open={postConfirmOpen}
          onOpenChange={setPostConfirmOpen}
          title={`Deactivate post "${postTarget?.label ?? ''}"?`}
          description="It is removed from the DAR roster; DARs already filed keep it."
          confirmLabel="Deactivate"
          pendingLabel="Deactivating…"
          pending={deactivatingPost}
          onConfirm={runDeactivatePost}
        />
      </div>
    </>
  );
}
