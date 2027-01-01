import { TriangleAlert } from 'lucide-react'

export default function UnlinkedSlotsBanner({ count }: { count: number }) {
  if (count === 0) return null
  return (
    <div className="rounded-lg border border-warning-border bg-warning-surface px-4 py-3">
      <p className="flex items-start gap-2 text-sm font-semibold text-warning-fg-strong">
        <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words">
          {count} typed guard name{count === 1 ? '' : 's'} in your stores {count === 1 ? 'isn’t' : 'aren’t'} linked to an employee record.
        </span>
      </p>
      <p className="mt-0.5 text-xs text-warning-fg">
        Tap the amber slots below and pick the guard from the list — typed names don&apos;t appear on rosters or exam pages.
      </p>
    </div>
  )
}
