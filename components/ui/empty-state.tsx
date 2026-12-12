import type { ReactNode } from 'react'
import { Inbox, SearchX } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type EmptyStateProps =
  | { kind: 'nothing-yet'; message: ReactNode; action?: ReactNode }
  | { kind: 'no-match'; message: ReactNode; onClearFilters: () => void }

/** An empty list. No border of its own: it sits inside the list's box or a Panel. A failed load is NOT this: use a destructive Alert with Retry. */
export function EmptyState(props: EmptyStateProps) {
  const Icon = props.kind === 'no-match' ? SearchX : Inbox
  return (
    <div className="flex flex-col items-center gap-3 py-12 text-center text-sm text-muted-foreground">
      <Icon className="size-6" aria-hidden="true" />
      <p className="max-w-prose break-words">{props.message}</p>
      {props.kind === 'no-match' ? (
        <Button type="button" variant="outline" className={cn(TAP_MD)} onClick={props.onClearFilters}>
          Clear filters
        </Button>
      ) : (
        props.action
      )}
    </div>
  )
}
