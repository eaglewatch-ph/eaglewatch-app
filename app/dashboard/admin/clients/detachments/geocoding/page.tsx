import Link from 'next/link'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { cn } from '@/lib/utils'
import { isUuid } from '@/lib/uuid'
import { FORM_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { getGeocodingPageData, getGeocodingSite } from './geocoding-data'
import { GeocodingClient } from './GeocodingClient'
import type { GeocodeScope } from '../geocode-scope'

export const metadata = { title: 'Detachment Geocoding' }


export const dynamic = 'force-dynamic'

export default async function GeocodingPage({
  searchParams,
}: {
  searchParams?: Promise<{ scope?: string; site?: string }>
}) {
  const gate = await requireSectionEdit('clients')
  const sp = (await searchParams) ?? {}
  if (!gate.ok) {
    return (
      <div className="p-6 text-sm text-red-600">
        You don't have permission to manage detachment locations.
        {/* View-only admins reach this from the wrongly-pinned list: the profile is still theirs to read. */}
        {isUuid(sp.site) && (
          <p>
            <Link href={`/dashboard/admin/clients/detachments/${sp.site}`} className={cn(TAP_MD, 'inline-flex items-center text-link underline')}>
              Open the site's profile
            </Link>
          </p>
        )}
      </div>
    )
  }
  const initialScope: GeocodeScope | undefined =
    sp.scope === 'stale' || sp.scope === 'attention' || sp.scope === 'imprecise' || sp.scope === 'all' || sp.scope === 'unmapped'
      ? sp.scope : undefined
  const siteId = sp.site || null
  const [data, siteResult] = await Promise.all([
    getGeocodingPageData(),
    siteId ? getGeocodingSite(siteId) : null,
  ])
  return (
    <div className={cn(FORM_PAGE, 'py-6')}>
      <h1 className="mb-1 text-lg font-semibold text-gray-900">Detachment Geocoding</h1>
      <p className="mb-4 text-sm text-gray-600">
        Geocode active detachments that are missing or stale. Approximate and failed rows need manual correction via the paste-link below. Any active site's pin can also be found and moved. Manually-set pins are locked from re-geocoding.
      </p>
      <GeocodingClient data={data} initialScope={initialScope} siteId={siteId} siteResult={siteResult} />
    </div>
  )
}
