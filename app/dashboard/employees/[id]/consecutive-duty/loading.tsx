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

      {/* Timeline card */}
      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200">
          <Skeleton className="h-5 w-56" />
          <Skeleton className="h-4 w-16" />
        </div>
        <div className="divide-y divide-gray-100">
          {Array.from({ length: 10 }).map((_, i) => (
            <div key={i} className="px-4 py-3 flex items-center gap-4">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-5 w-20 rounded-full" />
              <Skeleton className="h-4 w-20" />
              <Skeleton className="h-4 w-16 hidden md:block" />
              <Skeleton className="h-4 w-20 hidden md:block" />
              <Skeleton className="h-4 w-40 ml-auto hidden lg:block" />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
