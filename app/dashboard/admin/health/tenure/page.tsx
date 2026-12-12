// app/dashboard/admin/health/tenure/page.tsx
// Per-detachment tenure breakdown drill page (§3.5).
// Reuses AnomalyListPage + AnomalyListPagination pattern.
// requireAdmin() + paginated with page/per_page searchParams.

export const dynamic = 'force-dynamic'

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { EMPLOYEE_TENURE_COUNTED_STATUSES } from '@/lib/employee-statuses'
import { tenureBand } from '@/lib/dashboard/health/helpers'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import type { AnomalyItem } from '@/lib/dashboard/anomalies/types'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Tenure Health' }


export default async function TenureDrillPage({
  searchParams,
}: {
  searchParams?: Promise<{ page?: string; per_page?: string }>
}) {
  try {
    await requireAdmin()
  } catch {
    redirect('/dashboard/overview')
  }

  const sp = await searchParams
  const page = Math.max(1, parseInt(sp?.page ?? '1', 10) || 1)
  const perPage = Math.max(1, parseInt(sp?.per_page ?? '25', 10) || 25)
  const today = getRequestTodayPHT()

  const supabase = await createClient()

  // Step 1+2 in parallel: full employee denominator + ALL open episodes.
  // Both can exceed PostgREST's 1000-row/request cap (~7k+ rows) → fetchAllRows.
  // Episodes come as ONE paginated stream joined in JS — no sequential .in() loops.
  type EmpRow = { id: string; status: string; start_date: string | null; detachment_id: string | null }

  let empRows: EmpRow[]
  let episodeRows: Array<{ employee_id: string; start_date: string }>
  try {
    ;[empRows, episodeRows] = await Promise.all([
      fetchAllRows<EmpRow>(() =>
        (supabase as any)
          .from('employees')
          .select('id, status, start_date, detachment_id')
          .eq('employee_type', 'guard')
          .in('status', [...EMPLOYEE_TENURE_COUNTED_STATUSES])
          .order('id'),
      ),
      fetchAllRows<{ employee_id: string; start_date: string }>(() =>
        (supabase as any)
          .from('employee_employment_episodes')
          .select('employee_id, start_date')
          .is('exit_reason', null)
          .not('start_date', 'is', null)
          .order('employee_id'),
      ),
    ])
  } catch {
    return (
      <AnomalyListPage
        title="Tenure Distribution — Per Detachment"
        subtitle="Could not load data"
        items={[]}
        filename={`tenure-drill-${today}.csv`}
        page={1}
        perPage={25}
      />
    )
  }

  const episodeMap = new Map<string, string>() // employee_id → earliest open episode start_date
  for (const ep of episodeRows) {
    const existing = episodeMap.get(ep.employee_id)
    if (!existing || ep.start_date < existing) {
      episodeMap.set(ep.employee_id, ep.start_date)
    }
  }

  // Step 3: resolve detachment names — chunked via selectInChunks (≤50 ids per
  // request; URL-length hard rule from CLAUDE.md)
  const detIds = [...new Set(empRows.map(e => e.detachment_id).filter((id): id is string => Boolean(id)))]
  const detRows = await selectInChunks<{ id: string; name: string }>(
    detIds,
    (chunk) => (supabase as any).from('detachments').select('id, name').in('id', chunk),
  )
  const detNameMap = new Map<string, string>()
  for (const d of detRows) detNameMap.set(d.id, d.name)

  // Step 4: group by detachment + band
  const bandsByDet = new Map<string, { detId: string; detName: string; bands: Record<string, number> }>()

  for (const emp of empRows) {
    const detId = emp.detachment_id ?? '__none__'
    const detName = emp.detachment_id ? (detNameMap.get(emp.detachment_id) ?? 'Unknown detachment') : 'No detachment'
    const start = episodeMap.get(emp.id) ?? emp.start_date
    const band = tenureBand(start, today)

    if (!bandsByDet.has(detId)) {
      bandsByDet.set(detId, { detId, detName, bands: { '<6mo': 0, '6-24mo': 0, '2-5y': 0, '5y+': 0, 'unknown': 0 } })
    }
    bandsByDet.get(detId)!.bands[band]++
  }

  // Step 5: flatten to AnomalyItem list (one row per detachment), sorted by detachment name
  const items: AnomalyItem[] = Array.from(bandsByDet.values())
    .sort((a, b) => a.detName.localeCompare(b.detName))
    .map(({ detId, detName, bands }) => {
      const total = Object.values(bands).reduce((s, c) => s + c, 0)
      const subText = [
        `<6mo: ${bands['<6mo']}`,
        `6–24mo: ${bands['6-24mo']}`,
        `2–5y: ${bands['2-5y']}`,
        `5y+: ${bands['5y+']}`,
        bands['unknown'] ? `unknown: ${bands['unknown']}` : null,
      ].filter(Boolean).join(' · ')

      return {
        id: detId,
        name: `${detName} (${total})`,
        subText,
        href: detId === '__none__' ? '#' : `/dashboard/admin/clients/detachments/${detId}`,
        severity: 'ok' as const,
      }
    })

  return (
    <AnomalyListPage
      title="Tenure Distribution — Per Detachment"
      subtitle={`${items.length} detachments · as of ${today}`}
      items={items}
      filename={`tenure-drill-${today}.csv`}
      page={page}
      perPage={perPage}
    />
  )
}
