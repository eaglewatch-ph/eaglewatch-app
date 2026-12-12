// app/dashboard/admin/notifications/settings/SettingsResultBar.tsx
'use client'
import { useTransition } from 'react'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Toggle } from '@/components/ui/toggle'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { FILTER_ITEM } from './EmailViewFilter'

/** Every param this page's filters write; clearing removes them all. */
const FILTER_PARAMS = ['view', 'priority', 'dept', 'status', 'q'] as const

/** Sent on window when Clear filters is pressed, so the search box empties and drops any write it still has pending. */
export const FILTERS_CLEARED_EVENT = 'notification-settings:filters-cleared'

function useClearFilters() {
  const { writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()
  function clear() {
    window.dispatchEvent(new Event(FILTERS_CLEARED_EVENT))
    startTransition(() => writeParams((params) => {
      for (const p of FILTER_PARAMS) params.delete(p)
    }, { push: true }))
  }
  return { clear, isPending }
}

export function SettingsResultBar(
  { shown, total, mutedCount, mutedActive, filtersActive }:
  { shown: number; total: number; mutedCount: number; mutedActive: boolean; filtersActive: boolean },
) {
  const { writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()
  const { clear, isPending: clearPending } = useClearFilters()

  function toggleMuted() {
    startTransition(() => writeParams((params) => {
      if (mutedActive) params.delete('status')
      else params.set('status', 'muted')
    }, { push: true }))
  }

  return (
    <div className="flex flex-wrap items-center gap-2 border-t pt-4" aria-busy={isPending || clearPending}>
      {(mutedCount > 0 || mutedActive) && (
        <Toggle
          variant="outline" size="sm"
          pressed={mutedActive}
          onPressedChange={toggleMuted}
          disabled={isPending}
          className={cn(TAP_MD, FILTER_ITEM)}
        >
          Muted only <span className="tabular-nums opacity-80">{mutedCount}</span>
        </Toggle>
      )}
      <p className="text-sm text-muted-foreground" aria-live="polite">Showing {shown} of {total}</p>
      {filtersActive && (
        <Button type="button" variant="outline" size="sm" className={cn(TAP_MD)} onClick={clear} disabled={clearPending}>
          Clear filters
        </Button>
      )}
      {(isPending || clearPending) && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />}
    </div>
  )
}

/** The list is empty because of the filters: say so, and offer Clear filters. */
export function NoMatchState({ message }: { message: string }) {
  const { clear } = useClearFilters()
  return <EmptyState kind="no-match" message={message} onClearFilters={clear} />
}
