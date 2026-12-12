// app/dashboard/admin/manhour/dar/DarFilters.tsx
'use client';

import { useSearchParams } from 'next/navigation';
import { useUrlParams } from '@/lib/use-url-params';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target';
import { addDaysPHT } from '@/lib/datetime/pht';
import { DAYS_WITHOUT_RED } from '@/lib/dar/days-without';

const ALL_STATUSES = ['submitted', 'draft', 'not_started', 'overshoot_blocked', 'past_deadline'] as const;
const ALL_CLIENTS = ['mcdonalds', 'planet-sports', 'generic'] as const;
const BATCH_NUMBERS = Array.from({ length: 15 }, (_, i) => i + 1);

const STATUS_LABELS: Record<typeof ALL_STATUSES[number], string> = {
  submitted: 'Submitted',
  draft: 'Draft',
  not_started: 'Not started',
  overshoot_blocked: 'Overshoot',
  past_deadline: 'Past deadline',
};

const CLIENT_LABELS: Record<typeof ALL_CLIENTS[number], string> = {
  mcdonalds: 'McDo',
  'planet-sports': 'Planet Sports',
  generic: 'Generic',
};

export function DarFilters({
  currentDate,
  today,
}: {
  currentDate: string;
  // Server-computed todayPHT() — the UTC date here sent "Today" to yesterday
  // between 00:00 and 08:00 PHT.
  today: string;
}) {
  const params = useSearchParams();
  const { writeParams } = useUrlParams();

  const update = (key: string, value: string | null) => {
    writeParams((next) => {
      if (value === null || value === '') next.delete(key);
      else next.set(key, value);
    });
  };

  const toggleListParam = (key: string, value: string) => {
    const current = (params.get(key) ?? '').split(',').filter(Boolean);
    const has = current.includes(value);
    const next = has ? current.filter(v => v !== value) : [...current, value];
    update(key, next.length === 0 ? null : next.join(','));
  };

  const selectedBatches = (params.get('batch') ?? '').split(',').filter(Boolean);
  const selectedStatuses = (params.get('status') ?? '').split(',').filter(Boolean);
  const selectedClients = (params.get('client') ?? '').split(',').filter(Boolean);
  const enrollment = params.get('enrollment') ?? 'enrolled-only';
  // Only `without=3` is honoured by the page; any other value is ignored there, so ignored here too.
  const withoutActive = params.get('without') === String(DAYS_WITHOUT_RED);

  const yesterday = addDaysPHT(today, -1);

  return (
    <section className="space-y-3 rounded-lg border border-zinc-200 bg-white p-4">
      {/* Date — single + quick pills */}
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-sm font-medium text-zinc-700">Date:</label>
        <input
          type="date"
          value={currentDate}
          onChange={(e) => {
            const v = e.target.value;
            // Only navigate on a fully-formed YYYY-MM-DD (guards against
            // partial-keystroke onChange firing in Safari/Firefox).
            if (/^\d{4}-\d{2}-\d{2}$/.test(v)) update('date', v);
          }}
          className={cn('border border-zinc-300 rounded px-2 py-1 text-base md:text-sm', TAP_MD)}
        />
        <Button type="button" variant="ghost" size="sm" onClick={() => update('date', today)} className={TAP_MD}>
          Today
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => update('date', yesterday)} className={TAP_MD}>
          Yesterday
        </Button>
      </div>

      {/* Batch chips */}
      <div className="flex flex-wrap items-center gap-1.5">
        <label className="text-sm font-medium text-zinc-700 mr-1">Batch:</label>
        {BATCH_NUMBERS.map(n => {
          const isSelected = selectedBatches.includes(String(n));
          return (
            <button
              key={n}
              type="button"
              onClick={() => toggleListParam('batch', String(n))}
              className={cn(
                'text-xs px-2 py-0.5 rounded-full border',
                isSelected
                  ? 'bg-zinc-900 text-white border-zinc-900'
                  : 'bg-white text-zinc-700 border-zinc-300 hover:border-zinc-500',
                TAP_MD,
              )}
            >
              B{n}
            </button>
          );
        })}
      </div>

      {/* Status + Client + Enrollment row */}
      <div className="flex flex-wrap gap-x-6 gap-y-2 items-center">
        <div className="flex items-center gap-1.5 flex-wrap">
          <label className="text-sm font-medium text-zinc-700">Status:</label>
          {ALL_STATUSES.map(s => {
            const isSelected = selectedStatuses.includes(s);
            return (
              <button
                key={s}
                type="button"
                onClick={() => toggleListParam('status', s)}
                className={cn(
                  'text-xs px-2 py-0.5 rounded-full border',
                  isSelected ? 'bg-zinc-900 text-white border-zinc-900' : 'bg-white text-zinc-700 border-zinc-300',
                  TAP_MD,
                )}
              >
                {STATUS_LABELS[s]}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <label className="text-sm font-medium text-zinc-700">Client:</label>
          {ALL_CLIENTS.map(c => {
            const isSelected = selectedClients.includes(c);
            return (
              <button
                key={c}
                type="button"
                onClick={() => toggleListParam('client', c)}
                className={cn(
                  'text-xs px-2 py-0.5 rounded-full border',
                  isSelected ? 'bg-zinc-900 text-white border-zinc-900' : 'bg-white text-zinc-700 border-zinc-300',
                  TAP_MD,
                )}
              >
                {CLIENT_LABELS[c]}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1.5">
          <label className="text-sm font-medium text-zinc-700">Show:</label>
          <select
            value={enrollment}
            onChange={(e) => update('enrollment', e.target.value)}
            className={cn('border border-zinc-300 rounded px-2 py-1 text-base md:text-xs', TAP_SELECT_MD)}
          >
            <option value="enrolled-only">Enrolled only</option>
            <option value="not-enrolled-only">Not enrolled</option>
            <option value="all">All</option>
          </select>
        </div>
      </div>

      {/* Active filter chips summary */}
      {(selectedBatches.length > 0 || selectedStatuses.length > 0 || selectedClients.length > 0 || enrollment !== 'enrolled-only' || withoutActive) && (
        <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-zinc-100">
          <span className="text-xs text-zinc-500">Active:</span>
          {selectedBatches.map(b => (
            <Badge key={`b-${b}`} variant="secondary" className="text-xs">B{b}</Badge>
          ))}
          {selectedStatuses.map(s => (
            <Badge key={`s-${s}`} variant="secondary" className="text-xs">
              {STATUS_LABELS[s as typeof ALL_STATUSES[number]] ?? s}
            </Badge>
          ))}
          {selectedClients.map(c => (
            <Badge key={`c-${c}`} variant="secondary" className="text-xs">
              {CLIENT_LABELS[c as typeof ALL_CLIENTS[number]] ?? c}
            </Badge>
          ))}
          {enrollment !== 'enrolled-only' && (
            <Badge variant="secondary" className="text-xs">
              Show: {enrollment === 'all' ? 'All' : 'Not enrolled'}
            </Badge>
          )}
          {withoutActive && (
            <Badge variant="secondary" className="text-xs">≥{DAYS_WITHOUT_RED} days without DAR</Badge>
          )}
          <Button
            type="button" variant="ghost" size="sm"
            className={cn('text-xs ml-2', TAP_MD)}
            onClick={() => writeParams((next) => {
              // Every key this page reads (page.tsx's `SearchParams` type):
              // date/batch/status/client/enrollment (set by this component) +
              // without (set by the hero tile link) +
              // detachment (set by an external link, e.g. discipline-cases).
              next.delete('date');
              next.delete('batch');
              next.delete('status');
              next.delete('client');
              next.delete('enrollment');
              next.delete('detachment');
              next.delete('without');
            })}
          >
            Clear all
          </Button>
        </div>
      )}
    </section>
  );
}
