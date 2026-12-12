// app/dashboard/admin/manhour/manpower-deviation/DashboardSkeleton.tsx
//
// Shape-matched skeleton for the ?type=all dashboard. Renders during the
// 11-parallel-query + materialize warm-up so the user sees the dashboard's
// final layout immediately rather than a generic table skeleton. Used by
// loading.tsx via PageSkeleton (variant='manpower-deviation-dashboard').

import { Card, CardContent, CardFooter, CardHeader } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Separator } from '@/components/ui/separator'

export default function DashboardSkeleton() {
  return (
    <div className="space-y-6 px-4 py-4 sm:px-6 md:py-6" aria-busy="true" aria-live="polite">
      {/* Header */}
      <div className="space-y-2">
        <Skeleton className="h-7 w-64" />
        <Skeleton className="h-4 w-80" />
      </div>

      {/* 3 stat cards — match dashboard breakpoint (2-up md, 3-up xl). */}
      <section className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <Card key={i} className="border-l-4">
            <CardHeader>
              <div className="flex items-center justify-between">
                <Skeleton className="h-5 w-28" />
                <Skeleton className="h-5 w-14 rounded-full" />
              </div>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="space-y-1">
                <Skeleton className="h-9 w-20" />
                <Skeleton className="h-3 w-16" />
              </div>
              <Separator />
              <div className="flex items-center justify-between">
                <Skeleton className="h-4 w-32" />
                <Skeleton className="h-4 w-6" />
              </div>
              <div className="flex gap-1.5 pt-1">
                <Skeleton className="h-6 w-20 rounded-md" />
                <Skeleton className="h-6 w-16 rounded-md" />
              </div>
            </CardContent>
            <CardFooter className="border-t pt-4">
              <Skeleton className="h-8 w-40" />
            </CardFooter>
          </Card>
        ))}
      </section>

      {/* Urgent list */}
      <Card>
        <CardHeader>
          <Skeleton className="h-5 w-48" />
        </CardHeader>
        <CardContent className="px-0">
          <ul className="divide-y border-y">
            {[0, 1, 2, 3, 4].map((i) => (
              <li key={i} className="flex items-center gap-3 px-6 py-3">
                <Skeleton className="h-5 w-24 rounded-full" />
                <Skeleton className="h-4 flex-1 min-w-0 max-w-md" />
                <Skeleton className="h-5 w-10 rounded-full" />
                <Skeleton className="h-8 w-20 rounded-md" />
                <Skeleton className="h-8 w-16 rounded-md" />
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>

      {/* Activity feed */}
      <Card>
        <CardHeader>
          <Skeleton className="h-5 w-32" />
        </CardHeader>
        <CardContent className="space-y-2">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex items-start gap-3">
              <Skeleton className="h-3 w-3 mt-1 rounded-sm" />
              <Skeleton className="h-4 flex-1 max-w-lg" />
              <Skeleton className="h-3 w-14" />
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  )
}
