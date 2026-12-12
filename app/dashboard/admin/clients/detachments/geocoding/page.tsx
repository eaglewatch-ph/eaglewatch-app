import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { cn } from '@/lib/utils'
import { FORM_PAGE } from '@/lib/ui/page-width'
import { getGeocodingPageData } from './geocoding-data'
import { GeocodingClient } from './GeocodingClient'
import type { GeocodeScope } from '../geocode-scope'

export const metadata = { title: 'Detachment Geocoding' }


export const dynamic = 'force-dynamic'

export default async function GeocodingPage({
  searchParams,
}: {
  searchParams?: Promise<{ scope?: string }>
}) {
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) {
    return <div className="p-6 text-sm text-red-600">You don't have permission to manage detachment locations.</div>
  }
  const sp = (await searchParams) ?? {}
  const initialScope: GeocodeScope | undefined =
    sp.scope === 'stale' || sp.scope === 'attention' || sp.scope === 'imprecise' || sp.scope === 'all' || sp.scope === 'unmapped'
      ? sp.scope : undefined
  const data = await getGeocodingPageData()
  return (
    <div className={cn(FORM_PAGE, 'py-6')}>
      <h1 className="mb-1 text-lg font-semibold text-gray-900">Detachment Geocoding</h1>
      <p className="mb-4 text-sm text-gray-600">
        Geocode active detachments that are missing or stale. Approximate and failed rows need manual correction via the paste-link below. Manually-set pins are locked from re-geocoding.
      </p>
      <GeocodingClient data={data} initialScope={initialScope} />
    </div>
  )
}
