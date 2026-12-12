'use client';

import { useMemo } from 'react';

const DAYS = ['monday','tuesday','wednesday','thursday','friday','saturday','sunday'] as const;

type Post = {
  shift_filter: 'DS' | 'NS' | 'BOTH';
  post_type: 'permanent' | 'temporary';
  days_active: string[];
  is_active: boolean;
};

export function PoolPreview({ posts, idofs: _idofs }: { posts: Post[]; idofs: any[] }) {
  // Note: a full per-DOW × shift accurate preview needs the IDOF helper.
  // For this client-side widget, we approximate from days_active + post_type
  // (the precise IDOF reconciliation lives in IdofMismatchWidget, which is server-side).
  const counts = useMemo(() => DAYS.map(dow => {
    const visible = posts.filter(p => p.is_active && p.days_active.includes(dow));
    const dsCount = visible.filter(p => ['DS','BOTH'].includes(p.shift_filter)).length;
    const nsCount = visible.filter(p => ['NS','BOTH'].includes(p.shift_filter)).length;
    return { dow, dsCount, nsCount };
  }), [posts]);

  return (
    <section className="border rounded-lg p-3 bg-white text-sm">
      <h3 className="font-semibold mb-2">Today's render preview (active posts × DOW)</h3>
      <table className="text-xs">
        <thead className="text-zinc-500">
          <tr><th className="px-2 py-1 text-left">DOW</th><th className="px-2 py-1">DS</th><th className="px-2 py-1">NS</th></tr>
        </thead>
        <tbody>
          {counts.map(c => (
            <tr key={c.dow} className="border-t">
              <td className="px-2 py-1 capitalize">{c.dow}</td>
              <td className="px-2 py-1 text-center">{c.dsCount}</td>
              <td className="px-2 py-1 text-center">{c.nsCount}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-[10px] text-zinc-500 mt-1">Updates live as you edit the pool above. For per-shift IDOF reconciliation see the "Pool ↔ IDOF status" widget.</p>
    </section>
  );
}
