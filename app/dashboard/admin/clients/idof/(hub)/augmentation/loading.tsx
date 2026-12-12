import { Skeleton } from '@/components/ui/skeleton'

export default function Loading() {
  // No title skeleton here: the IDOF hub shell's h1 + tab strip
  // ((hub)/layout.tsx) render above this segment's own Suspense boundary and
  // are already on screen by the time this shows.
  return (
    <div className="space-y-5">
      <div className="bg-white rounded-xl border border-gray-200 p-0 overflow-hidden">
        {Array.from({ length: 10 }).map((_, i) => (
          <div key={i} className="flex items-center gap-4 border-b border-gray-100 last:border-0 px-4 py-3">
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-4 w-16 ml-auto" />
          </div>
        ))}
      </div>
    </div>
  )
}
