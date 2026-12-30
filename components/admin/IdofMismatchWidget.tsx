import Link from 'next/link';
import { authorizedGdsForDate } from '@/app/dashboard/admin/master-lists/stores/duty-utils';
import { buildIdofMatchState, loadIdofMatchState } from '@/lib/post-proposals/match-state';
import { getRequestTodayPHT } from '@/lib/datetime/request-now';
import { WEEKDAYS, type Weekday } from '@/lib/post-proposals/types';
import type { LivePost } from '@/lib/post-proposals/types';
import type { IdofEntry } from '@/types/master-lists';
import { TAP_MD } from '@/lib/ui/tap-target';
import { cn } from '@/lib/utils';

type Status = 'match' | 'shortfall' | 'overshoot';

function statusFor(perm: number, temp: number, idofPerm: number, idofTotal: number): Status {
  if (perm > idofPerm) return 'overshoot';
  if (perm + temp < idofTotal) return 'shortfall';
  return 'match';
}

function statusLabel(s: Status, perm: number, temp: number, idofPerm: number, idofTotal: number): string {
  if (s === 'overshoot') return `Exceeds IDOF permanent (${perm} perm > ${idofPerm} authorized)`;
  if (s === 'shortfall') return `Short of IDOF total (${perm}+${temp}=${perm+temp} deployable < ${idofTotal} authorized)`;
  return `Matches IDOF (${perm}+${temp} deployable, ${idofPerm} perm / ${idofTotal} total authorized)`;
}

export async function IdofMismatchWidget({
  detachmentId,
  preloaded,
}: {
  detachmentId: string;
  /** When the caller already loaded this detachment's live posts / IDOF
   *  ledger / open-proposal existence for its own use (e.g. the Posts page
   *  loading them for ProposalEditor), pass them here so the widget builds
   *  its state with buildIdofMatchState instead of re-reading
   *  detachment_posts / idof_entries / detachment_post_proposals a second
   *  time in the same render. */
  preloaded?: { live: LivePost[]; idofs: IdofEntry[]; openProposal: boolean };
}) {
  // One read, via loadIdofMatchState — it already carries the live posts /
  // IDOF rows cmp was computed from (server-only, throws on a failed read),
  // so the grid below reuses those instead of re-querying detachment_posts /
  // idof_entries a second time. loadIdofMatchState itself keeps throwing
  // (Task 8's server action wants the real error) — this widget is an
  // ancillary card mounted on the detachment/IDOF pages, so an unhandled
  // throw here would escape to app/dashboard/admin/error.tsx and blank the
  // whole page. Match Doc201RollupCard's pattern: catch, log, degrade.
  //
  // With `preloaded`, there is nothing to read — buildIdofMatchState is a
  // pure function over rows the caller already has, so no try/catch is
  // needed (there is no query here that can fail).
  let state: Awaited<ReturnType<typeof loadIdofMatchState>>;
  if (preloaded) {
    state = buildIdofMatchState(preloaded.live, preloaded.idofs, preloaded.openProposal, getRequestTodayPHT());
  } else {
    try {
      state = await loadIdofMatchState(detachmentId);
    } catch (err) {
      console.error('[IdofMismatchWidget] failed to load match state', { detachmentId, error: err });
      return (
        <section className="rounded-xl border border-gray-200 bg-white p-3 text-sm">
          <h3 className="font-semibold mb-2">Pool ↔ IDOF status (per day-of-week)</h3>
          <p className="text-zinc-600">Couldn&apos;t load the IDOF comparison — try refreshing the page.</p>
        </section>
      );
    }
  }
  const { cmp, hasPermanentPosts, hasInactivePostsOnly, idofInForce, hasIdofRows, openProposal, live, idofs } = state;

  // Same semantics as the old direct `.eq('is_active', true)` read: only
  // active posts count for the empty state and the temp-post grid below.
  const activePosts = live.filter(p => p.is_active);

  // Empty-state: avoid a misleading 7-row "all match" grid for unconfigured detachments.
  if (activePosts.length === 0) {
    // Truly no posts at all (hasInactivePostsOnly is false whenever live is
    // empty) — unchanged from before this site ever had post rows.
    if (!hasInactivePostsOnly) {
      return (
        <section className="rounded-xl border border-gray-200 bg-white p-3 text-sm">
          <h3 className="font-semibold mb-2">Pool ↔ IDOF status (per day-of-week)</h3>
          <p className="text-zinc-600">No posts configured yet — set up the pool first.</p>
        </section>
      );
    }
    // Posts exist but every one of them is inactive — draftToMatchIdof can
    // still seed a fresh draft here (it filters to active permanent posts
    // for what it EDITS, but reserves every post's code, active or not, so
    // the new posts never collide with a dead post's code). With no
    // permanent IDOF in force there's nothing to draft against, so this
    // stays a plain statement with no link — same precedent as the
    // !idofInForce branch of the mismatch banner below.
    // Precedence — same order as the mismatch banner below and everywhere
    // else in this feature: open proposal > IDOF in force > plain text. An
    // open proposal wins even with no permanent IDOF in force (checking
    // `!idofInForce` first, as this used to, hid "Proposal waiting →" for
    // that combination).
    return (
      <section className="rounded-xl border border-gray-200 bg-white p-3 text-sm">
        <h3 className="font-semibold mb-2">Pool ↔ IDOF status (per day-of-week)</h3>
        {openProposal ? (
          <div className="rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900 flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-medium">All posts at this site are inactive.</span>
            <Link className={cn(TAP_MD, 'inline-flex items-center underline')} href={`/dashboard/admin/clients/detachments/${detachmentId}/posts`}>
              Proposal waiting →
            </Link>
          </div>
        ) : idofInForce ? (
          <>
            <div className="rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900 flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-medium">All posts at this site are inactive.</span>
              <Link className={cn(TAP_MD, 'inline-flex items-center underline')} href={`/dashboard/admin/clients/detachments/${detachmentId}/posts?match=idof`}>
                Draft a proposal to match →
              </Link>
            </div>
            <p className="text-xs text-gray-500 mt-2">
              The draft adds new posts with new codes. To bring an inactive post back with its own code, use Reactivate on the posts page.
            </p>
          </>
        ) : (
          <p className="text-zinc-600">All posts at this site are inactive.</p>
        )}
      </section>
    );
  }
  if (!hasIdofRows) {
    return (
      <section className="rounded-xl border border-gray-200 bg-white p-3 text-sm">
        <h3 className="font-semibold mb-2">Pool ↔ IDOF status (per day-of-week)</h3>
        <p className="text-zinc-600">No IDOF entries on file — file an IDOF to see pool vs authorized counts.</p>
      </section>
    );
  }

  // Permanent posts/authorized numbers come from cmp.cells (loadIdofMatchState)
  // so they can never disagree with the mismatch banner above the grid.
  // Temporary counts/authorization are computed here, on the SAME sample
  // dates cmp.cells used, so the two halves of each row agree too — and only
  // over active posts, matching the old read's `.eq('is_active', true)`.
  const rows = WEEKDAYS.map((dow: Weekday) => {
    const dsCell = cmp.cells.find(c => c.shift === 'DS' && c.dow === dow)!;
    const nsCell = cmp.cells.find(c => c.shift === 'NS' && c.dow === dow)!;

    const visiblePosts = activePosts.filter(p => (p.days_active ?? []).includes(dow));
    const dsTemp = visiblePosts.filter(p => p.post_type === 'temporary' && ['DS', 'BOTH'].includes(p.shift_filter)).length;
    const nsTemp = visiblePosts.filter(p => p.post_type === 'temporary' && ['NS', 'BOTH'].includes(p.shift_filter)).length;

    const dsIdofTemp = authorizedGdsForDate(idofs, dsCell.sampleDate, 'day', 'temporary');
    const dsIdofTotal = dsCell.authorized + dsIdofTemp;
    const nsIdofTemp = authorizedGdsForDate(idofs, nsCell.sampleDate, 'night', 'temporary');
    const nsIdofTotal = nsCell.authorized + nsIdofTemp;

    return {
      dow,
      ds: { perm: dsCell.posts, temp: dsTemp, idofPerm: dsCell.authorized, idofTotal: dsIdofTotal, status: statusFor(dsCell.posts, dsTemp, dsCell.authorized, dsIdofTotal) },
      ns: { perm: nsCell.posts, temp: nsTemp, idofPerm: nsCell.authorized, idofTotal: nsIdofTotal, status: statusFor(nsCell.posts, nsTemp, nsCell.authorized, nsIdofTotal) },
    };
  });

  const dotFor = (s: Status, label: string) => {
    const cls = s === 'match' ? 'text-emerald-600' : s === 'shortfall' ? 'text-amber-600' : 'text-rose-600';
    const glyph = s === 'match' ? '✓' : s === 'shortfall' ? '⚠' : '✗';
    return (
      <span className={cls} title={label}>
        <span aria-hidden>{glyph}</span>
        <span className="sr-only">{label}</span>
      </span>
    );
  };

  return (
    <section className="rounded-xl border border-gray-200 bg-white p-3 text-sm">
      <h3 className="font-semibold mb-2">Pool ↔ IDOF status (per day-of-week)</h3>

      {hasPermanentPosts && cmp.mismatch && (
        <div className="mb-2 rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="font-medium">Posts don&apos;t match the IDOF</span>
          <span>Day shift {cmp.summary.DS} · Night shift {cmp.summary.NS}</span>
          {openProposal ? (
            <Link className={cn(TAP_MD, 'inline-flex items-center underline')} href={`/dashboard/admin/clients/detachments/${detachmentId}/posts`}>
              Proposal waiting →
            </Link>
          ) : idofInForce ? (
            <Link className={cn(TAP_MD, 'inline-flex items-center underline')} href={`/dashboard/admin/clients/detachments/${detachmentId}/posts?match=idof`}>
              Draft a proposal to match →
            </Link>
          ) : (
            <span>No permanent IDOF in force over the next 7 days.</span>
          )}
        </div>
      )}

      <table className="w-full text-xs">
        <thead className="text-zinc-500">
          <tr>
            <th className="text-left py-1">DOW</th>
            <th className="text-left py-1">DS (perm / total / IDOF)</th>
            <th className="text-center py-1">DS</th>
            <th className="text-left py-1 pl-4">NS (perm / total / IDOF)</th>
            <th className="text-center py-1">NS</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.dow} className="border-t">
              <td className="py-1 capitalize">{r.dow}</td>
              <td className="py-1">{r.ds.perm} / {r.ds.perm + r.ds.temp} / {r.ds.idofTotal}</td>
              <td className="py-1 text-center">{dotFor(r.ds.status, statusLabel(r.ds.status, r.ds.perm, r.ds.temp, r.ds.idofPerm, r.ds.idofTotal))}</td>
              <td className="py-1 pl-4">{r.ns.perm} / {r.ns.perm + r.ns.temp} / {r.ns.idofTotal}</td>
              <td className="py-1 text-center">{dotFor(r.ns.status, statusLabel(r.ns.status, r.ns.perm, r.ns.temp, r.ns.idofPerm, r.ns.idofTotal))}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-gray-500 mt-2">Compared with the IDOF in force over the next 7 days.</p>
    </section>
  );
}
