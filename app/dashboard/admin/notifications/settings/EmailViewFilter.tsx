'use client'
import { useTransition } from 'react'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Loader2 } from 'lucide-react'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { SettingsView } from './settings-filter'

/** Classes every filter choice on this page shares: a clearly filled navy "on" state (the default accent is almost white). */
export const FILTER_ITEM =
  'text-xs px-2.5 h-8 data-[state=on]:border-primary data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:hover:bg-primary data-[state=on]:hover:text-primary-foreground'

export function EmailViewFilter({ current }: { current: SettingsView }) {
  const { writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()

  function setView(v: string) {
    const next = (v || 'all') as SettingsView
    startTransition(() => {
      writeParams((params) => {
        if (next === 'all') params.delete('view')
        else params.set('view', next)
      }, { push: true })
    })
  }

  return (
    <div className="flex flex-col gap-1.5" aria-busy={isPending}>
      <span className="text-xs font-medium text-muted-foreground">View</span>
      <div className="flex items-center gap-2">
        <ToggleGroup
          type="single" value={current} onValueChange={setView}
          variant="outline" size="sm" spacing={0} aria-label="View"
          className={cn('h-auto md:h-8 transition-opacity', isPending && 'opacity-60')}
        >
          <ToggleGroupItem value="all" className={cn(TAP_MD, FILTER_ITEM)}>All</ToggleGroupItem>
          <ToggleGroupItem value="email" className={cn(TAP_MD, FILTER_ITEM)}>Email only</ToggleGroupItem>
          <ToggleGroupItem value="digests" className={cn(TAP_MD, FILTER_ITEM)}>Digests</ToggleGroupItem>
        </ToggleGroup>
        {isPending && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />}
      </div>
    </div>
  )
}
