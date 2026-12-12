import { Skeleton } from '@/components/ui/skeleton'

export default function Loading() {
  return (
    <div className="p-6 space-y-5">
      <div className="flex items-start justify-between">
        <div className="space-y-2">
          <Skeleton className="h-6 w-40" />
          <Skeleton className="h-4 w-64" />
        </div>
        <Skeleton className="h-9 w-44 rounded-lg" />
      </div>

      <div className="flex gap-2 border-b border-gray-200">
        {Array.from({ length: 3 }).map((_, i) => (
          <Skeleton key={i} className="h-8 w-32 rounded-none" />
        ))}
      </div>

      {/* Multiple tracker sections (one per movement category) */}
      {Array.from({ length: 4 }).map((_, sec) => (
        <div key={sec} className="bg-white rounded-xl border border-gray-200 overflow-hidden">
          <div className="px-4 py-2.5 border-b border-gray-100 flex items-center gap-3">
            <Skeleton className="h-4 w-44" />
            <Skeleton className="h-4 w-12 ml-auto" />
          </div>
          {Array.from({ length: 4 }).map((__, i) => (
            <div key={i} className="flex items-center gap-3 border-b border-gray-100 last:border-0 px-3 py-3">
              <Skeleton className="h-6 w-28 rounded" />
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-4 w-28" />
              <Skeleton className="h-4 w-20" />
              <Skeleton className="h-4 w-20" />
              <Skeleton className="h-4 w-32 ml-auto" />
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}
