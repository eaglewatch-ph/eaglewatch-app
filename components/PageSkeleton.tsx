import { Skeleton } from '@/components/ui/skeleton'

interface PageSkeletonProps {
  /**
   * Layout variant to render. Defaults to 'table' which fits most admin
   * list pages (Manage Users, Employees list, Detachments, Movements,
   * etc). 'detail' is for single-record pages with stacked card sections.
   * 'cards' is for stat / dashboard-style pages.
   */
  variant?: 'table' | 'detail' | 'cards'
  /** Optional row count for the table variant. Defaults to 8. */
  rows?: number
  /** Optional column count for the table header / row. Defaults to 6. */
  cols?: number
}

/**
 * Shared loading skeleton used by route-level `loading.tsx` files. Pages
 * with custom layouts can still hand-roll their own; this is the
 * sensible default to drop in everywhere else.
 */
export default function PageSkeleton({
  variant = 'table',
  rows = 8,
  cols = 6,
}: PageSkeletonProps) {
  if (variant === 'detail') {
    return (
      <div className="p-6 space-y-5">
        <div className="flex items-start justify-between">
          <div className="space-y-2">
            <Skeleton className="h-6 w-56" />
            <Skeleton className="h-4 w-72" />
          </div>
          <Skeleton className="h-9 w-32 rounded-lg" />
        </div>
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="bg-white rounded-xl border border-gray-200 p-5 space-y-3">
            <Skeleton className="h-4 w-40" />
            <div className="grid grid-cols-2 gap-3">
              {Array.from({ length: 6 }).map((__, j) => (
                <Skeleton key={j} className="h-4 w-full" />
              ))}
            </div>
          </div>
        ))}
      </div>
    )
  }

  if (variant === 'cards') {
    return (
      <div className="p-6 space-y-5">
        <div className="space-y-2">
          <Skeleton className="h-6 w-48" />
          <Skeleton className="h-4 w-72" />
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-24 rounded-xl" />
          ))}
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {Array.from({ length: 2 }).map((_, i) => (
            <Skeleton key={i} className="h-64 rounded-xl" />
          ))}
        </div>
      </div>
    )
  }

  // Default: table layout
  return (
    <div className="p-6 space-y-5">
      <div className="flex items-start justify-between">
        <div className="space-y-2">
          <Skeleton className="h-6 w-48" />
          <Skeleton className="h-4 w-72" />
        </div>
        <Skeleton className="h-9 w-32 rounded-lg" />
      </div>

      {/* Filter row */}
      <div className="bg-gray-50 border border-gray-200 rounded-lg p-3 flex flex-wrap gap-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-9 flex-1 min-w-[140px] rounded-md" />
        ))}
      </div>

      {/* Table */}
      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
        <div className="bg-gray-50 border-b border-gray-200 px-4 py-3 flex gap-4">
          {Array.from({ length: cols }).map((_, i) => (
            <Skeleton key={i} className="h-4 w-24" />
          ))}
        </div>
        {Array.from({ length: rows }).map((_, i) => {
          // Static class set so Tailwind keeps these in the build.
          const widths = ['w-24', 'w-40', 'w-28', 'w-32', 'w-24', 'w-28']
          return (
            <div key={i} className="flex items-center gap-4 border-b border-gray-100 last:border-0 px-4 py-3">
              {Array.from({ length: cols }).map((__, j) => (
                <Skeleton
                  key={j}
                  className={
                    j === cols - 1
                      ? 'h-4 w-20 ml-auto'
                      : `h-4 ${widths[j % widths.length]}`
                  }
                />
              ))}
            </div>
          )
        })}
      </div>
    </div>
  )
}
