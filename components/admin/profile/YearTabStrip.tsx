// components/admin/profile/YearTabStrip.tsx
//
// Year navigation strip — GitHub-style. Renders one button per year in
// `availableYears` (parent-supplied; computed from data range). Active
// year is `currentYear`; clicking updates the URL via `hrefFor`.

import { TAP_MD } from '@/lib/ui/tap-target'

type Props = {
  availableYears: number[]
  currentYear: number
  hrefFor: (year: number) => string
}

export default function YearTabStrip({ availableYears, currentYear, hrefFor }: Props) {
  return (
    <nav className="flex flex-wrap gap-1 mb-3">
      {availableYears.map((y) => (
        <a
          key={y}
          href={hrefFor(y)}
          className={`inline-flex items-center md:inline text-xs px-2.5 py-1 rounded border ${y === currentYear ? 'bg-gray-900 text-white border-gray-900' : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'} ${TAP_MD}`}
        >{y}</a>
      ))}
    </nav>
  )
}
