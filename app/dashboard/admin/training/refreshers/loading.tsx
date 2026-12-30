// app/dashboard/admin/training/refreshers/loading.tsx
//
// Same reasoning as the onboarding lens: this route is `force-dynamic` and
// loadRefresherDueRows fans out a full `training_module_completions` read plus
// the cadence + retro-enforcement lookups before anything paints, so without a
// route skeleton the first navigation reads as a hang. `showChips={false}` —
// the Refreshers lens has no "pending by module" chip card, so rendering one
// here would make the layout jump when the real page mounts.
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
