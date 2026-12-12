import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'

// The mismatch audit scans all deployed guards against their site criteria
// server-side, which can take a moment on a cold round-trip — show a skeleton.
export default function Loading() {
  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
      <div className="space-y-2">
        <div className="h-6 w-56 animate-pulse rounded bg-muted" />
        <div className="h-4 w-96 animate-pulse rounded bg-muted" />
      </div>
      <div className="h-9 w-full max-w-md animate-pulse rounded bg-muted" />
      <div className="space-y-2 rounded-lg border p-2">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="h-10 w-full animate-pulse rounded bg-muted/60" />
        ))}
      </div>
    </div>
  )
}
