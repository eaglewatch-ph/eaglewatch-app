import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'

export default function Loading() {
  return (
    <div className={cn(DOCUMENT_PAGE, 'py-3 sm:py-4 md:py-6 pb-24 sm:pb-6 space-y-4 md:space-y-6')}>
      {/* Page title */}
      <Skeleton className="h-8 w-44" />

      {/* Employee card */}
      <div className="bg-card border rounded-xl p-4 md:p-5 space-y-2">
        <Skeleton className="h-5 w-56" />
        <Skeleton className="h-4 w-80" />
      </div>

      {/* Site change rows */}
      <div className="bg-card border rounded-xl divide-y divide-border">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="px-4 py-3 flex items-center gap-3">
            <Skeleton className="h-4 w-36" />
            <Skeleton className="h-4 w-64" />
            <Skeleton className="h-4 w-32 ml-auto" />
          </div>
        ))}
      </div>
    </div>
  )
}
