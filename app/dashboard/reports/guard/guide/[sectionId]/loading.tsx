import { Skeleton } from '@/components/ui/skeleton'

// Matches a topic page: back link, icon + title, then lines of text.
export default function Loading() {
  return (
    <div className="w-full max-w-6xl space-y-4 px-4 py-4 sm:px-6 sm:py-6" aria-busy="true">
      <Skeleton className="h-5 w-24" />
      <div className="flex max-w-3xl items-center gap-3">
        <Skeleton className="h-10 w-10 shrink-0 rounded-lg" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-7 w-56" />
          <Skeleton className="h-5 w-full max-w-sm" />
        </div>
      </div>
      <div className="max-w-3xl space-y-3">
        {Array.from({ length: 8 }).map((_, i) => (
          <Skeleton key={i} className={i % 3 === 2 ? 'h-5 w-2/3' : 'h-5 w-full'} />
        ))}
      </div>
    </div>
  )
}
