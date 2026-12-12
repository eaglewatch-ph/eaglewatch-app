// app/dashboard/admin/clients/idof/Card.tsx
//
// The IDOF Command Center's Overview KPI card — extracted from page.tsx so
// PostsMismatchCard (its own async Suspense boundary) can render the exact
// same card shape without importing a page module. `hint` accepts a
// ReactNode (not just a string) so a card can carry a real navigable link
// there — PostsMismatchCard's "View →" — while every other caller keeps
// passing a plain string.
export function Card({
  title,
  value,
  hint,
  severity = 'ok',
}: {
  title: string
  value: React.ReactNode
  hint?: React.ReactNode
  severity?: 'ok' | 'warn' | 'danger'
}) {
  return (
    <div className={`rounded-xl border bg-white p-4 flex flex-col gap-1 ${severity === 'danger' ? 'border-rose-300 bg-rose-50' : severity === 'warn' ? 'border-amber-300 bg-amber-50' : ''}`}>
      <div className="text-xs font-medium text-gray-500">{title}</div>
      <div className="text-2xl font-semibold tabular-nums">{value}</div>
      {hint && <div className="text-xs text-gray-500">{hint}</div>}
    </div>
  )
}
