// loading.tsx for /dashboard/admin/manhour/manpower-deviation.
//
// Defaults to the dashboard-shape skeleton because ?type=all (the dashboard)
// is the landing view. Visiting ?type=undertime / ?type=unmanned / ?type=extensions
// flashes the same shape briefly before the table renders — acceptable since
// those queries are fast (paginated by status) and the alternative (a generic
// table skeleton) would mis-shape the dashboard load, which is the slower
// case (11 parallel queries + materialize step).

import DashboardSkeleton from './DashboardSkeleton'

export default function Loading() {
  return <DashboardSkeleton />
}
