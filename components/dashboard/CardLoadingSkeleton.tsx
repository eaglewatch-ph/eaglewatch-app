// components/dashboard/CardLoadingSkeleton.tsx
type CardLoadingSkeletonProps = {
  rows?: number
  spanCols?: 1 | 2 | 3 | 4
}

const spanClasses: Record<NonNullable<CardLoadingSkeletonProps['spanCols']>, string> = {
  1: '',
  2: 'md:col-span-2',
  3: 'md:col-span-3',
  4: 'md:col-span-4',
}

export function CardLoadingSkeleton({ rows = 3, spanCols }: CardLoadingSkeletonProps) {
  const spanClass = spanCols ? spanClasses[spanCols] : ''
  return (
    <div className={`bg-white border border-gray-200 rounded-lg p-4 ${spanClass}`}>
      <div className="flex items-start justify-between gap-2 mb-3">
        <div className="flex-1">
          <div className="h-3 w-2/3 bg-gray-200 rounded animate-pulse mb-1.5" />
          <div className="h-2 w-4/5 bg-gray-100 rounded animate-pulse" />
        </div>
        <div className="h-5 w-8 bg-gray-200 rounded animate-pulse" />
      </div>
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="h-2 bg-gray-100 rounded animate-pulse my-2" />
      ))}
      <div className="h-2 w-1/4 bg-blue-100 rounded animate-pulse mt-3" />
    </div>
  )
}
