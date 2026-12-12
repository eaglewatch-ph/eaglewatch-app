'use client';

import Link from 'next/link';
import { cn } from '@/lib/utils';
import { TAP_MD } from '@/lib/ui/tap-target';
import { addDaysPHT } from '@/lib/datetime/pht';

export function DateSelector({
  detachmentId,
  currentDate,
  today,
}: {
  detachmentId: string;
  currentDate: string;
  // Server-computed todayPHT() from page.tsx. Previously read new Date()
  // (host clock, UTC digits) — never the device clock here, or a skewed
  // admin's browser can disagree with the server HTML and fail hydration.
  // Switching this from UTC to PHT is intentional (PHT is the product rule).
  today: string;
}) {
  const yesterday = addDaysPHT(today, -1);

  const linkFor = (date: string) => `/dashboard/admin/manhour/dar/${detachmentId}/${date}`;

  return (
    <div className="flex items-center gap-2 flex-wrap mb-4 text-sm">
      <span className="text-zinc-600">Date:</span>
      <input
        type="date"
        value={currentDate}
        onChange={(e) => {
          const v = e.target.value;
          // Only navigate on a fully-formed YYYY-MM-DD (guards against
          // Safari/Firefox firing onChange on partial keystrokes).
          if (/^\d{4}-\d{2}-\d{2}$/.test(v)) window.location.href = linkFor(v);
        }}
        className={cn('border border-zinc-300 rounded px-2 py-1 text-base md:text-sm', TAP_MD)}
      />
      <Link href={linkFor(today)} className={cn('text-xs px-2 py-1 rounded bg-zinc-100 hover:bg-zinc-200 inline-flex items-center', TAP_MD)}>
        Today
      </Link>
      <Link href={linkFor(yesterday)} className={cn('text-xs px-2 py-1 rounded bg-zinc-100 hover:bg-zinc-200 inline-flex items-center', TAP_MD)}>
        Yesterday
      </Link>
      <Link href={`/dashboard/admin/manhour/dar`} className={cn('text-xs px-2 py-1 rounded bg-zinc-100 hover:bg-zinc-200 ml-auto inline-flex items-center', TAP_MD)}>
        ← Dashboard
      </Link>
    </div>
  );
}
