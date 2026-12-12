import { Skeleton } from '@/components/ui/skeleton'
import SoundoffInspectionHeader from '@/components/nav/SoundoffInspectionHeader'
import { WIDE_PAGE_NOPAD } from '@/lib/ui/page-width'

export default function Loading() {
  return (
    <div className={WIDE_PAGE_NOPAD}>
      <SoundoffInspectionHeader />
      <div className="p-4 sm:p-6 space-y-6">
        <div className="flex items-start justify-between">
          <div className="space-y-2">
            <Skeleton className="h-6 w-64" />
            <Skeleton className="h-4 w-40" />
          </div>
          <Skeleton className="h-9 w-36 rounded-lg" />
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-20 rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-10 w-full rounded-lg" />
        <div className="bg-white rounded-xl border border-gray-200 p-0 overflow-hidden">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="flex items-center gap-4 border-b border-gray-100 last:border-0 px-4 py-3">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-4 w-16 ml-auto" />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
