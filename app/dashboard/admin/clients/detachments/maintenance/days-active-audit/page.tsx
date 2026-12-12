import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server';
import { requireAdmin } from '@/lib/auth';
import Link from 'next/link';

export const metadata = { title: 'Detachments — Days Active Audit' }


export const dynamic = 'force-dynamic';

type BadPostRow = {
  id: string;
  post_code: string;
  post_name: string;
  command_role: 'dc' | 'adc' | null;
  days_active: string[];
  detachment_id: string;
  detachment_name: string;
  reason: string;
};

export default async function Page() {
  await requireAdmin();
  const supabase = await createClient();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: posts } = await (supabase as any)
    .from('detachment_posts')
    .select('id, post_code, post_name, command_role, days_active, detachment_id, detachments!detachment_id(name)')
    .eq('is_active', true);

  const bad: BadPostRow[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const p of (posts ?? []) as any[]) {
    const days: string[] = p.days_active ?? [];
    if (days.length === 0) {
      bad.push({
        id: p.id,
        post_code: p.post_code,
        post_name: p.post_name,
        command_role: p.command_role,
        days_active: days,
        detachment_id: p.detachment_id,
        detachment_name: p.detachments?.name ?? '?',
        reason: 'No days active (post hidden from DAR every day)',
      });
      continue;
    }
    if (p.command_role && days.length < 7) {
      bad.push({
        id: p.id,
        post_code: p.post_code,
        post_name: p.post_name,
        command_role: p.command_role,
        days_active: days,
        detachment_id: p.detachment_id,
        detachment_name: p.detachments?.name ?? '?',
        reason: `Command role ${String(p.command_role).toUpperCase()} but only ${days.length}/7 days active`,
      });
    }
  }

  return (
    <main className={cn(WIDE_PAGE, 'py-6')}>
      <h1 className="text-2xl font-semibold mb-2">Days-active audit</h1>
      <p className="text-sm text-zinc-600 mb-6">
        Detachment posts with malformed <code>days_active</code> arrays. Empty arrays hide the post
        from DAR every day; DC/ADC posts should always cover all 7 days.
      </p>

      {bad.length === 0 ? (
        <p className="text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-4 py-3">
          ✓ No issues found. All active posts have valid days_active.
        </p>
      ) : (
        <table className="w-full text-sm border border-zinc-200 rounded">
          <thead className="bg-zinc-50">
            <tr>
              <th className="text-left px-3 py-2">Detachment</th>
              <th className="text-left px-3 py-2">Post</th>
              <th className="text-left px-3 py-2">Days active</th>
              <th className="text-left px-3 py-2">Issue</th>
              <th className="text-left px-3 py-2"></th>
            </tr>
          </thead>
          <tbody>
            {bad.map((r) => (
              <tr key={r.id} className="border-t">
                <td className="px-3 py-2">{r.detachment_name}</td>
                <td className="px-3 py-2">
                  <strong>{r.post_code}</strong> {r.post_name}
                  {r.command_role && (
                    <span className="ml-2 text-xs text-zinc-500 uppercase">
                      ({r.command_role})
                    </span>
                  )}
                </td>
                <td className="px-3 py-2">
                  {r.days_active.length === 0
                    ? <span className="text-rose-700">∅</span>
                    : r.days_active.map(d => d.slice(0, 3)).join(', ')}
                </td>
                <td className="px-3 py-2 text-rose-800">{r.reason}</td>
                <td className="px-3 py-2 text-right">
                  <Link
                    href={`/dashboard/admin/clients/detachments/${r.detachment_id}/posts`}
                    className={cn(TAP_MD, 'inline-flex items-center text-blue-700 underline text-xs')}
                  >
                    Open posts editor →
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
