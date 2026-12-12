import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'

export default function Loading() {
  return (
    <div aria-busy="true" className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
      <div className="space-y-2">
        <Skeleton className="h-7 w-56" />
        <Skeleton className="h-4 w-full max-w-lg" />
      </div>
      <div className="flex flex-wrap gap-2">
        {Array.from({ length: 3 }).map((_, i) => (
          <Skeleton key={i} className="h-11 w-40 md:h-9" />
        ))}
      </div>
      <div className="space-y-2">
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className="h-12 w-full" />
        ))}
      </div>
    </div>
  )
}
