// app/dashboard/admin/training/dashboard/TrainingDashboardSkeleton.tsx
//
// Shared route-loading skeleton for the three Training Dashboard surfaces
// (HR Onboarding, Office Staff, Supervisors Portal). All three pages are
// `force-dynamic` server components that fan out several multi-second
// queries (loadTrainingDashboard + coverage + bulk-invite candidates) before
// anything paints, so without this a first navigation reads as a hang. This
// mirrors the KPI strip / module chips / section-list shape those pages
// settle into once data lands, so the shimmer never "jumps" into a
// differently-proportioned layout.
//
// Presentational only — no hooks, no client boundary needed.

export default function TrainingDashboardSkeleton({ showChips = true, showHeading = false }: {
  showChips?: boolean
  /** The pages that have a page heading. */
  showHeading?: boolean
}) {
  return (
    <div role="status" aria-label="Loading training dashboard" className="animate-pulse">
      <div aria-hidden="true" className="space-y-4">
        {showHeading && (
          <div className="space-y-2">
            <div className="h-7 w-64 max-w-full rounded bg-muted" />
            <div className="h-4 w-40 rounded bg-muted" />
          </div>
        )}
        {/* KPI metric strip */}
        <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="rounded-lg border bg-card p-3 space-y-2">
              <div className="h-3 w-16 rounded bg-muted" />
              <div className="h-6 w-12 rounded bg-muted" />
            </div>
          ))}
        </div>

        {/* "Pending by module" chip card */}
        {showChips && (
          <div className="rounded-lg border bg-card p-3 space-y-3">
            <div className="h-3 w-32 rounded bg-muted" />
            <div className="flex flex-wrap gap-2">
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="h-8 w-24 rounded-full bg-muted" />
              ))}
            </div>
          </div>
        )}

        {/* Filter bar */}
        <div className="flex items-center justify-end gap-2">
          <div className="h-8 w-24 rounded bg-muted" />
          <div className="h-8 w-20 rounded bg-muted" />
        </div>

        {/* Per-status sections */}
        {Array.from({ length: 2 }).map((_, s) => (
          <div key={s} className="rounded-lg border bg-card p-3 space-y-2">
            <div className="h-4 w-40 rounded bg-muted" />
            {Array.from({ length: 5 }).map((_, r) => (
              <div key={r} className="h-10 w-full rounded bg-muted" />
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}
