// app/dashboard/admin/training/analytics/loading.tsx
//
// Same reasoning as the onboarding + refreshers lenses: this route is
// `force-dynamic` and its page awaits six parallel reads (the analytics
// rollup, client + curriculum option lists, two compliance-trend series and
// the 12-month throughput bars) before anything paints. Without a route
// skeleton the first navigation — and every client / curriculum / trend-scope
// change, which still refetch — reads as a hang. `showChips={false}`: the
// Analytics tab has no "pending by module" chip card, so rendering one would
// make the layout jump when the real page mounts.
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'
import TrainingDashboardSkeleton from '../dashboard/TrainingDashboardSkeleton'

export default function Loading() {
  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <TrainingDashboardSkeleton showChips={false} showHeading />
    </div>
  )
}
