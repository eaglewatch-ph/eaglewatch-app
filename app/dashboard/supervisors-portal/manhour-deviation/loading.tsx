import { Skeleton } from '@/components/ui/skeleton'

export default function Loading() {
  return (
    <div className="p-6 space-y-5">
      <div className="flex items-start justify-between">
        <div className="space-y-2">
          <Skeleton className="h-6 w-56" />
          <Skeleton className="h-4 w-72" />
        </div>
        <Skeleton className="h-9 w-32 rounded-lg" />
      </div>
      <div className="bg-gray-50 border border-gray-200 rounded-lg p-3 flex gap-3 flex-wrap">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-9 flex-1 min-w-[140px] rounded-md" />
        ))}
      </div>
      {Array.from({ length: 3 }).map((_, blk) => (
        <div key={blk} className="bg-white rounded-xl border border-gray-200 p-5 space-y-3">
          <Skeleton className="h-5 w-56" />
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-16 rounded-lg" />
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}
