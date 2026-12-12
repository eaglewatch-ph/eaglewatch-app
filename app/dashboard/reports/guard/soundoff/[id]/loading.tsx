import { Skeleton } from '@/components/ui/skeleton'

export default function Loading() {
  return (
    <div className="p-3 sm:p-4 md:p-6 pb-24 sm:pb-6 max-w-3xl mx-auto space-y-4 md:space-y-6">
      {/* Page title */}
      <Skeleton className="h-8 w-48" />

      {/* Sound-off card */}
      <div className="bg-white border border-gray-200 rounded-xl p-4 md:p-5 space-y-4">
        <div className="flex items-baseline justify-between gap-3 flex-wrap">
          <div className="space-y-2">
            <Skeleton className="h-5 w-56" />
            <Skeleton className="h-4 w-72" />
          </div>
          <Skeleton className="h-5 w-24 rounded-full" />
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="space-y-1">
              <Skeleton className="h-3 w-20" />
              <Skeleton className="h-4 w-40" />
            </div>
          ))}
        </div>
        <Skeleton className="h-72 w-72 rounded-lg" />
      </div>
    </div>
  )
}
