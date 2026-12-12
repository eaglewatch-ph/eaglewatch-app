// The Stores tab merged into the Dashboard (2026-10). Old links/bookmarks keep
// every query key (store filters, page, from/to, as). The PDF export route
// beside this file stays live at /store-shifts/pdf.
import { redirect } from 'next/navigation'
import { searchParamsToQuery } from '@/lib/store-shifts/list-url-state'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'

export default async function PsStoreShiftsRedirect({
  searchParams,
}: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireSectionViewPage('reports-sa')
  const qs = searchParamsToQuery(await searchParams)
  redirect(`/dashboard/reports/securityassistant/planet-sports/dashboard${qs ? `?${qs}` : ''}`)
}
