// Skeleton shown while the Home server component resolves identity + catalog +
// progress. Phone-first portal over mobile data — avoid a blank white screen.
export default function TrainingLoading() {
  return (
    <div className="space-y-6 animate-pulse" aria-hidden="true">
      <div className="rounded-2xl border bg-card p-5 space-y-3">
        <div className="h-3 w-20 rounded bg-muted" />
        <div className="h-5 w-48 rounded bg-muted" />
        <div className="h-3 w-40 rounded bg-muted" />
        <div className="grid grid-cols-3 gap-3 pt-2">
          <div className="h-8 rounded bg-muted" />
          <div className="h-8 rounded bg-muted" />
          <div className="h-8 rounded bg-muted" />
        </div>
      </div>
      <div className="rounded-2xl border bg-card p-5 space-y-3">
        <div className="h-4 w-32 rounded bg-muted" />
        <div className="h-2 w-full rounded-full bg-muted" />
      </div>
      <div className="space-y-3">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-16 rounded-xl border bg-card" />
        ))}
      </div>
    </div>
  )
}
