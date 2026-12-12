// components/dashboard/role-home/CardSkeleton.tsx
export function CardSkeleton() {
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm" aria-hidden>
      <div className="animate-pulse space-y-3">
        <div className="h-3 w-24 rounded bg-slate-200" />
        <div className="h-6 w-16 rounded bg-slate-200" />
        <div className="h-3 w-full rounded bg-slate-100" />
        <div className="h-3 w-2/3 rounded bg-slate-100" />
      </div>
    </div>
  )
}
