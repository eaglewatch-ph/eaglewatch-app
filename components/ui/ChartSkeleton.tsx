'use client'
// components/ui/ChartSkeleton.tsx — loading placeholder for lazily-loaded
// recharts charts (PR7). Caller passes the height class matching the chart's
// own container so there is no layout shift when the chart swaps in.
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

export function ChartSkeleton({ className }: { className?: string }) {
  return <Skeleton aria-hidden className={cn('w-full rounded-md', className)} />
}
