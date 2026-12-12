'use client';
import { useState, useTransition } from 'react';
import { createDetachmentPost } from './actions';
import { PostRowEditor } from './PostRowEditor';
import { DaysActivePopover } from '@/components/ui/DaysActivePopover';
import { validateTemporaryPostFields, type ShiftFilterOrUnset } from '@/lib/detachment-posts/validate-fields';
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target';
import { cn } from '@/lib/utils';

type Post = Parameters<typeof PostRowEditor>[0]['post'];

const DAYS = ['monday','tuesday','wednesday','thursday','friday','saturday','sunday'];

// Fresh Add-post state for the given post_type. TEMPORARY starts with every
// scheduling field UNSET (shift '' , days [] , hours '') so the admin must
// choose them explicitly — no silent defaults. PERMANENT gets the old
// sensible defaults (BOTH / all 7 days / hours blank = inherit detachment
// default) since it never overshoots the IDOF gate the way an
// under-specified temporary post does.
function freshNewPost(postType: 'permanent' | 'temporary') {
  return {
    post_code: '', post_name: '',
    shift_filter: (postType === 'temporary' ? '' : 'BOTH') as ShiftFilterOrUnset,
    command_role: null as 'dc'|'adc'|null,
    post_type: postType,
    days_active: postType === 'temporary' ? [] as string[] : [...DAYS],
    ds_start: '', ds_end: '', ns_start: '', ns_end: '',
  };
}

export function PoolEditor({ detachmentId, posts }: { detachmentId: string; posts: Post[] }) {
  const [pending, start] = useTransition();
  const [err, setErr] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [newPost, setNewPost] = useState(freshNewPost('permanent'));

  const onPostTypeChange = (postType: 'permanent' | 'temporary') => {
    // Switching type resets shift/days/hours to that type's fresh state
    // (rather than carrying over stale values) so "temporary" never inherits
    // permanent's BOTH/all-7-days defaults, and vice versa.
    setNewPost(p => ({ ...freshNewPost(postType), post_code: p.post_code, post_name: p.post_name }));
  };

  const fieldsCheck = validateTemporaryPostFields(newPost);
  const canCreate = !!newPost.post_code.trim() && !!newPost.post_name.trim() && fieldsCheck.ok && !pending;

  const onCreate = () => {
    setErr(null);
    start(async () => {
      const res = await createDetachmentPost({
        detachmentId,
        post_code: newPost.post_code.trim(),
        post_name: newPost.post_name.trim(),
        shift_filter: (newPost.shift_filter || 'BOTH') as 'DS' | 'NS' | 'BOTH',
        command_role: newPost.command_role,
        post_type: newPost.post_type,
        days_active: newPost.days_active,
        ds_start: newPost.ds_start || null,
        ds_end: newPost.ds_end || null,
        ns_start: newPost.ns_start || null,
        ns_end: newPost.ns_end || null,
      });
      if (res.error) setErr(res.error);
      else {
        setNewPost(freshNewPost('permanent'));
        setAdding(false);
      }
    });
  };

  const activePosts = posts.filter(p => p.is_active);

  return (
    <section className="border rounded-lg p-3 bg-white">
      <header className="flex items-center justify-between mb-3">
        <h3 className="font-semibold">Posts ({activePosts.length} active)</h3>
        <button type="button" onClick={() => setAdding(true)} disabled={adding || pending}
          className={cn(TAP_MD, 'text-sm bg-zinc-900 text-white px-3 py-1.5 rounded hover:bg-zinc-700')}>+ Add post</button>
      </header>

      {err && <div className="rounded bg-rose-50 text-rose-800 px-2 py-1 text-sm mb-2">{err}</div>}

      {adding && (
        <div className="border rounded p-3 mb-3 bg-zinc-50 space-y-2.5">
          <div className="grid grid-cols-2 gap-2 text-sm">
            <label className="min-w-0">Code: <input value={newPost.post_code} onChange={e => setNewPost({ ...newPost, post_code: e.target.value })} className={cn(TAP_MD, 'w-full border rounded px-1 py-0.5')} /></label>
            <label className="min-w-0">Name: <input value={newPost.post_name} onChange={e => setNewPost({ ...newPost, post_name: e.target.value })} className={cn(TAP_MD, 'w-full border rounded px-1 py-0.5')} /></label>
          </div>
          <div className="grid grid-cols-2 gap-2 text-sm">
            <label className="min-w-0">
              Type:
              <select value={newPost.post_type}
                onChange={e => onPostTypeChange(e.target.value as 'permanent' | 'temporary')}
                className={cn(TAP_SELECT_MD, 'w-full border rounded px-1 py-0.5')}>
                <option value="permanent">Permanent</option>
                <option value="temporary">Temporary</option>
              </select>
            </label>
            <label className="min-w-0">
              Shift:
              <select value={newPost.shift_filter}
                onChange={e => setNewPost({ ...newPost, shift_filter: e.target.value as ShiftFilterOrUnset })}
                className={cn(TAP_SELECT_MD, 'w-full border rounded px-1 py-0.5')}>
                {newPost.shift_filter === '' && <option value="" disabled>— select shift —</option>}
                <option value="DS">DS</option>
                <option value="NS">NS</option>
                <option value="BOTH">BOTH</option>
              </select>
            </label>
          </div>
          {/* min-w-0: a grid/flex item's default min-width is its content —
              without it the Days trigger keeps its full intrinsic width and
              overflows a narrow column at 390px (same fix as ProposalCard). */}
          <div className="min-w-0 text-sm">
            <span className="block mb-0.5">Days:</span>
            <DaysActivePopover className="w-full justify-between" value={newPost.days_active}
              onChange={next => setNewPost({ ...newPost, days_active: next })} />
          </div>
          <div className="rounded border border-dashed border-zinc-300 bg-white p-2 space-y-1.5">
            <p className="text-[11px] font-semibold text-zinc-600">
              Shift hours{' '}
              <span className="font-normal text-zinc-400">
                {newPost.post_type === 'permanent'
                  ? '— optional, leave blank to inherit the detachment defaults'
                  : '— required for a temporary post'}
              </span>
            </p>
            {newPost.shift_filter === '' && (
              <p className="text-[11px] text-amber-700">Pick a shift above to enter hours.</p>
            )}
            {(newPost.shift_filter === 'DS' || newPost.shift_filter === 'BOTH') && (
              <div className="min-w-0 flex flex-wrap items-center gap-1.5 text-xs">
                <span className="shrink-0 w-7 text-[10px] font-bold rounded px-1.5 py-0.5 bg-sky-100 text-sky-700 text-center">DS</span>
                <input type="time" value={newPost.ds_start} onChange={e => setNewPost({ ...newPost, ds_start: e.target.value })}
                  className={cn(TAP_MD, 'border rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]')} />
                <span className="text-zinc-400">→</span>
                <input type="time" value={newPost.ds_end} onChange={e => setNewPost({ ...newPost, ds_end: e.target.value })}
                  className={cn(TAP_MD, 'border rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]')} />
              </div>
            )}
            {(newPost.shift_filter === 'NS' || newPost.shift_filter === 'BOTH') && (
              <div className="min-w-0 flex flex-wrap items-center gap-1.5 text-xs">
                <span className="shrink-0 w-7 text-[10px] font-bold rounded px-1.5 py-0.5 bg-violet-100 text-violet-700 text-center">NS</span>
                <input type="time" value={newPost.ns_start} onChange={e => setNewPost({ ...newPost, ns_start: e.target.value })}
                  className={cn(TAP_MD, 'border rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]')} />
                <span className="text-zinc-400">→</span>
                <input type="time" value={newPost.ns_end} onChange={e => setNewPost({ ...newPost, ns_end: e.target.value })}
                  className={cn(TAP_MD, 'border rounded px-1.5 py-0.5 text-base md:text-xs w-[100px]')} />
              </div>
            )}
            {newPost.post_type === 'temporary' && !fieldsCheck.ok && (
              <p className="text-[11px] text-amber-700">{fieldsCheck.error}</p>
            )}
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => { setAdding(false); setNewPost(freshNewPost('permanent')); }}
              className={cn(TAP_MD, 'text-xs bg-zinc-100 px-2 py-1 rounded')}>Cancel</button>
            <button type="button" onClick={onCreate} disabled={!canCreate}
              className={cn(TAP_MD, 'text-xs bg-emerald-600 text-white px-2 py-1 rounded hover:bg-emerald-700 disabled:opacity-40')}>Create</button>
          </div>
        </div>
      )}

      <table className="w-full text-xs border-collapse">
        <thead className="text-zinc-500">
          <tr>
            <th className="px-2 py-1 text-left">Order</th>
            <th className="px-2 py-1 text-left">Code</th>
            <th className="px-2 py-1 text-left">Name</th>
            <th className="px-2 py-1 text-left">Shift</th>
            <th className="px-2 py-1 text-left">Type</th>
            <th className="px-2 py-1 text-left">Days</th>
            <th className="px-2 py-1 text-left">Cmd Role</th>
            <th className="px-2 py-1"></th>
          </tr>
        </thead>
        <tbody>
          {activePosts.map((p, i) => (
            <PostRowEditor key={p.id} post={p as any}
              isFirst={i === 0} isLast={i === activePosts.length - 1} />
          ))}
        </tbody>
      </table>
    </section>
  );
}
