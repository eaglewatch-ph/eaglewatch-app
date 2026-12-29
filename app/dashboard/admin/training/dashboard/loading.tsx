// app/dashboard/admin/training/dashboard/loading.tsx
//
// This route is a `force-dynamic` server component fanning out
// loadTrainingDashboard + getBulkInviteCandidates + loadTrainingCoverage in
// parallel — a multi-second load. Without a route skeleton the first
// navigation reads as a hang instead of a page loading. The tab strip lives in the training
// layout, so it stays put while this skeleton and then the real page mount.
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import TrainingDashboardSkeleton from './TrainingDashboardSkeleton'

export default function Loading() {
  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <TrainingDashboardSkeleton showHeading />
    </div>
  )
}
