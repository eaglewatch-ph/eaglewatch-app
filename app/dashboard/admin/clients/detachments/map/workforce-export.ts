// app/dashboard/admin/clients/detachments/map/workforce-export.ts
'use server'
// On-demand CSV export of workforce bucket counts per site (honors the current
// filter). Read-only admin-gated action — same treatment as the peer
// workforce-actions.ts readers and export-actions.ts peers.

import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import { loadFilteredDetachmentBase } from './map-actions'
import { rawDetachmentToMapRow } from './pin-record'
import { BUCKET_META, WORKFORCE_BUCKETS, STALE_RTB_DAYS } from '@/lib/map-lenses/buckets'
import type { WorkforceBucket, WorkforceCounts } from '@/lib/map-lenses/types'
import { todayPHT } from '@/lib/datetime/pht'
import { escapeCsvCell } from '@/lib/csv'

function canViewWorkforce(access: Awaited<ReturnType<typeof getAdminAccess>>): boolean {
  return canViewSection(access, 'deployment') || canViewSection(access, 'discipline')
}

const EMPTY_COUNTS: WorkforceCounts = { deployed: 0, tempOut: 0, permOut: 0, rtb: 0 }

function buildCsvString(rows: string[][]): string {
  return rows.map((row) => row.map(escapeCsvCell).join(',')).join('\n')
}

export type WorkforceExportResult = { filename: string; csv: string } | { error: string }

export async function exportWorkforceCsv(
  serialized: SerializedFilter,
  mode: 'live' | 'range',
  range?: { start: string; end: string },
  opts?: { permWindowDays?: number; borrowedAtHost?: boolean },
): Promise<WorkforceExportResult> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewWorkforce(access)) return { error: 'No access' }

  // 1) Filtered detachment base (same as live/historical loaders).
  const { filtered } = await loadFilteredDetachmentBase(serialized)
  const rows = filtered.map(rawDetachmentToMapRow)

  const today = todayPHT()

  if (mode === 'live') {
    // 2a) Live bucket counts + stale-RTB counts in parallel.
    const [{ data: countRows }, { data: staleRows }] = await Promise.all([
      // Service-role client — these definer RPCs lost their `authenticated` grant;
      // the requireAdmin() + canViewSection() gates above are the authorization.
      (createAdminClient() as any).rpc('workforce_lens_live_counts', {
        p_perm_window_days: opts?.permWindowDays ?? 180,
        p_borrowed_at_host: opts?.borrowedAtHost ?? false,
      }),
      (createAdminClient() as any).rpc('workforce_rtb_stale_counts', { p_days: STALE_RTB_DAYS }),
    ])

    const byDet = new Map<string, WorkforceCounts>()
    for (const r of (countRows ?? []) as { detachment_id: string; bucket: WorkforceBucket | null; n: number }[]) {
      if (!r.bucket) continue
      const c = byDet.get(r.detachment_id) ?? { ...EMPTY_COUNTS }
      c[r.bucket] = r.n
      byDet.set(r.detachment_id, c)
    }
    const staleByDet = new Map<string, number>()
    for (const r of (staleRows ?? []) as { detachment_id: string; n: number }[]) {
      staleByDet.set(r.detachment_id, r.n)
    }

    // 3) Build CSV rows (ALL filtered detachments, not just plotted).
    const header = ['Site', 'Client', 'City', 'Area', 'Deployed', 'TempOut', 'RTB', 'PermOut', 'StaleRTB']
    const body: string[][] = []
    for (const r of rows) {
      if (!r.name) continue
      const counts = byDet.get(r.id) ?? { ...EMPTY_COUNTS }
      const stale = staleByDet.get(r.id) ?? 0
      body.push([
        r.name,
        r.client_name ?? '',
        r.city ?? '',
        r.area ?? '',
        String(counts.deployed),
        String(counts.tempOut),
        String(counts.rtb),
        String(counts.permOut),
        String(stale),
      ])
    }

    const csv = buildCsvString([header, ...body])
    const filename = `workforce-live-${today}.csv`
    return { filename, csv }
  } else {
    // 2b) Historical range bucket counts.
    const start = range?.start ?? today
    const end = range?.end ?? today
    const { data: countRows } = await (createAdminClient() as any).rpc('workforce_lens_history', {
      p_start: start,
      p_end: end,
    })

    const byDet = new Map<string, WorkforceCounts>()
    for (const r of (countRows ?? []) as { detachment_id: string; bucket: WorkforceBucket | null; n: number }[]) {
      if (!r.bucket) continue
      const c = byDet.get(r.detachment_id) ?? { ...EMPTY_COUNTS }
      c[r.bucket] = r.n
      byDet.set(r.detachment_id, c)
    }

    const header = ['Site', 'Client', 'City', 'Area', 'EnteredDeployed', 'EnteredTempOut', 'EnteredRTB', 'EnteredPermOut']
    const body: string[][] = []
    for (const r of rows) {
      if (!r.name) continue
      const counts = byDet.get(r.id) ?? { ...EMPTY_COUNTS }
      body.push([
        r.name,
        r.client_name ?? '',
        r.city ?? '',
        r.area ?? '',
        String(counts.deployed),
        String(counts.tempOut),
        String(counts.rtb),
        String(counts.permOut),
      ])
    }

    const csv = buildCsvString([header, ...body])
    const filename = `workforce-range-${start}-${end}.csv`
    return { filename, csv }
  }
}
