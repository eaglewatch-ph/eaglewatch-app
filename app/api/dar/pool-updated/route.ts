import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { requireAdmin } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  await requireAdmin();
  const url = new URL(req.url);
  const detachmentId = url.searchParams.get('detachment');
  if (!detachmentId) return NextResponse.json({ error: 'missing detachment' }, { status: 400 });

  const supabase = await createClient();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [{ data: posts }, { data: idofs }] = await Promise.all([
    (supabase as any).from('detachment_posts')
      .select('updated_at').eq('detachment_id', detachmentId)
      .order('updated_at', { ascending: false }).limit(1).maybeSingle(),
    (supabase as any).from('idof_entries')
      .select('updated_at').eq('detachment_id', detachmentId)
      .order('updated_at', { ascending: false }).limit(1).maybeSingle(),
  ]);

  const ua: string | null = posts?.updated_at ?? null;
  const ub: string | null = idofs?.updated_at ?? null;
  const max = [ua, ub].filter(Boolean).sort().pop() ?? null;
  return NextResponse.json({ updated_at: max });
}
