export default function Loading() {
  return (
    <div className="max-w-3xl mx-auto p-4 space-y-3">
      <div className="h-5 w-32 bg-zinc-200 rounded animate-pulse" />
      <ul className="space-y-2">
        {[0, 1, 2, 3].map((i) => (
          <li key={i} className="rounded-md border bg-white p-3 border-l-4 border-zinc-200">
            <div className="space-y-1.5">
              <div className="h-3 w-2/3 bg-zinc-200 rounded animate-pulse" />
              <div className="h-2 w-1/3 bg-zinc-100 rounded animate-pulse" />
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}
