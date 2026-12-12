import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'

export default function Loading() {
  return (
    <div className={cn(DOCUMENT_PAGE, 'py-3 sm:py-4 md:py-6 pb-24 sm:pb-6 space-y-4 md:space-y-6')}>
      {/* Page title */}
      <Skeleton className="h-8 w-44" />

      {/* Employee card */}
      <div className="bg-white border border-gray-200 rounded-xl p-4 md:p-5 space-y-2">
        <Skeleton className="h-5 w-56" />
        <Skeleton className="h-4 w-80" />
      </div>

      {/* Period filter card */}
      <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Skeleton className="h-8 w-16 rounded-lg" />
          <Skeleton className="h-8 w-16 rounded-lg" />
          <Skeleton className="h-8 w-16 rounded-lg" />
          <Skeleton className="h-8 w-16 rounded-lg" />
          <Skeleton className="h-8 w-32 rounded-lg" />
          <Skeleton className="h-8 w-32 rounded-lg" />
        </div>
        <Skeleton className="h-3 w-48" />
      </div>

      {/* Three deviation sections */}
      {Array.from({ length: 3 }).map((_, i) => (
        <div key={i} className="bg-white border border-gray-200 rounded-xl overflow-hidden">
          <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 gap-2 flex-wrap">
            <div className="flex items-center gap-3">
              <Skeleton className="h-5 w-32" />
              <Skeleton className="h-4 w-8" />
            </div>
            <div className="flex items-center gap-1.5 flex-wrap">
              {Array.from({ length: 4 }).map((__, j) => (
                <Skeleton key={j} className="h-5 w-20 rounded-full" />
              ))}
            </div>
          </div>
          <div className="divide-y divide-gray-100">
            {Array.from({ length: 5 }).map((__, j) => (
              <div key={j} className="px-4 py-3 flex items-center gap-3">
                <Skeleton className="h-5 w-24 rounded-full" />
                <Skeleton className="h-4 w-20" />
                <Skeleton className="h-4 w-48" />
                <Skeleton className="h-4 w-32 ml-auto" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}
