'use client'
import { useTransition } from 'react'
import { Loader2 } from 'lucide-react'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import type { Severity } from '@/lib/notifications/registry-types'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { FILTER_ITEM } from './EmailViewFilter'
import { PRIORITIES } from './settings-filter'

const LABEL: Record<Severity, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' }

/** Priority choices, each with how many rules it would show given the other filters (the data field is `severity`). */
export function PriorityFilter({ current, counts }: { current: Severity | null; counts: { all: number } & Record<Severity, number> }) {
  const { writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()

  function setPriority(v: string) {
    startTransition(() => writeParams((params) => {
      if (!v || v === 'all') params.delete('priority')
      else params.set('priority', v)
    }, { push: true }))
  }

  const count = (n: number) => <span className="tabular-nums opacity-80">{n}</span>

  return (
    <div className="flex flex-col gap-1.5" aria-busy={isPending}>
      <span className="text-xs font-medium text-muted-foreground">Priority</span>
      <div className="flex items-center gap-2">
        <ToggleGroup
          type="single" value={current ?? 'all'} onValueChange={setPriority}
          variant="outline" size="sm" spacing={2} aria-label="Priority"
          className={cn('h-auto flex-wrap transition-opacity', isPending && 'opacity-60')}
        >
          <ToggleGroupItem value="all" className={cn(TAP_MD, FILTER_ITEM)}>All {count(counts.all)}</ToggleGroupItem>
          {PRIORITIES.map((p) => (
            <ToggleGroupItem key={p} value={p} className={cn(TAP_MD, FILTER_ITEM)}>
              {LABEL[p]} {count(counts[p])}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {isPending && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />}
      </div>
    </div>
  )
}
