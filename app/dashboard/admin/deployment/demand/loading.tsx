// app/dashboard/admin/deployment/demand/loading.tsx
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'

export default function Loading() {
  return (
    <div className={cn(WIDE_PAGE, 'py-4 sm:py-6')}>
      <div className="mb-4 h-8 w-32 animate-pulse rounded bg-muted" />
      <div className="mb-2 h-10 w-full animate-pulse rounded bg-muted/60" />
      <div className="mb-2 h-10 w-full animate-pulse rounded bg-muted/60" />
      <div className="h-10 w-full animate-pulse rounded bg-muted/60" />
    </div>
  )
}
