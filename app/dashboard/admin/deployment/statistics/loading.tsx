// Segment-level loading state for every Statistics tab. All seven pages are
// force-dynamic server loads over deployment_stat_daily, so without this a
// tab switch leaves the content area blank for the round-trip. The skeleton
// mirrors the real layout — filter bar, then card blocks — so nothing jumps
// when the data lands. The bar is ONE summary-button block below md (the phone
// bar is collapsed until tapped, U10) and the three control blocks from md up.
// It renders inside the layout, which already carries WIDE_PAGE, the heading and the tabs.
export default function StatisticsLoading() {
  return (
    <div aria-busy="true" className="space-y-4">
      <div className="py-3">
        <div className="h-11 w-full rounded-md bg-muted animate-pulse md:hidden" />
        <div className="hidden md:flex md:flex-wrap md:items-center md:gap-2">
          <div className="h-7 w-56 rounded-md bg-muted animate-pulse" />
          <div className="h-7 w-40 rounded-md bg-muted animate-pulse" />
          <div className="h-7 w-32 rounded-md bg-muted animate-pulse" />
        </div>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="h-72 rounded-lg border bg-card animate-pulse" />
        ))}
      </div>
    </div>
  )
}
