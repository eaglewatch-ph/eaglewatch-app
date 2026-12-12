'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import TabPendingIndicator from './TabPendingIndicator'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { SOUNDOFF_TABS, activeSoundoffTab } from '@/lib/soundoff/soundoff-inspection-routes'

export default function SoundoffInspectionTabBar() {
  const active = activeSoundoffTab(usePathname())
  return (
    <div className="border-b border-gray-200 bg-white px-4 md:px-6">
      <nav aria-label="Sound-off and inspection" className="flex items-center gap-0.5 -mb-px overflow-x-auto">
        {SOUNDOFF_TABS.map((tab) => {
          const on = tab.key === active
          return (
            <Link
              key={tab.key}
              href={tab.href}
              aria-current={on ? 'page' : undefined}
              className={`inline-flex items-center px-4 py-3 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${TAP_ALWAYS} ${
                on
                  ? 'border-blue-600 text-blue-700'
                  : 'border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300'
              }`}
            >
              {tab.label}
              <TabPendingIndicator />
            </Link>
          )
        })}
      </nav>
    </div>
  )
}
