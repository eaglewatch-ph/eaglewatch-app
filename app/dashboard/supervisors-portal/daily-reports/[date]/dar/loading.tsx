export default function Loading() {
  return (
    <div className="max-w-2xl mx-auto p-3 space-y-3">
      <div className="space-y-1">
        <div className="h-5 w-2/3 bg-zinc-200 rounded animate-pulse" />
        <div className="h-3 w-1/3 bg-zinc-100 rounded animate-pulse" />
      </div>
      <div className="h-10 bg-zinc-100 rounded animate-pulse" />
      <div className="space-y-2.5">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="rounded-md border bg-white shadow-sm">
            <div className="px-3 py-3 flex justify-between gap-2">
              <div className="space-y-1 flex-1">
                <div className="h-3 w-12 bg-zinc-100 rounded animate-pulse" />
                <div className="h-4 w-2/3 bg-zinc-200 rounded animate-pulse" />
              </div>
              <div className="space-y-1 items-end flex flex-col">
                <div className="h-3 w-20 bg-zinc-100 rounded animate-pulse" />
                <div className="h-4 w-12 bg-zinc-200 rounded animate-pulse" />
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
