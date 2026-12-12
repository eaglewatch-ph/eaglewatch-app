// app/dashboard/admin/manhour/dar/DarHeroStats.tsx
'use client';

import Link from 'next/link';
import { useUrlParams } from '@/lib/use-url-params';
import type { DarDashboardRow } from '@/lib/dar/list-dar-rows';
import {
  DAYS_WITHOUT_RED,
  DAYS_WITHOUT_UNAVAILABLE_WARNING,
  meetsDaysWithoutFilter,
} from '@/lib/dar/days-without';
import { cn } from '@/lib/utils';
import { TAP_MD } from '@/lib/ui/tap-target';

export function DarHeroStats({
  rows,
  withoutActive = false,
}: {
  /** ALL loaded rows: the tiles never shrink when the "days without" filter is on. */
  rows: DarDashboardRow[];
  /** The server-read `without` filter is on (passed down so a full navigation re-renders). */
  withoutActive?: boolean;
}) {
  // The href is only a render-time snapshot (kept for modifier/middle-click and open-in-new-tab). A plain click
  // goes through writeParams at click time, exactly like the sibling filter chips, so it (a) starts from the
  // query as it is BECOMING (a chip's not-yet-landed change is kept) and (b) registers its own pending state
  // (a chip clicked while this navigation is in flight keeps without=3).
  const { hrefWith, writeParams } = useUrlParams();

  const enrolled = rows.filter(r => r.is_dar_enabled);
  const submitted = enrolled.filter(r => r.dar_status === 'submitted').length;
  const draft = enrolled.filter(r => r.dar_status === 'draft').length;
  const notStarted = enrolled.filter(r => r.dar_status === 'not_started').length;
  const overdue = enrolled.filter(r => r.dar_status === 'past_deadline').length;
  // Sub-detachments and never-filed sites are never "counted with a number", so they are not here.
  const withoutCount = rows.filter(r => meetsDaysWithoutFilter(r, DAYS_WITHOUT_RED)).length;
  const withoutUnavailable = rows.some(r => r.days_without_state === 'unavailable');

  if (enrolled.length === 0) return null;

  // `without` is read by the server (it decides which rows the page shows), so the tile is a real
  // navigation link, never a shallow write. Other params are kept as they are.
  const toggleWithout = (next: URLSearchParams) => {
    if (withoutActive) next.delete('without');
    else next.set('without', String(DAYS_WITHOUT_RED));
  };
  const withoutHref = hrefWith(toggleWithout);
  const onWithoutClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    // Leave modified / non-primary clicks to the browser (new tab, new window, download).
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    writeParams(toggleWithout, { push: true });
  };
  // Red only when there is something to chase; a healthy 0 (or unknown "—") stays neutral.
  const withoutTone = !withoutUnavailable && withoutCount > 0
    ? 'bg-red-50 text-red-900 border-red-200 hover:border-red-400'
    : 'bg-zinc-50 text-zinc-700 border-zinc-200 hover:border-zinc-400';

  const cards = [
    { label: 'Submitted',  value: submitted,  tone: 'bg-emerald-50 text-emerald-900 border-emerald-200' },
    { label: 'Draft',      value: draft,      tone: 'bg-amber-50 text-amber-900 border-amber-200' },
    { label: 'Not started', value: notStarted, tone: 'bg-rose-50 text-rose-900 border-rose-200' },
    { label: 'Past deadline', value: overdue, tone: 'bg-orange-50 text-orange-900 border-orange-200' },
  ];

  return (
    <section className="space-y-2">
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        {cards.map(c => (
          <div key={c.label} className={`rounded-lg border p-4 ${c.tone}`}>
            <div className="text-2xl font-semibold">{c.value}</div>
            <div className="text-xs uppercase tracking-wide mt-1">{c.label}</div>
          </div>
        ))}
        <Link
          href={withoutHref}
          onClick={onWithoutClick}
          aria-current={withoutActive ? 'true' : undefined}
          title={withoutActive ? 'Showing only these sites — click to show all' : 'Click to show only these sites'}
          className={cn(
            'col-span-2 md:col-span-1 rounded-lg border p-4 block',
            withoutTone,
            withoutActive && 'ring-2 ring-red-500 border-red-500',
            TAP_MD,
          )}
        >
          <div className="text-2xl font-semibold">{withoutUnavailable ? '—' : withoutCount}</div>
          <div className="text-xs uppercase tracking-wide mt-1">Sites ≥{DAYS_WITHOUT_RED} days without DAR</div>
          {withoutActive && <div className="text-[10px] mt-0.5">Filtering — click to clear</div>}
        </Link>
      </div>
      {withoutUnavailable && (
        <p className="text-xs text-amber-800" role="status">{DAYS_WITHOUT_UNAVAILABLE_WARNING}</p>
      )}
    </section>
  );
}
