import Link from 'next/link'
import { MCDO_TERRITORY_CLIENT, PLANET_SPORTS_TERRITORY_CLIENT } from '@/lib/sa-territories/clients'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

// Links from the SA home to the McDonald's and Planet Sports Territories maps. SaHomeView renders it only for a viewer the map page would
// admit (the same gate as the page: passesSectionView('reports-sa'); every SA passes, a restricted admin does not).
const LINK_CLASS = `inline-flex items-center gap-1.5 rounded-md border border-gray-200 bg-white px-3 py-1.5 text-sm font-medium text-blue-700 hover:bg-gray-50 ${TAP_ALWAYS}`

export default function SaTerritoriesLink() {
  return (
    <nav aria-label="Territories" className="flex flex-wrap gap-2">
      <Link
        href={MCDO_TERRITORY_CLIENT.territoriesHref}
        className={LINK_CLASS}
      >
        <span aria-hidden>🗺</span>
        McDonald&apos;s Territories map
      </Link>
      <Link href={PLANET_SPORTS_TERRITORY_CLIENT.territoriesHref} className={LINK_CLASS}>
        <span aria-hidden>🗺</span>
        Planet Sports Territories map
      </Link>
    </nav>
  )
}
