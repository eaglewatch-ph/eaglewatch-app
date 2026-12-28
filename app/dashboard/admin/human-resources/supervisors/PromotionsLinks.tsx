'use client'
// The Promotions tab's direction links and pager. Client-side so they build on a filter that is still loading.
import ParamLink from '@/components/admin/list/ParamLink'
import type { ReclassifyDirectionFilter } from '@/lib/employees/reclassify-pure'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const DIRECTIONS: { value?: ReclassifyDirectionFilter; label: string }[] = [
  { label: 'All' },
  { value: 'promote', label: 'Promotions' },
  { value: 'demote', label: 'Demotions' },
  { value: 'lateral', label: 'Role changes' },
]

// ewds-ok: the grey these links already had in PromotionsTab; recolouring them is a separate change.
const linkClass = (active: boolean) => cn(TAP_MD, 'inline-flex items-center', active ? 'font-semibold text-blue-700' : 'text-gray-500')

export function PromotionsDirectionLinks({ direction }: { direction?: ReclassifyDirectionFilter }) {
  return (
    <div className="flex gap-2 text-sm">
      {DIRECTIONS.map(({ value, label }) => (
        <ParamLink
          key={label}
          mutate={(sp) => {
            sp.set('view', 'promotions')
            if (value) sp.set('dir', value)
            else sp.delete('dir')
            sp.delete('page')
          }}
          aria-current={direction === value ? 'page' : undefined}
          className={linkClass(direction === value)}
        >
          {label}
        </ParamLink>
      ))}
    </div>
  )
}

export function PromotionsPager({ page, pages }: { page: number; pages: number }) {
  return (
    <div className="flex justify-center gap-2 text-sm">
      {Array.from({ length: pages }, (_, i) => i + 1).map((p) => (
        <ParamLink
          key={p}
          mutate={(sp) => {
            sp.set('view', 'promotions')
            sp.set('page', String(p))
          }}
          scroll
          aria-current={p === page ? 'page' : undefined}
          className={linkClass(p === page)}
        >
          {p}
        </ParamLink>
      ))}
    </div>
  )
}
