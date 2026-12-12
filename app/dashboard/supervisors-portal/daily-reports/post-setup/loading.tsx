import { Skeleton } from '@/components/ui/skeleton'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'

export default function Loading() {
  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')} role="status" aria-label="Loading post setup">
      <Skeleton className="h-7 w-64" />
      <Skeleton className="h-4 w-full max-w-xl" />
      {[0, 1, 2].map(i => <Skeleton key={i} className="h-24 w-full rounded-lg" />)}
    </div>
  )
}
