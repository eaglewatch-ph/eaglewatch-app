// lib/dashboard/actions/rtb-hotspots.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'

// Top sites by live RTB-for-discipline guard count, drawn from the
// `workforce_lens_live_counts` RPC (bucket='rtb').
// RBAC: requires deployment OR discipline classification (mirrors
// `canViewWorkforce` in workforce-actions.ts).
export type RtbHotspotRow = {
  detachmentId: string
  name: string
  city: string | null
  area: string | null
  rtb: number
}

const TOP_N = 8

function canViewWorkforce(
  access: Awaited<ReturnType<typeof getAdminAccess>>,
): boolean {
  return canViewSection(access, 'deployment') || canViewSection(access, 'discipline')
}

export async function getRtbHotspotsData(): Promise<{
  rows: RtbHotspotRow[]
  asOfMs: number
  hasAccess: boolean
}> {
  await requireAdmin()
  const access = await getAdminAccess()

  if (!canViewWorkforce(access)) {
    return { rows: [], asOfMs: Date.now(), hasAccess: false }
  }

  const supabase = await createClient()

  // 1) Pull live counts from the RPC, filter to bucket='rtb'
  // Service-role client — workforce_rtb_stale_counts is SECURITY DEFINER with no
  // identity check and no longer carries the `authenticated` grant; the
  // requireAdmin() + canViewWorkforce() gates above are the authorization.
  const { data: countRows, error: rpcError } = await (createAdminClient() as any).rpc(
    'workforce_lens_live_counts',
    { p_perm_window_days: 180, p_borrowed_at_host: false },
  )
  if (rpcError) {
    throw new Error(`RTB hotspots — RPC failed: ${rpcError.message}`)
  }

  type CountRow = { detachment_id: string; bucket: string | null; n: number }
  const rtbRows = ((countRows ?? []) as CountRow[])
    .filter((r) => r.bucket === 'rtb' && r.n > 0)
    .sort((a, b) => b.n - a.n)
    .slice(0, TOP_N)

  if (rtbRows.length === 0) {
    return { rows: [], asOfMs: Date.now(), hasAccess: true }
  }

  // 2) Resolve detachment names — top-N is tiny (≤8), safe single query.
  const detIds = rtbRows.map((r) => r.detachment_id)
  const { data: dets, error: detError } = await supabase
    .from('detachments')
    .select('id, name, city, area')
    .in('id', detIds)
  if (detError) {
    throw new Error(`RTB hotspots — detachment fetch failed: ${detError.message}`)
  }

  const detMap = new Map<string, { name: string; city: string | null; area: string | null }>()
  for (const d of (dets ?? []) as { id: string; name: string; city: string | null; area: string | null }[]) {
    detMap.set(d.id, { name: d.name, city: d.city, area: d.area })
  }

  const rows: RtbHotspotRow[] = rtbRows.map((r) => {
    const det = detMap.get(r.detachment_id)
    return {
      detachmentId: r.detachment_id,
      name: det?.name ?? '—',
      city: det?.city ?? null,
      area: det?.area ?? null,
      rtb: r.n,
    }
  })

  return { rows, asOfMs: Date.now(), hasAccess: true }
}
