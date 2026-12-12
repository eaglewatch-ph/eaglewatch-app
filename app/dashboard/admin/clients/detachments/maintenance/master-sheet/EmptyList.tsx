'use client'

import { Inbox, SearchX } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** EWDS EmptyState, the two cases: nothing yet (Inbox + the tab's own sentence), or no match for the search / filters (SearchX + a way back). */
export default function EmptyList({ nothing, q, filtered }: { nothing: string; q: string; filtered: boolean }) {
  const { writeParams } = useUrlParams()
  if (!q && !filtered) {
    return (
      <div className="flex flex-col items-center gap-2 rounded-lg border bg-card p-8 text-center text-sm text-muted-foreground">
        <Inbox aria-hidden="true" className="size-6" />
        <p>{nothing}</p>
      </div>
    )
  }
  return (
    <div className="flex flex-col items-center gap-3 rounded-lg border bg-card p-8 text-center text-sm text-muted-foreground">
      <SearchX aria-hidden="true" className="size-6" />
      <p>{q ? `No rows match "${q}".` : 'No rows match these filters.'}</p>
      <Button type="button" variant="outline" className={cn(TAP_MD, 'md:min-h-9')}
        onClick={() => writeParams((sp) => {
          // "Clear search" keeps the filters the operator is reviewing; "Clear filters" (no search left) drops them.
          for (const k of q ? ['q', 'page'] : ['kind', 'field', 'show', 'page']) sp.delete(k)
        }, { push: true })}>
        {q ? 'Clear search' : 'Clear filters'}
      </Button>
    </div>
  )
}
