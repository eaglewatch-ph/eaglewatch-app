import { Skeleton } from '@/components/ui/skeleton'

// Matches the guide index: header, search box, then a grid of topic cards.
export default function Loading() {
  return (
    <div className="w-full max-w-6xl space-y-5 px-4 py-4 sm:px-6 sm:py-6" aria-busy="true">
      <div className="space-y-2">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-5 w-full max-w-md" />
        <Skeleton className="h-3 w-40" />
      </div>
      <div className="space-y-1">
        <Skeleton className="h-4 w-28" />
        <Skeleton className="h-11 w-full max-w-xl rounded-lg" />
      </div>
      <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className="h-[72px] rounded-xl" />
        ))}
      </div>
    </div>
  )
}
