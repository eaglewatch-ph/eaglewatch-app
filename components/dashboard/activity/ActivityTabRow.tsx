'use client'

// components/dashboard/activity/ActivityTabRow.tsx
// The ACTIVITY_TABS pill row — shared by the dashboard card, the view-all
// feed, and the drawer (previously three verbatim copies). The tabpanel id
// is derived from idPrefix as `${idPrefix}-tabpanel`; the consumer's panel
// element must use the same id.

import { ACTIVITY_TABS } from '@/lib/dashboard/activity/types'
import { TAP_MD } from '@/lib/ui/tap-target'

const SIZE_CLS = {
  sm: 'px-2.5 py-0.5 text-xs', // dashboard card + drawer
  md: 'px-3 py-1 text-sm', // full-page feed
} as const

type Props = {
  idPrefix: string
  active: string
  onChange: (key: string) => void
  size?: keyof typeof SIZE_CLS
  className?: string
}

export function ActivityTabRow({
  idPrefix,
  active,
  onChange,
  size = 'sm',
  className = 'flex gap-1 overflow-x-auto pb-0.5 -mx-1 px-1',
}: Props) {
  return (
    <div
      role="tablist"
      aria-label="Activity categories"
      className={className}
      style={{ scrollbarWidth: 'none' }}
    >
      {ACTIVITY_TABS.map((tab) => {
        const isActive = tab.key === active
        return (
          <button
            key={tab.key}
            id={`${idPrefix}-tab-${tab.key}`}
            type="button"
            role="tab"
            aria-selected={isActive}
            aria-controls={`${idPrefix}-tabpanel`}
            onClick={() => onChange(tab.key)}
            className={[
              'shrink-0 rounded-full font-medium transition-colors whitespace-nowrap',
              TAP_MD,
              SIZE_CLS[size],
              isActive
                ? 'bg-blue-100 text-blue-700'
                : 'text-gray-500 hover:text-gray-700 hover:bg-gray-100',
            ].join(' ')}
          >
            {tab.label}
          </button>
        )
      })}
    </div>
  )
}
