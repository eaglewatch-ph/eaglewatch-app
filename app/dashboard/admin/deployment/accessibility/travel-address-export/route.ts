// app/dashboard/admin/deployment/accessibility/travel-address-export/route.ts
//
// CSV export for the address-fix worklist (?tab=travel&view=addresses) —
// the handout HR works from. Route handlers do NOT run the segment's layout,
// so this re-applies the deployment-section view gate itself (mirrors
// travel-export/route.ts). The ADDRESS_COLS array IS the field allowlist.

import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { todayPHT, formatTimestampDatePHT } from '@/lib/datetime/pht'
import { ADDRESS_FIX_CATEGORIES, ADDRESS_FIX_META, type AddressFixCategory } from '@/lib/accessibility/address-fix'
import { loadTravelRows, type TravelRow } from '@/lib/accessibility/travel-loader'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const ADDRESS_COLS: CsvColumn<TravelRow>[] = [
  { header: 'Guard name',         accessor: (r) => r.guardName ?? '' },
  { header: 'Guard code',         accessor: (r) => r.guardCode ?? '' },
  { header: 'Detachment',         accessor: (r) => r.detachmentName ?? '' },
  { header: 'Detachment address', accessor: (r) => r.detachmentAddress ?? '' },
  { header: 'Street',             accessor: (r) => r.street ?? '' },
  { header: 'Barangay',           accessor: (r) => r.barangay ?? '' },
  { header: 'City',               accessor: (r) => r.city ?? '' },
  { header: 'Category',           accessor: (r) => r.addressFixCategory ? ADDRESS_FIX_META[r.addressFixCategory].label : '' },
  { header: 'Suggested fix',      accessor: (r) => r.addressFixCategory ? ADDRESS_FIX_META[r.addressFixCategory].fix : '' },
  { header: 'Straight-line (km)', accessor: (r) => r.km ?? '' },
  { header: 'Claimed travel time', accessor: (r) => r.claimRaw ?? '' },
  { header: 'Geocoded',           accessor: (r) => r.geocodedAt ? formatTimestampDatePHT(r.geocodedAt) : 'Never' },
  { header: "Can't-fix note",     accessor: (r) => r.addressFixNote ?? '' },
]

/** Category order (fix-cost) then km DESC inside each — matches the page. */
function exportOrder(rows: TravelRow[]): TravelRow[] {
  const rank = new Map<AddressFixCategory, number>(ADDRESS_FIX_CATEGORIES.map((c, i) => [c, i]))
  return [...rows].sort((a, b) => {
    const ra = rank.get(a.addressFixCategory as AddressFixCategory) ?? 99
    const rb = rank.get(b.addressFixCategory as AddressFixCategory) ?? 99
    if (ra !== rb) return ra - rb
    if (a.km === null && b.km === null) return 0
    if (a.km === null) return 1
    if (b.km === null) return -1
    return b.km - a.km
  })
}

export async function GET(request: Request) {
  const access = await requireAdminSection('deployment')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the loader reads closed employees columns with the service-role client.
  if (!access.isAdmin) redirect('/dashboard')

  const url = new URL(request.url)
  const { rows } = await loadTravelRows({
    q: url.searchParams.get('q') ?? undefined,
    detachment: url.searchParams.get('detachment') ?? undefined,
  })
  const worklist = exportOrder(rows.filter((r) => r.addressFixCategory !== null))

  return csvResponse(`address-fix-worklist-${todayPHT()}.csv`, toCsv(ADDRESS_COLS, worklist))
}
