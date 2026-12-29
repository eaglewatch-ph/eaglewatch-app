'use client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useFilterBar } from './use-filter-bar'

type Filters = { q: string; from: string; to: string }

const filtersIn = (sp: Pick<URLSearchParams, 'get'>): Filters => ({ q: sp.get('q') ?? '', from: sp.get('from') ?? '', to: sp.get('to') ?? '' })

export default function PromotionsFilterBar() {
  const { picks, search, change } = useFilterBar({ view: 'promotions', filtersIn })
  const { from, to } = picks

  return (
    <div className="flex flex-wrap items-end gap-3 mb-3">
      <div className="flex flex-col gap-1">
        <Label htmlFor="filter-from" className="text-xs text-muted-foreground">From</Label>
        <Input
          id="filter-from"
          type="date"
          value={from}
          onChange={(e) => change({ from: e.target.value })}
          className={cn(TAP_MD, 'text-base md:text-sm')}
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="filter-to" className="text-xs text-muted-foreground">To</Label>
        <Input
          id="filter-to"
          type="date"
          value={to}
          onChange={(e) => change({ to: e.target.value })}
          className={cn(TAP_MD, 'text-base md:text-sm')}
        />
      </div>
      <div className="flex w-full flex-col gap-1 md:w-auto">
        <Label htmlFor="filter-search" className="text-xs text-muted-foreground">Search</Label>
        <Input
          id="filter-search"
          type="text"
          value={search.draft}
          onChange={(e) => search.setDraft(e.target.value)}
          placeholder="person, guard code, or detachment"
          className={cn(TAP_MD, 'w-full text-base md:w-64 md:text-sm')}
        />
      </div>
      {(from || to || search.draft) && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => change({ q: '', from: '', to: '' })}
          className={TAP_MD}
        >
          Clear
        </Button>
      )}
    </div>
  )
}
