// Server-safe loading skeletons for the per-client Dashboards (pure markup).
export function AnalyticsSkeleton() {
  return (
    <div className="space-y-6 p-4 md:p-6" aria-hidden="true">
      <div className="h-14 animate-pulse rounded-xl bg-gray-100" />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
        {Array.from({ length: 7 }, (_, i) => <div key={i} className="h-20 animate-pulse rounded-xl bg-gray-100" />)}
      </div>
      <div className="h-48 animate-pulse rounded-xl bg-gray-100" />
      <div className="h-48 animate-pulse rounded-xl bg-gray-100" />
    </div>
  )
}

export function SaHomeSkeleton() {
  return (
    <div className="space-y-3" aria-hidden="true">
      <div className="h-24 animate-pulse rounded-xl bg-gray-100" />
      <div className="h-24 animate-pulse rounded-xl bg-gray-100" />
    </div>
  )
}
