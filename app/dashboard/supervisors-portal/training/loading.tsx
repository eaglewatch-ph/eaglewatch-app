// app/dashboard/supervisors-portal/training/loading.tsx
//
// This route is a `force-dynamic` server component awaiting
// loadTrainingDashboard, scoped to the signed-in supervisor's detachments —
// a multi-second load. Without a route skeleton the first navigation reads
// as a hang instead of a page loading. No lens tabs on this portal surface
// (see the live page), so just the shared dashboard skeleton.
import TrainingDashboardSkeleton from '@/app/dashboard/admin/training/dashboard/TrainingDashboardSkeleton'

export default function Loading() {
  return (
    <div className="p-4 md:p-6">
      <TrainingDashboardSkeleton showHeading />
    </div>
  )
}
