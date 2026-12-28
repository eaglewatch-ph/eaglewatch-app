'use client'
// The By supervisor / By client links. Client-side so they build on a filter that is still loading.
import ParamLink from '@/components/admin/list/ParamLink'
import { buttonVariants } from '@/components/ui/button'
import type { ReviewTab } from '@/lib/allowance/review-filters'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const VIEWS: { value: ReviewTab; label: string }[] = [
  { value: 'by-supervisor', label: 'By supervisor' },
  { value: 'by-client', label: 'By client' },
]

export default function AllowanceViewLinks({ tab }: { tab: ReviewTab }) {
  return (
    <nav aria-label="Allowance Review views" className="flex flex-wrap items-center gap-2">
      {VIEWS.map(({ value, label }) => (
        <ParamLink
          key={value}
          mutate={(sp) => {
            sp.set('view', 'allowance')
            if (value === 'by-client') {
              sp.set('tab', value)
              sp.delete('q') // the search is By supervisor's only
            } else sp.delete('tab')
            sp.delete('page')
          }}
          aria-current={tab === value ? 'page' : undefined}
          className={cn(buttonVariants({ variant: tab === value ? 'default' : 'outline', size: 'sm' }), TAP_MD)}
        >
          {label}
        </ParamLink>
      ))}
    </nav>
  )
}
