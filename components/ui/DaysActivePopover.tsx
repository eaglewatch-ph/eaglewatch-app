// components/ui/DaysActivePopover.tsx
'use client';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { cn } from '@/lib/utils';
import { useState } from 'react';

const DAY_KEYS = ['monday','tuesday','wednesday','thursday','friday','saturday','sunday'] as const;
const DAY_SHORT: Record<typeof DAY_KEYS[number], string> = {
  monday: 'Mon', tuesday: 'Tue', wednesday: 'Wed', thursday: 'Thu',
  friday: 'Fri', saturday: 'Sat', sunday: 'Sun',
};
const WEEKDAYS = ['monday','tuesday','wednesday','thursday','friday'];
const WEEKENDS = ['saturday','sunday'];

/**
 * The short label for a set of active days.
 *
 * Runs of three or more consecutive days collapse to a range ("Mon–Sat"), which
 * is the same shape the paste parser already accepts as INPUT. Two-day runs are
 * listed, because "Mon, Tue" is no longer than "Mon–Tue" and reads better.
 *
 * This is a display width decision as much as a wording one: the six-day set
 * spells out to 27 characters, which is wider than the column the phone layout
 * gives it — see the min-w-0 comment in ProposalCard. The range form is 7.
 *
 * Days are ordered Mon-first and runs do NOT wrap around the end of the week:
 * a week is read left to right, so Sun+Mon stays "Mon, Sun".
 */
export function formatDaysActive(days: string[]): string {
  if (days.length === 0) return '⚠ No days';
  if (days.length === 7) return 'Daily';
  const set = new Set(days);
  if (WEEKDAYS.every(d => set.has(d)) && WEEKENDS.every(d => !set.has(d))) return 'Weekdays';
  if (WEEKENDS.every(d => set.has(d)) && WEEKDAYS.every(d => !set.has(d))) return 'Weekends';

  const runs: (typeof DAY_KEYS[number])[][] = [];
  for (const d of DAY_KEYS) {
    if (!set.has(d)) { runs.push([]); continue; }
    const last = runs[runs.length - 1];
    if (last && last.length > 0) last.push(d);
    else runs.push([d]);
  }
  return runs
    .filter(r => r.length > 0)
    .map(r => (r.length >= 3
      ? `${DAY_SHORT[r[0]]}–${DAY_SHORT[r[r.length - 1]]}`
      : r.map(d => DAY_SHORT[d]).join(', ')))
    .join(', ');
}

export function DaysActivePopover({
  value,
  onChange,
  disabled = false,
  className,
}: {
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  /**
   * Extra classes for the trigger. Ranging keeps most labels short, but an
   * alternating set still spells out ("Mon, Wed, Fri, Sun"), so a caller that
   * renders this inside a fixed-width box passes `w-full` here and `min-w-0`
   * on the box — see the comment on the truncating span below.
   */
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const label = formatDaysActive(value);
  const isEmpty = value.length === 0;

  const toggle = (day: string) => {
    if (value.includes(day)) onChange(value.filter(d => d !== day));
    else onChange([...value, day]);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          className={cn(isEmpty ? 'text-amber-700 border-amber-300' : '', className)}
        >
          {/* The label must be allowed to shrink, or the trigger is as wide as
              its longest possible text and overflows whatever box it is in.
              `truncate` also sets overflow:hidden, which is what gives this flex
              item a 0 min-width — without it, `w-full` on the trigger is
              overridden by the text's own intrinsic minimum. */}
          <span className="truncate">{label}</span>
          <span aria-hidden className="ml-1 shrink-0 opacity-50">▾</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-3">
        <div className="flex gap-1 mb-3">
          <Button type="button" size="sm" variant="secondary" onClick={() => onChange([...DAY_KEYS])}>
            Daily
          </Button>
          <Button type="button" size="sm" variant="secondary" onClick={() => onChange([...WEEKDAYS])}>
            Weekdays
          </Button>
          <Button type="button" size="sm" variant="secondary" onClick={() => onChange([...WEEKENDS])}>
            Weekends
          </Button>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {DAY_KEYS.map(d => (
            <label key={d} className="flex items-center gap-2 text-sm cursor-pointer">
              <Checkbox
                checked={value.includes(d)}
                onCheckedChange={() => toggle(d)}
              />
              {DAY_SHORT[d]}
            </label>
          ))}
        </div>
        {isEmpty && (
          <p className="mt-3 text-xs text-amber-700">
            Post will be hidden from DAR — pick at least one day.
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}
