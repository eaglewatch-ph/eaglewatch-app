// "History" tab of the DAR dashboard: every time-record source flip, read-only (a sound-off replaced by a DAR and back, a prior record kept, a closed-pay
// hold the office decided). Filters live in the page's search params (hist_site, hist_from, hist_to, hist_source, hist_page) as a plain GET form, so a link is
// shareable and no client fetch is added. The only button is "Open the time record" (same rule as the Held tab: Manhour DMC viewers only).
import Link from 'next/link';
import type { HistoryFilters, HistoryRow } from '@/lib/dar/source-conflict-history';
import { HISTORY_PAGE_SIZE, historyChip, hoursText, inOutText, sourceLabel } from '@/lib/dar/closed-hold-text';
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target';
import { StatusChip } from '@/components/ui/status-chip';
import { PhtDate } from '@/components/datetime/PhtDate';

const PAGE_PATH = '/dashboard/admin/manhour/dar';

const side = (source: string | null, timeIn: string | null, timeOut: string | null, hours: number | null) =>
  `${sourceLabel(source)} ${inOutText(timeIn, timeOut)}, ${hoursText(hours)}`;

export function DarSourceConflictHistory({ rows, total, failed, filters, siteOptions, baseParams, timeRecordHrefs = {} }: {
  rows: HistoryRow[];
  total: number;
  failed: boolean;
  filters: HistoryFilters;
  siteOptions: { id: string; name: string }[];
  /** The page's other search params (date, filters…), carried through the form and the paging links. */
  baseParams: [string, string][];
  /** row id -> the DMC page for the time record's site and period. */
  timeRecordHrefs?: Record<string, string>;
}) {
  const hrefFor = (page: number) => {
    const q = new URLSearchParams(baseParams);
    if (filters.site) q.set('hist_site', filters.site);
    q.set('hist_from', filters.from ?? '');
    if (filters.to) q.set('hist_to', filters.to);
    if (filters.source) q.set('hist_source', filters.source);
    q.set('hist_page', String(page));
    return `${PAGE_PATH}?${q.toString()}`;
  };
  const field = `rounded border border bg-white px-2 py-1.5 text-sm ${TAP_MD}`;
  const selectField = `rounded border border bg-white px-2 text-sm ${TAP_SELECT_MD}`;

  return (
    <div data-testid="source-conflict-history">
      <p className="text-sm text-foreground">
        Every time a time record was replaced by another source, or kept, and every closed-payroll hold the office decided. Read-only.
      </p>
      <form method="get" action={PAGE_PATH} className="mt-3 flex flex-wrap items-end gap-3 text-sm">
        {baseParams.map(([k, v], i) => <input key={`${k}-${i}`} type="hidden" name={k} value={v} />)}
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Site of the time record (held items also match the filing site)</span>
          <select name="hist_site" defaultValue={filters.site ?? ''} className={selectField}>
            <option value="">All sites</option>
            {siteOptions.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">From</span>
          <input type="date" name="hist_from" defaultValue={filters.from ?? ''} className={field} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">To</span>
          <input type="date" name="hist_to" defaultValue={filters.to ?? ''} className={field} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">Source</span>
          <select name="hist_source" defaultValue={filters.source ?? ''} className={selectField}>
            <option value="">Any</option>
            <option value="soundoff">Sound-offs</option>
            <option value="dar">DAR</option>
          </select>
        </label>
        <button type="submit" className={`rounded border px-3 py-1.5 text-sm ${TAP_MD}`}>Show</button>
      </form>
      <p className="mt-1 text-xs text-muted-foreground">Older items record only the time record&apos;s site, so a site filter finds them by that site.</p>

      {failed ? (
        <p className="mt-3 text-sm text-rose-700">History could not be loaded.</p>
      ) : rows.length === 0 ? (
        <p className="mt-3 text-sm text-foreground">No time-record conflicts in this range.</p>
      ) : (
        <ul className="mt-3 space-y-3">
          {rows.map(r => {
            const href = timeRecordHrefs[r.id];
            return (
              <li key={r.id} className="rounded-md border border bg-white p-3 text-sm">
                <div className="font-medium">
                  {r.guardName} <span className="font-normal text-muted-foreground">· <PhtDate ymd={r.workDate} /> · {r.detachmentName ?? '(removed site)'}</span>
                </div>
                <div className="mt-1 text-foreground">
                  {side(r.fromSource, r.priorTimeIn, r.priorTimeOut, r.priorHours)} → {side(r.toSource, r.newTimeIn, r.newTimeOut, r.newHours)}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <span data-testid="history-chip"><StatusChip tone="neutral">{historyChip(r)}</StatusChip></span>
                  {r.resolvedByName && <span className="text-xs text-muted-foreground">by {r.resolvedByName}</span>}
                  {href && <Link href={href} className={`rounded border px-3 py-1.5 text-sm ${TAP_MD} inline-flex items-center`}>Open the time record</Link>}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <nav className="mt-3 flex gap-3 text-sm" aria-label="History pages">
        {filters.page > 1 && <Link href={hrefFor(filters.page - 1)} className={`underline ${TAP_MD} inline-flex items-center`}>Newer</Link>}
        {filters.page * HISTORY_PAGE_SIZE < total && <Link href={hrefFor(filters.page + 1)} className={`underline ${TAP_MD} inline-flex items-center`}>Older</Link>}
      </nav>
    </div>
  );
}
