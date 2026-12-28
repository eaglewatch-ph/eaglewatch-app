'use client'
// The Promotions tab's direction links. Client-side so they build on a filter that is still loading.
import ParamLink from '@/components/admin/list/ParamLink'
import { buttonVariants } from '@/components/ui/button'
import type { ReclassifyDirectionFilter } from '@/lib/employees/reclassify-pure'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const DIRECTIONS: { value?: ReclassifyDirectionFilter; label: string }[] = [
  { label: 'All' },
  { value: 'promote', label: 'Promotions' },
  { value: 'demote', label: 'Demotions' },
  { value: 'lateral', label: 'Role changes' },
]

export function PromotionsDirectionLinks({ direction }: { direction?: ReclassifyDirectionFilter }) {
  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter by kind of change">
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
          className={cn(buttonVariants({ variant: direction === value ? 'default' : 'outline', size: 'sm' }), TAP_MD)}
        >
          {label}
        </ParamLink>
      ))}
    </div>
  )
}
