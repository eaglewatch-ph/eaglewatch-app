import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'

export default function Loading() {
  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      {/* Header skeleton */}
      <div className="space-y-2">
        <div className="h-7 w-72 animate-pulse rounded bg-muted" />
        <div className="h-4 w-96 animate-pulse rounded bg-muted" />
      </div>

      {/* Slot counter skeleton */}
      <div className="h-5 w-56 animate-pulse rounded bg-muted" />

      {/* Filter row skeleton */}
      <div className="flex gap-2">
        <div className="h-9 w-40 animate-pulse rounded bg-muted" />
        <div className="h-9 w-40 animate-pulse rounded bg-muted" />
      </div>

      {/* Card skeletons */}
      <div className="space-y-3">
        <div className="h-5 w-36 animate-pulse rounded bg-muted" />
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="h-40 w-full animate-pulse rounded-xl bg-muted/60" />
        ))}
      </div>

      <div className="space-y-3">
        <div className="h-5 w-36 animate-pulse rounded bg-muted" />
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="h-40 w-full animate-pulse rounded-xl bg-muted/60" />
        ))}
      </div>
    </div>
  )
}
