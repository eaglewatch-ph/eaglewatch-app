// app/dashboard/admin/clients/detachments/[id]/posts/export/route.ts
//
// CSV export of a detachment's live post pool (not proposals — the pool as
// it stands today, active and inactive posts alike so the file is a full
// record). READ axis (`canViewSection`), not the edit axis — this is a
// report, not a write.
import { NextRequest } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { todayPHT } from '@/lib/datetime/pht'
import { LIVE_POST_COLUMNS_WITH_AREA, mapLivePostRow } from '@/lib/post-proposals/read'
import type { LivePost } from '@/lib/post-proposals/types'

export const dynamic = 'force-dynamic'

function slugify(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'detachment'
}

const COLUMNS: CsvColumn<LivePost>[] = [
  { header: 'Post Code', accessor: (r) => r.post_code },
  { header: 'Post Name', accessor: (r) => r.post_name },
  { header: 'Shift Filter', accessor: (r) => r.shift_filter },
  { header: 'Post Type', accessor: (r) => r.post_type },
  { header: 'Command Role', accessor: (r) => r.command_role ?? '' },
  { header: 'Days Active', accessor: (r) => (r.days_active ?? []).join(' ') },
  { header: 'Area', accessor: (r) => r.area_name ?? '' },
  { header: 'DS Start', accessor: (r) => r.ds_start ?? '' },
  { header: 'DS End', accessor: (r) => r.ds_end ?? '' },
  { header: 'NS Start', accessor: (r) => r.ns_start ?? '' },
  { header: 'NS End', accessor: (r) => r.ns_end ?? '' },
  { header: 'Active', accessor: (r) => (r.is_active ? 'yes' : 'no') },
]

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewSection(access, 'clients')) {
    return new Response('Forbidden', { status: 403 })
  }

  const { id } = await params
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [{ data: detachment }, { data: postRows, error }] = await Promise.all([
    (supabase as any).from('detachments').select('name').eq('id', id).maybeSingle(),
    (supabase as any)
      .from('detachment_posts')
      .select(LIVE_POST_COLUMNS_WITH_AREA)
      .eq('detachment_id', id)
      .order('display_order'),
  ])
  if (error) return new Response(`Export failed: ${error.message}`, { status: 500 })

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = ((postRows ?? []) as any[]).map(mapLivePostRow)
  const slug = slugify(detachment?.name ?? id)
  const csv = toCsv(COLUMNS, rows)
  return csvResponse(`posts-${slug}-${todayPHT()}.csv`, csv)
}
