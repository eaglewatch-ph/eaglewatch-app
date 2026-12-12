// app/dashboard/admin/deployment/expiring-files/overview/SectionSkeleton.tsx
// Fixed-height placeholder shown while one Overview section streams in. The
// height is chosen per section to roughly match its card so the page does not
// jump when the data arrives (and the `#anchor` jump links land in the right
// place before it does).
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

export default function SectionSkeleton({ label, className }: {
  /** What is loading, for assistive tech (e.g. "Loading monthly history"). */
  label: string
  /** Height utility matching the section's card, e.g. `h-72`. */
  className: string
}) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      className={cn('rounded-lg border bg-card p-4', className)}
    >
      <Skeleton className="h-3.5 w-48 " />
      <Skeleton className="mt-2 h-2.5 w-3/4" />
      <Skeleton className="mt-4 h-[calc(100%-3.5rem)] min-h-8 w-full" />
    </div>
  )
}
