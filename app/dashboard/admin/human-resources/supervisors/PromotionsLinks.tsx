'use client'
// The Promotions and changes tab's kind links. Client-side so they build on a filter that is still loading.
import ParamLink from '@/components/admin/list/ParamLink'
import { buttonVariants } from '@/components/ui/button'
import { CHANGE_FILTERS, type ChangeFilter } from './changes-list'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const KINDS: { value?: ChangeFilter; label: string }[] = [{ label: 'All' }, ...CHANGE_FILTERS]

export function PromotionsKindLinks({ kind, noReason }: { kind?: ChangeFilter; noReason: number }) {
  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter by kind of change">
      {KINDS.map(({ value, label }) => (
        <ParamLink
          key={label}
          mutate={(sp) => {
            sp.set('view', 'promotions')
            if (value) sp.set('dir', value)
            else sp.delete('dir')
            sp.delete('page')
          }}
          aria-current={kind === value ? 'page' : undefined}
          className={cn(buttonVariants({ variant: kind === value ? 'default' : 'outline', size: 'sm' }), TAP_MD)}
        >
          {label}
          {value === 'no_reason' && <span className="tabular-nums">{noReason.toLocaleString('en-PH')}</span>}
        </ParamLink>
      ))}
    </div>
  )
}
