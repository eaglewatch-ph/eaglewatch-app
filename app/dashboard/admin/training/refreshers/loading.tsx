// app/dashboard/admin/training/refreshers/loading.tsx
//
// Same reasoning as the onboarding lens: this route is `force-dynamic` and
// loadRefresherDueRows fans out a full `training_module_completions` read plus
// the cadence + retro-enforcement lookups before anything paints, so without a
// route skeleton the first navigation reads as a hang. `showChips={false}` —
// the Refreshers lens has no "pending by module" chip card, so rendering one
// here would make the layout jump when the real page mounts.
import TrainingDashboardSkeleton from '../dashboard/TrainingDashboardSkeleton'

export default function Loading() {
  return (
    <div className="p-4 md:p-6">
      <TrainingDashboardSkeleton showChips={false} />
    </div>
  )
}
