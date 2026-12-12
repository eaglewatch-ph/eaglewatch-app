'use client';
// app/dashboard/admin/manhour/dar/DarReadinessBanner.tsx
//
// The gap this exists to close: enrolling a detachment in DAR is necessary and
// nowhere near sufficient. A site also needs active posts, at least one
// assigned supervisor who can actually sign in, and duty windows. Before this
// banner, a site missing any of those looked identical to a working one on
// this dashboard — which is how enabled sites sat unusable for months.
//
// Each chip deep-links to the exact tab that fixes the specific gap.

import Link from 'next/link';
import type { DarDashboardRow } from '@/lib/dar/list-dar-rows';
import { TAP_MD } from '@/lib/ui/tap-target';
import { cn } from '@/lib/utils';

export function DarReadinessBanner({ rows }: { rows: DarDashboardRow[] }) {
  // Only enrolled sites, and only the ones that cannot be encoded at all.
  // A site that is merely missing duty windows is a softer problem — it gets
  // its own line below rather than the headline count.
  const enrolled = rows.filter((r) => r.is_dar_enabled);
  const blocked = enrolled.filter(
    (r) => r.readiness.state === 'no_posts' || r.readiness.state === 'no_access',
  );
  // Not blocked — queued. A submitted post proposal means a supervisor
  // already acted; the site is waiting on an admin decision, not stuck.
  const awaitingApproval = enrolled.filter((r) => r.readiness.state === 'awaiting_approval');
  const missingWindows = enrolled.filter((r) => r.readiness.missingDutyWindows);

  if (blocked.length === 0 && awaitingApproval.length === 0 && missingWindows.length === 0) return null;

  return (
    <section
      className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3"
      aria-labelledby="dar-readiness-heading"
    >
      {blocked.length > 0 && (
        <>
          <h2 id="dar-readiness-heading" className="text-sm font-semibold text-amber-900">
            {blocked.length} enrolled {blocked.length === 1 ? 'site cannot' : 'sites cannot'} be encoded
          </h2>
          <p className="mt-0.5 text-xs text-amber-800">
            DAR is switched on, but the site is missing something a supervisor needs
            before they can file. Nobody should be briefed to use it until these clear.
          </p>
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {blocked.map((r) => {
              const noPosts = r.readiness.state === 'no_posts';
              const href = noPosts
                ? `/dashboard/admin/clients/detachments/${r.detachment_id}/posts`
                : `/dashboard/admin/clients/detachments/${r.detachment_id}?tab=supervisors`;
              return (
                <li key={r.detachment_id}>
                  <Link
                    href={href}
                    className={cn(
                      TAP_MD,
                      'inline-flex items-center gap-1.5 rounded-full border border-amber-300 bg-white px-2.5 py-1 text-xs text-amber-900 hover:bg-amber-100',
                    )}
                  >
                    <span className="font-medium">{r.detachment_name}</span>
                    <span className="text-amber-700">
                      {noPosts
                        ? 'no posts'
                        : `nobody can open (${r.readiness.assigned} assigned)`}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </>
      )}

      {awaitingApproval.length > 0 && (
        <div className={blocked.length > 0 ? 'mt-2.5 border-t border-amber-200 pt-2' : ''}>
          <h2
            id={blocked.length === 0 ? 'dar-readiness-heading' : undefined}
            className="text-sm font-semibold text-sky-900"
          >
            {awaitingApproval.length} {awaitingApproval.length === 1 ? 'site' : 'sites'} waiting on
            your approval
          </h2>
          <p className="mt-0.5 text-xs text-sky-800">
            A supervisor submitted a post proposal for these sites — review and approve it to
            unblock encoding.
          </p>
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {awaitingApproval.map((r) => (
              <li key={r.detachment_id}>
                <Link
                  href={`/dashboard/admin/clients/idof/post-proposals?det=${r.detachment_id}`}
                  className={cn(
                    TAP_MD,
                    'inline-flex items-center gap-1.5 rounded-full border border-sky-300 bg-white px-2.5 py-1 text-xs text-sky-900 hover:bg-sky-100',
                  )}
                >
                  <span className="font-medium">{r.detachment_name}</span>
                  {r.readiness.canOpen + r.readiness.coverageCanOpen === 0 ? (
                    // awaiting_approval outranks no_access, so this chip is the ONLY place the
                    // second problem is still visible. Approving posts for a site nobody can
                    // sign in to does not make it usable — say so here rather than let the queue
                    // imply that one click finishes the job. Three of the four zero-post
                    // DAR sites were in exactly this state on 2026-09-15.
                    <span className="text-rose-700">approve + still nobody can sign in</span>
                  ) : (
                    <span className="text-sky-700">pending approval</span>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}

      {missingWindows.length > 0 && (
        <p className={blocked.length > 0 ? 'mt-2.5 border-t border-amber-200 pt-2 text-xs text-amber-800' : 'text-xs text-amber-800'}>
          <span className="font-medium">
            {missingWindows.length} {missingWindows.length === 1 ? 'site has' : 'sites have'} no duty
            windows set
          </span>{' '}
          — encodable, but times will not pre-fill:{' '}
          {missingWindows.map((r, i) => (
            <span key={r.detachment_id}>
              {i > 0 && ', '}
              {/* tap-ok: inline prose link mid-sentence — min-height does not
                  apply to an inline box, and the actionable targets on this
                  banner are the chips above, which carry TAP_MD. */}
              <Link
                href={`/dashboard/admin/clients/detachments/${r.detachment_id}?tab=manhours`}
                className="underline hover:text-amber-900"
              >
                {r.detachment_name}
              </Link>
            </span>
          ))}
        </p>
      )}
    </section>
  );
}
